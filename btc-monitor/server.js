// BTC Monitor Institucional — SOMENTE monitoramento e alertas. Sem ordens, sem API Key da Binance.
const http = require('http'), fs = require('fs'), path = require('path');
const TEST = !!process.env.BTC_TEST, PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'), FILE = path.join(DATA_DIR, 'data.json');
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN, TG_CHAT = process.env.TELEGRAM_CHAT_ID, PASS = process.env.APP_PASSWORD;
const TFS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d']);
const FN = { perda: 'perda', rompimento: 'rompimento', confirmacao: 'confirmação', alvo: 'alvo', monitoramento: 'monitoramento',
  alerta_enfraquecimento: 'alerta de enfraquecimento', invalidacao_da_tese: 'invalidação da tese', stop_operacional: 'stop operacional' };
const N = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const tfOf = s => { const m = /^(\d+)\s*([mhd])/i.exec(String(s ?? '').trim()); const k = m && m[1] + m[2].toLowerCase(); return k && TFS.has(k) ? k : null; };
const fmt = n => 'US$ ' + Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const rng = x => x.lo === x.hi ? fmt(x.lo) : `${fmt(x.lo)} – ${fmt(x.hi)}`;

let db = { plan: null, alerts: [], config: { ativo: false, proxPct: 0.15, cooldownMin: 10, tolPct: 0.05 } };
try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); db = { ...db, plan: d.plan || null, alerts: d.alerts || [], config: { ...db.config, ...d.config } }; } catch {}
const save = () => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(db)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('save', e.message); } };
const live = { price: null, ws: false, last: 0, err: '', tg: TG_TOKEN && TG_CHAT ? 'aguardando' : 'não configurado', k: {}, imb: null };
let vols = [], lastSent = {}, sock, backoff = 1000, streamKey = '';
const avgVol = () => vols.length >= 5 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;

async function tg(text) {
  if (!TG_TOKEN || !TG_CHAT) { live.tg = 'não configurado'; return false; }
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: TG_CHAT, text }) });
    live.tg = r.ok ? 'ok' : 'erro ' + r.status; return r.ok;
  } catch { live.tg = 'erro de rede'; return false; }
}

// ---------- Dados que o robô REALMENTE coleta ----------
function dado(cond) {
  const t = N(cond);
  if (/\bcvd\b/.test(t)) return { k: 'CVD', ok: false };
  if (/\boi\b|open interest|interesse em aberto/.test(t)) return { k: 'OI', ok: false };
  if (/agress/.test(t)) return { k: 'agressao', ok: true, lado: /vendedor/.test(t) ? -1 : /compradora/.test(t) ? 1 : 0 };
  if (/\bbook\b/.test(t)) return { k: 'book', ok: true };
  if (/permanecer|espera/.test(t)) return { k: 'espera', ok: true };
  return { k: '?', ok: false };
}
function checaDado(sc, c) {
  const d = dado(c.condicao), dir = sc.dir === 'alta' ? 1 : -1;
  if (d.k === 'espera') return null;
  if (!d.ok) return `⚠ NÃO VERIFICADA (dado indisponível no robô): ${c.condicao}`;
  if (d.k === 'agressao') {
    const k = live.k[c.tf]; if (!k || !k.v) return `⚠ Não verificada agora (sem candle ${c.tf}): ${c.condicao}`;
    const b = k.buy / k.v, lado = d.lado || dir, ok = lado > 0 ? b > 0.5 : b < 0.5;
    return `${ok ? '✔' : '✘'} ${c.condicao} (candle ${c.tf} atual: ${(b * 100).toFixed(0)}% comprador)`;
  }
  if (live.imb === null) return `⚠ Não verificada agora (sem order book): ${c.condicao}`;
  const contra = dir > 0 ? live.imb < -0.3 : live.imb > 0.3;
  return `${contra ? '✘' : '✔'} ${c.condicao} (book 20 níveis: ${(live.imb * 100).toFixed(0)}%)`;
}

// ---------- Validação e construção do plano ----------
function validate(raw) {
  const E = [], W = []; let j = raw;
  if (typeof raw === 'string') { try { j = JSON.parse(raw); } catch (e) { return { E: ['JSON inválido: ' + e.message] }; } }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { E: ['O JSON deve ser um objeto.'] };
  if (N(j.ativo) !== 'btcusdt') E.push(j.ativo ? `Campo "ativo": "${j.ativo}" não suportado (este monitor acompanha somente BTCUSDT).` : 'Campo "ativo" ausente.');
  if (N(j.mercado) !== 'binance_futures') W.push(`Campo "mercado" ("${j.mercado ?? 'ausente'}"): o robô monitora somente Binance Futures.`);
  if (!Array.isArray(j.cenarios) || !j.cenarios.length) return { E: [...E, 'Campo "cenarios" ausente ou vazio.'] };
  const ref = live.price || (j.preco_referencia > 0 ? +j.preco_referencia : null);
  if (!ref) E.push('Sem preço de referência: informe "preco_referencia" ou aguarde a conexão com a Binance.');
  const lv = (v, w) => { if (v == null) return null; if (typeof v !== 'number' || !(v > 0)) { E.push(`${w}: valor inválido (${JSON.stringify(v)}); use número positivo ou null.`); return null; } return v; };
  const cen = j.cenarios.map((c, ci) => {
    const P = `Cenário #${ci + 1}${c && c.id ? ' (' + c.id + ')' : ''}`;
    if (!c || typeof c !== 'object') { E.push(P + ': inválido.'); return null; }
    if (!c.id) E.push(P + ': campo "id" ausente.');
    const dir = N(c.direcao); if (!['alta', 'baixa', 'neutra'].includes(dir)) E.push(`${P}: "direcao" deve ser alta, baixa ou neutra.`);
    if (!Array.isArray(c.sequencia) || !c.sequencia.length) E.push(`${P}: "sequencia" ausente ou vazia.`);
    const seen = new Set();
    let steps = (c.sequencia || []).map((s, i) => {
      const w = `${P}, sequência #${i + 1}`, a = lv(s.nivel_minimo, w + ' nivel_minimo'), b = lv(s.nivel_maximo, w + ' nivel_maximo');
      let tipo = N(s.tipo_evento);
      if (!['perda', 'rompimento', 'confirmacao', 'alvo', 'monitoramento'].includes(tipo)) { W.push(`${w}: tipo_evento "${s.tipo_evento ?? 'ausente'}" desconhecido; tratado como monitoramento.`); tipo = 'monitoramento'; }
      const tf = tfOf(s.timeframe); if (!tf) E.push(`${w}: timeframe "${s.timeframe ?? 'ausente'}" inválido (use 1m, 5m, 15m, 1H, 4H, 1D...).`);
      const lo = a ?? b, hi = b ?? a;
      if (lo == null) { W.push(`${w} ("${s.evento ?? ''}"): sem nível de preço; evento ignorado.`); return null; }
      if (lo > hi) E.push(`${w}: nivel_minimo maior que nivel_maximo.`);
      const ordem = Number.isFinite(+s.ordem) ? +s.ordem : i + 1; if (seen.has(ordem)) E.push(`${P}: ordem ${ordem} repetida.`); seen.add(ordem);
      const t = N(s.condicao), side = tipo === 'perda' ? 'below' : (tipo === 'monitoramento' || dir === 'neutra') ? (lo > ref ? 'above' : 'below') : dir === 'alta' ? 'above' : 'below';
      const req = { retest: /reteste/.test(t) ? (/rejeic/.test(t) ? 'rejeicao' : 'sustentacao') : null };
      return { ordem, evento: s.evento || '', tipo, lo, hi, tf, condicao: s.condicao || '', side, req, st: 'pendente' };
    }).filter(Boolean).sort((x, y) => x.ordem - y.ordem);
    const conf = (Array.isArray(c.confirmacao) ? c.confirmacao : []).map(x => ({ condicao: x.condicao || '', tf: tfOf(x.timeframe), nivel: lv(x.nivel, P + ' confirmacao.nivel') }));
    const inv = (Array.isArray(c.invalidacoes) ? c.invalidacoes : []).map(x => {
      const tipo = N(x.tipo), lo = lv(x.nivel, `${P}, invalidação "${x.tipo}"`);
      if (['alerta_enfraquecimento', 'invalidacao_da_tese', 'stop_operacional'].includes(tipo)) { if (lo == null) W.push(`${P}: "${x.tipo}" sem nível; não monitorável.`); }
      else if (tipo === 'ativacao_cenario_alternativo') { if (dir !== 'neutra') W.push(`${P}: "ativacao_cenario_alternativo" só é usado em cenários neutros; ignorado.`); }
      else W.push(`${P}: invalidação "${x.tipo}" ${lo == null ? '(sem nível) ' : ''}não monitorada pelo robô.`);
      return { tipo, lo, tf: tfOf(x.timeframe), condicao: x.condicao || '', fech: /fechament/.test(N(x.condicao)), flag: 0 };
    });
    conf.filter(x => x.nivel == null).forEach(x => { const d = dado(x.condicao); if (!d.ok && d.k !== 'espera') W.push(`${P}: confirmação "${x.condicao}" INDISPONÍVEL — o robô ${['CVD', 'OI'].includes(d.k) ? 'não coleta ' + d.k : 'não consegue verificar isso'}; não será considerada confirmada.`); });
    let cs = steps.map((s, i) => [s, i]).filter(([s]) => s.tipo === 'confirmacao' || conf.some(x => x.nivel != null && Math.abs(x.nivel - (s.side === 'above' ? s.hi : s.lo)) < 0.01 && s.tipo !== 'alvo')).map(([, i]) => i);
    if (!cs.length) cs = steps.map((s, i) => [s, i]).filter(([s]) => !['alvo', 'monitoramento'].includes(s.tipo)).map(([, i]) => i);
    return { id: String(c.id ?? ''), nome: c.nome || '', prioridade: c.prioridade || '', dir, steps, conf, inv, cs, cur: 0, status: 'aguardando', motivo: '' };
  }).filter(Boolean);
  if (new Set(cen.map(c => c.id)).size !== cen.length) E.push('Há cenários com "id" repetido.');
  if (E.length) return { E, W };
  return { W, plan: { ativo: 'BTCUSDT', mercado: j.mercado || '', data_analise: j.data_analise || '', preco_referencia: ref, importado: Date.now(), cenarios: cen } };
}

// ---------- Alertas ----------
function A(sc, s, titulo, p, det = '') {
  const k = `${sc.id}|${s ? s.ordem + s.tipo : ''}|${titulo}`, now = Date.now();
  if (lastSent[k] && now - lastSent[k] < db.config.cooldownMin * 60000) return; lastSent[k] = now;
  let m = `BTCUSDT — ${titulo}\nCenário ${sc.id}: ${sc.nome} (${sc.dir}${sc.prioridade ? ', ' + sc.prioridade : ''})\n`;
  if (s) m += `Evento: ${s.evento || s.condicao}\nNível (${FN[s.tipo] || s.tipo}): ${rng(s)}${s.tf ? ' · ' + s.tf : ''}\n`;
  m += `Preço: ${fmt(p)}\n${det ? det + '\n' : ''}`;
  const k5 = live.k['5m'], av = avgVol();
  if (k5 && k5.v && av) m += `Volume 5m: ${k5.v.toFixed(0)} BTC (${(k5.v / av).toFixed(1)}x a média) · compradores ${(k5.buy / k5.v * 100).toFixed(0)}%\n`;
  db.alerts.unshift({ t: now, tipo: titulo, cen: sc.id, nivel: s ? rng(s) : '', preco: p, msg: m });
  db.alerts.length = Math.min(db.alerts.length, 100); save(); tg(m);
}
const TERM = sc => sc.status === 'invalidado' || sc.status === 'superado';

// ---------- Motor ----------
function advance(sc) { while (sc.cur < sc.steps.length && (sc.steps[sc.cur].st === 'ok' || sc.steps[sc.cur].tipo === 'monitoramento')) sc.cur++; }
function done(sc, s, titulo, p, det) { s.st = 'ok'; A(sc, s, titulo, p, det); advance(sc); checkConfirm(sc, p); }
function checkConfirm(sc, p) {
  if (sc.dir === 'neutra' || sc.status === 'confirmado' || TERM(sc) || !sc.cs.length || !sc.cs.every(i => sc.steps[i].st === 'ok')) return;
  sc.status = 'confirmado';
  const dd = sc.conf.filter(x => x.nivel == null).map(x => checaDado(sc, x)).filter(Boolean);
  A(sc, null, 'CENÁRIO CONFIRMADO', p, 'Condições de preço da sequência cumpridas.' + (dd.length ? '\nConfirmações de fluxo:\n' + dd.join('\n') : ''));
}
function stepTick(sc, s, p) {
  const ab = s.side === 'above', px = p * db.config.proxPct / 100, tol = p * db.config.tolPct / 100;
  const bey = ab ? p > s.hi : p < s.lo, reached = ab ? p >= s.lo : p <= s.hi, dist = ab ? s.lo - p : p - s.hi;
  if (s.tipo === 'alvo') { if (reached) done(sc, s, 'ALVO ATINGIDO', p, 'Registro de chegada na região. Não é sinal de entrada.'); else if (dist <= px && !s.n) { s.n = 1; A(sc, s, 'PREÇO SE APROXIMANDO', p); } return; }
  if (s.st === 'pendente') {
    if (bey) { s.st = 'cruzado'; A(sc, s, s.tipo === 'perda' ? 'PERDA INTRACANDLE (NÃO CONFIRMADA)' : 'ROMPIMENTO INTRACANDLE (NÃO CONFIRMADO)', p, `Toque/cruzamento isolado não confirma. Aguardando fechamento de candle ${s.tf}.`); }
    else if (reached) { if (!s.t) { s.t = s.n = 1; A(sc, s, 'REGIÃO ATINGIDA', p, 'Apenas toque: não confirma o evento.'); } }
    else if (dist <= px) { if (!s.n) { s.n = 1; A(sc, s, 'PREÇO SE APROXIMANDO', p); } }
    else if (dist > px * 3) s.n = s.t = 0;
  } else if (s.st === 'fechado' && !s.rt && (ab ? p <= s.hi + tol : p >= s.lo - tol)) {
    s.rt = 1; A(sc, s, 'RETESTE EM ANDAMENTO', p, `Aguardando fechamento ${s.tf} ${s.req.retest === 'rejeicao' ? 'confirmando a rejeição' : 'confirmando a sustentação'}.`);
  }
}
function stepClose(sc, s, cl, tf) {
  if (s.tf !== tf || s.tipo === 'alvo' || s.tipo === 'monitoramento') return;
  const ab = s.side === 'above', bey = ab ? cl > s.hi : cl < s.lo, lado = ab ? 'acima' : 'abaixo', nome = s.tipo === 'perda' ? 'PERDA' : s.tipo === 'rompimento' ? 'ROMPIMENTO' : 'CONFIRMAÇÃO OPERACIONAL', cf = s.tipo === 'rompimento' ? 'CONFIRMADO' : 'CONFIRMADA';
  if (s.st === 'pendente' || s.st === 'cruzado') {
    if (bey) {
      if (s.req.retest) { s.st = 'fechado'; s.rt = 0; A(sc, s, `${nome} — FECHAMENTO ${tf.toUpperCase()} CONFIRMADO`, cl, `Candle ${tf} fechado ${lado} do nível. Falta: reteste ${s.req.retest === 'rejeicao' ? 'com rejeição' : 'com sustentação'}.`); }
      else done(sc, s, `${nome} ${cf} (FECHAMENTO ${tf.toUpperCase()})`, cl, `Candle ${tf} fechado ${lado} do nível.`);
    } else if (s.st === 'cruzado') { s.st = 'pendente'; A(sc, s, 'FALSO ROMPIMENTO', cl, `Cruzou o nível, mas o candle ${tf} fechou de volta dentro/aquém da região.`); }
  } else if (s.st === 'fechado') {
    if (!bey) { s.st = 'pendente'; s.rt = 0; A(sc, s, 'FALSO ROMPIMENTO (RETESTE FALHOU)', cl, `Candle ${tf} fechou de volta ${ab ? 'abaixo' : 'acima'} do nível.`); }
    else if (s.rt) done(sc, s, `${nome} ${cf} — RETESTE ${s.req.retest === 'rejeicao' ? 'REJEITADO' : 'SUSTENTADO'}`, cl, `Fechamento ${tf} ${lado} + reteste ${s.req.retest === 'rejeicao' ? 'com rejeição' : 'sustentado'}.`);
  }
}
function monTick(sc, s, p) { // níveis de monitoramento: somente informativo, nunca confirma
  const ab = s.side === 'above', px = p * db.config.proxPct / 100, bey = ab ? p > s.hi : p < s.lo, reached = ab ? p >= s.lo : p <= s.hi, dist = ab ? s.lo - p : p - s.hi;
  if (bey) { if (!s.x) { s.x = s.t = s.n = 1; A(sc, s, 'NÍVEL CRUZADO (INFORMATIVO)', p, 'Monitoramento: não confirma rompimento nem cenário.'); } }
  else if (reached) { if (!s.t) { s.t = s.n = 1; A(sc, s, 'NÍVEL TESTADO (INFORMATIVO)', p); } }
  else if (dist <= px) { if (!s.n) { s.n = 1; A(sc, s, 'PREÇO SE APROXIMANDO (INFORMATIVO)', p); } }
  else if (dist > px * 3) s.n = s.t = s.x = 0;
}
function invTick(sc, p) {
  if (sc.status === 'aguardando' || TERM(sc) || sc.dir === 'neutra') return;
  const adv = sc.dir === 'alta' ? 'below' : 'above';
  for (const x of sc.inv) {
    if (x.lo == null || x.flag) continue;
    const hit = adv === 'above' ? p >= x.lo : p <= x.lo, s = { evento: x.condicao, lo: x.lo, hi: x.lo, tipo: x.tipo, tf: x.tf, ordem: x.tipo };
    if (x.tipo === 'alerta_enfraquecimento' && (adv === 'above' ? p > x.lo : p < x.lo)) { x.flag = 1; A(sc, s, 'ALERTA DE ENFRAQUECIMENTO', p, x.condicao); }
    else if (x.tipo === 'stop_operacional' && sc.status === 'confirmado' && hit) { sc.status = 'invalidado'; sc.motivo = 'stop operacional'; A(sc, s, 'STOP OPERACIONAL ATINGIDO', p, 'Cenário encerrado.'); }
    else if (x.tipo === 'invalidacao_da_tese' && !x.fech && hit) { sc.status = 'invalidado'; sc.motivo = 'tese invalidada'; A(sc, s, 'INVALIDAÇÃO DA TESE', p, x.condicao); }
  }
}
function invClose(sc, cl, tf) {
  if (sc.status === 'aguardando' || TERM(sc) || sc.dir === 'neutra') return;
  const adv = sc.dir === 'alta' ? 'below' : 'above';
  for (const x of sc.inv) if (x.tipo === 'invalidacao_da_tese' && x.fech && x.lo != null && x.tf === tf && (adv === 'above' ? cl > x.lo : cl < x.lo)) {
    sc.status = 'invalidado'; sc.motivo = 'tese invalidada'; A(sc, { evento: x.condicao, lo: x.lo, hi: x.lo, tipo: x.tipo, tf, ordem: x.tipo }, 'INVALIDAÇÃO DA TESE', cl, `Candle ${tf} fechado além do nível. ${x.condicao}`);
  }
}
function status(sc, p) {
  if (sc.dir === 'neutra' || TERM(sc)) return;
  const c = sc.steps[sc.cur], started = sc.cur > 0 && sc.steps.slice(0, sc.cur).some(s => s.tipo !== 'monitoramento') || (c && ['cruzado', 'fechado'].includes(c.st));
  if (started && sc.status === 'aguardando') { sc.status = 'em_desenvolvimento'; A(sc, null, 'CENÁRIO EM DESENVOLVIMENTO', p, 'Este cenário começou a cumprir suas condições (ainda não confirmado).'); }
  else if (!started && sc.status === 'em_desenvolvimento') sc.status = 'aguardando';
}
function syncNeutral(p) {
  const ativo = db.plan.cenarios.some(c => c.dir !== 'neutra' && ['em_desenvolvimento', 'confirmado'].includes(c.status));
  for (const sc of db.plan.cenarios) if (sc.dir === 'neutra' && sc.inv.some(x => x.tipo === 'ativacao_cenario_alternativo')) {
    if (ativo && sc.status === 'aguardando') { sc.status = 'superado'; sc.motivo = 'cenário alternativo ativo'; A(sc, null, 'ATIVAÇÃO DE CENÁRIO ALTERNATIVO', p, 'Cenário ' + db.plan.cenarios.filter(c => c.dir !== 'neutra' && ['em_desenvolvimento', 'confirmado'].includes(c.status)).map(c => c.id).join(', ') + ' iniciou o cumprimento das condições. Acompanhe separadamente.'); }
    else if (!ativo && sc.status === 'superado') { sc.status = 'aguardando'; sc.motivo = ''; save(); }
  }
}
function loop(fn) { let g = 0; return sc => { while (g++ < 30 && sc.cur < sc.steps.length) { const c = sc.cur; fn(sc, sc.steps[c]); if (sc.cur === c) break; } }; }
function onTick(p) {
  if (!db.config.ativo || !db.plan) return;
  for (const sc of db.plan.cenarios) {
    if (TERM(sc)) continue;
    if (sc.dir !== 'neutra') loop((c, s) => stepTick(c, s, p))(sc);
    sc.steps.forEach(s => s.tipo === 'monitoramento' && monTick(sc, s, p));
    invTick(sc, p); status(sc, p);
  }
  syncNeutral(p);
}
function onClose(tf, cl) {
  if (!db.config.ativo || !db.plan) return;
  for (const sc of db.plan.cenarios) {
    if (TERM(sc)) continue;
    if (sc.dir !== 'neutra') { loop((c, s) => stepClose(c, s, cl, tf))(sc); loop((c, s) => stepTick(c, s, live.price ?? cl))(sc); }
    sc.steps.forEach(s => { if (s.tipo === 'monitoramento' && s.tf === tf && (s.side === 'above' ? cl > s.hi : cl < s.lo)) A(sc, s, `FECHAMENTO ${tf.toUpperCase()} ALÉM DO NÍVEL (INFORMATIVO)`, cl, 'Monitoramento: sem confirmação automática.'); });
    invClose(sc, cl, tf); status(sc, cl);
  }
  syncNeutral(cl);
}
function prime(plan, p) { // estado inicial silencioso: nada é alertado retroativamente
  for (const sc of plan.cenarios) {
    const c = sc.steps[0];
    if (sc.dir !== 'neutra' && c && c.tipo !== 'alvo' && c.tipo !== 'monitoramento' && (c.side === 'above' ? p > c.hi : p < c.lo)) c.st = 'cruzado';
    sc.steps.forEach(s => { if (s.tipo === 'monitoramento') { const bey = s.side === 'above' ? p > s.hi : p < s.lo; s.x = bey ? 1 : 0; s.t = s.n = (bey || (s.side === 'above' ? p >= s.lo : p <= s.hi)) ? 1 : 0; } });
    sc.inv.forEach(x => { if (x.lo != null && x.tipo === 'alerta_enfraquecimento') x.flag = 0; });
  }
}
const planTfs = () => db.plan ? [...new Set(db.plan.cenarios.flatMap(c => c.steps.map(s => s.tf).concat(c.inv.map(x => x.tf), c.conf.map(x => x.tf))).filter(Boolean))] : [];

// ---------- Binance ----------
async function loadKlines() {
  try { const k = await (await fetch('https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=5m&limit=21')).json(); if (Array.isArray(k)) vols = k.slice(0, -1).map(x => +x[5]); }
  catch (e) { live.err = 'klines: ' + e.message; }
}
const streams = () => [...new Set(['aggTrade', 'depth20@500ms', 'kline_5m', ...planTfs().map(t => 'kline_' + t)])].map(s => 'btcusdt@' + s);
function connect() {
  const WebSocket = require('ws');
  streamKey = streams().join('/');
  sock = new WebSocket('wss://fstream.binance.com/stream?streams=' + streamKey);
  sock.on('open', () => { live.ws = true; live.err = ''; backoff = 1000; loadKlines(); });
  sock.on('message', raw => {
    live.last = Date.now(); const { data: d } = JSON.parse(raw);
    if (d.e === 'aggTrade') { live.price = +d.p; onTick(live.price); }
    else if (d.e === 'kline') {
      const k = d.k; live.k[k.i] = { v: +k.v, buy: +k.V };
      if (k.x) { onClose(k.i, +k.c); if (k.i === '5m') { vols.push(+k.v); if (vols.length > 20) vols.shift(); } }
    } else if (d.b && d.a) { const s = a => a.reduce((t, x) => t + +x[1], 0), b = s(d.b), a = s(d.a); live.imb = (b - a) / (b + a); }
  });
  sock.on('error', e => { live.err = e.message; });
  sock.on('close', () => { live.ws = false; setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000); });
}
setInterval(() => { if (!TEST && live.ws && Date.now() - live.last > 30000) sock.terminate(); }, 10000);

// ---------- HTTP ----------
const body = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({ __erro: 1 }); } }); });
const json = (res, o, c = 200) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
function importar(raw) {
  const v = validate(raw); if (v.E) return { c: 400, o: { erros: v.E, avisos: v.W || [] } };
  db.plan = v.plan; prime(db.plan, live.price || db.plan.preco_referencia); db.config.ativo = true; lastSent = {}; save();
  if (!TEST && sock && streams().join('/') !== streamKey) { backoff = 500; sock.terminate(); }
  tg(`BTC Monitor: planejamento importado e monitoramento iniciado.\nCenários: ${db.plan.cenarios.map(c => `${c.id} (${c.dir})`).join(', ')}` + (v.W.length ? `\nAvisos: ${v.W.length} (veja a página).` : ''));
  return { c: 200, o: { ok: 1, avisos: v.W } };
}
if (!TEST) {
  http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/health') return res.end('ok');
    if (PASS) {
      const dec = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString();
      if (dec.slice(dec.indexOf(':') + 1) !== PASS) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="BTC Monitor"' }); return res.end(); }
    }
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'public/index.html'))); }
    if (!url.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    const b = req.method === 'GET' ? {} : await body(req);
    if (url === '/api/state') return json(res, { live: { price: live.price, ws: live.ws, err: live.err, tg: live.tg, age: live.last ? Date.now() - live.last : null, imb: live.imb, k5: live.k['5m'] || null, avg: avgVol() }, db });
    if (url === '/api/plan' && req.method === 'POST') { const r = importar(b.json ?? b); return json(res, r.o, r.c); }
    if (url === '/api/monitor') { db.config.ativo = !!b.ativo; save(); return json(res, { ativo: db.config.ativo }); }
    if (url === '/api/config') { for (const k of ['proxPct', 'cooldownMin', 'tolPct']) if (+b[k] > 0) db.config[k] = +b[k]; save(); return json(res, db.config); }
    if (url === '/api/test-telegram') return json(res, { ok: await tg('BTC Monitor: teste de conexão com o Telegram ✅') });
    json(res, { erro: 'não encontrado' }, 404);
  }).listen(PORT, () => console.log('BTC Monitor na porta', PORT));
  connect();
} else module.exports = { validate, importar, onTick, onClose, db, live };

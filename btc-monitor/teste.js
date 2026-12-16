// Teste offline do motor: node teste.js  (não usa rede)
process.env.BTC_TEST = '1'; process.env.DATA_DIR = require('os').tmpdir() + '/btc-test-' + Date.now();
const fs = require('fs'), M = require('./server.js'), ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const raw = fs.readFileSync(__dirname + '/exemplos/planejamento-exemplo.json', 'utf8');
const st = () => Object.fromEntries(M.db.plan.cenarios.map(c => [c.id, c.status]));
const tit = () => M.db.alerts.map(a => a.cen + ':' + a.tipo).reverse();
const tick = (...ps) => ps.forEach(p => { M.live.price = p; M.onTick(p); });
// validação
ok(M.validate('{').E, 'JSON quebrado é rejeitado');
ok(M.validate({ ativo: 'ETHUSDT', cenarios: [{}] }).E.length > 0, 'ativo inválido/campos ausentes geram erros');
const v = M.validate(raw); ok(!v.E, 'JSON de exemplo é aceito'); console.log('Avisos:\n - ' + v.W.join('\n - '));
ok(v.W.some(w => /CVD/.test(w)) && v.W.some(w => /OI/.test(w)), 'CVD e OI marcados como indisponíveis');
// import (sem preço ao vivo: usa preco_referencia)
const r = M.importar(raw); ok(r.c === 200, 'importar() ok');
const A = M.db.plan.cenarios[0], B = M.db.plan.cenarios[1], C = M.db.plan.cenarios[2];
ok(A.steps[0].side === 'below' && A.steps[0].lo === 44492.63, 'A.1 perda: nível único tirado de nivel_maximo (min=null), lado abaixo');
ok(B.steps[0].side === 'above' && A.steps[2].tipo === 'alvo', 'B.1 acima; alvos preservados como alvo');
ok(JSON.stringify(A.cs) === '[0,1]' && JSON.stringify(B.cs) === '[2]', 'etapas confirmatórias identificadas (A: 1-2, B: 3)');
// A: toque não confirma
tick(44700, 44495, 44492.63); ok(st().A === 'aguardando', 'A: toque no nível NÃO inicia/confirma');
tick(44480); ok(A.steps[0].st === 'cruzado' && st().A === 'em_desenvolvimento' && st().C === 'superado', 'A: cruzou intracandle → em desenvolvimento; C superado');
tick(44600); M.onClose('1h', 44580); ok(A.steps[0].st === 'pendente' && st().A === 'aguardando', 'A: candle fechou de volta → FALSO ROMPIMENTO, volta a aguardando');
tick(44400); M.onClose('1h', 44400); ok(A.steps[0].st === 'ok' && A.steps[1].st === 'fechado' && st().A === 'em_desenvolvimento', 'A: fechamento 1H abaixo → perda ok; confirmação aguarda reteste');
tick(44300); M.onClose('1h', 44300); ok(A.steps[1].st === 'fechado' && st().A !== 'confirmado', 'A: fechar de novo sem reteste não confirma');
tick(44480); ok(A.steps[1].rt === 1, 'A: reteste por baixo detectado');
tick(44300); M.onClose('1h', 44350); ok(A.steps[1].st === 'ok' && st().A === 'confirmado', 'A: reteste rejeitado + fechamento abaixo → CENÁRIO CONFIRMADO');
tick(44095.31); ok(A.steps[2].st === 'ok' && A.cur === 3, 'A: alvo 1 atingido (registrado como alvo)');
tick(43500); ok(A.steps[3].st === 'ok', 'A: alvo 2 atingido');
// B nunca andou
ok(st().B === 'aguardando' && B.steps[0].st === 'pendente', 'B segue aguardando (preço abaixo dos níveis)');
// stop de A (após reiniciar plano para testar invalidação)
M.importar(raw); const A2 = M.db.plan.cenarios[0];
tick(44480); M.onClose('1h', 44400); tick(44480); M.onClose('1h', 44350); tick(44500);
ok(tit().includes('A:ALERTA DE ENFRAQUECIMENTO'), 'A: recuperação do nível → alerta de enfraquecimento');
tick(45200); ok(M.db.plan.cenarios[0].status === 'invalidado', 'A: stop 45.191,11 atingido → encerrado como STOP (não resistência)');
// B completo
M.importar(raw); const B2 = M.db.plan.cenarios[1]; tick(45000);
tick(45010); M.onClose('1h', 45010); ok(B2.steps[0].st === 'ok', 'B.1: fechamento acima de 44.996,31');
tick(45450); M.onClose('1h', 45450); ok(B2.steps[1].st === 'ok' && st().B !== 'confirmado', 'B.2 ok; ainda não confirmado');
tick(45650); M.onClose('1h', 45660); ok(B2.steps[2].st === 'fechado' && st().B !== 'confirmado', 'B.3: fechou acima, falta reteste sustentado');
tick(45640); tick(45700); M.onClose('1h', 45700); ok(st().B === 'confirmado', 'B: reteste sustentado → CENÁRIO CONFIRMADO');
const conf = M.db.alerts.find(a => a.tipo === 'CENÁRIO CONFIRMADO' && a.cen === 'B');
ok(/NÃO VERIFICADA[^\n]*CVD/.test(conf.msg) && /NÃO VERIFICADA[^\n]*OI/.test(conf.msg), 'alerta de confirmação informa CVD/OI indisponíveis (sem inventar)');
console.log('\nAlertas B:\n' + tit().filter(t => t[0] === 'B').join('\n'));

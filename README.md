# BTC Monitor Institucional
Somente monitoramento e alertas (BTCUSDT, Binance Futures, dados públicos). Não usa API Key da Binance, não executa ordens, não acessa saldo nem saques.

## Variáveis de ambiente (nunca no código)
- `TELEGRAM_BOT_TOKEN` — token do @BotFather
- `TELEGRAM_CHAT_ID` — seu chat id (envie /start ao bot e abra `https://api.telegram.org/bot<TOKEN>/getUpdates`)
- `APP_PASSWORD` — senha da página (usuário: qualquer). **Defina**, senão qualquer pessoa com o link altera seus níveis.
- `DATA_DIR` — pasta de dados (padrão `./data`)

## Rodar local
`npm install && TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... npm start` → http://localhost:3000

## Deploy no Render
1. Suba a pasta para um repositório no GitHub (o `.gitignore` já exclui `.env` e `data`).
2. Render → New → Blueprint (usa `render.yaml`) ou Web Service (build `npm install`, start `npm start`).
3. Preencha as 3 variáveis em Environment.

## Limitações do plano gratuito (leia)
- **Não há garantia de 24h.** O serviço gratuito "dorme" após ~15 min sem requisições HTTP e para de monitorar. Um ping externo em `/health` (ex.: UptimeRobot, a cada 5 min) ajuda, mas não é garantido e pode contrariar limites do plano.
- Há reinicializações e deploys; a conexão com a Binance é refeita automaticamente (backoff até 30 s) e o histórico de volume é recarregado.
- **Disco efêmero:** no plano gratuito, `data/data.json` (níveis, alertas) **é apagado** a cada reinício/deploy. Para persistir de verdade: disco persistente do Render (plano pago, `DATA_DIR=/var/data`) ou trocar o armazenamento por um banco externo gratuito (Postgres/Upstash).
- Alertas durante o período em que o serviço estava parado não são recuperados.
- Se a Binance bloquear a região (erro 451), troque a região do serviço.

## Como usar (fluxo novo)
1. Abra a página, cole o JSON do planejamento gerado pelo ChatGPT e clique em **IMPORTAR PLANEJAMENTO E INICIAR MONITORAMENTO**.
2. O robô valida o JSON (erros de estrutura e campos ausentes aparecem na tela), substitui o planejamento anterior e começa a monitorar.
3. Não há cadastro de zonas. Para trocar de planejamento, cole um novo JSON. **INTERRUPTOR:** botão "INTERROMPER MONITORAMENTO".
O planejamento e o estado de cada cenário ficam salvos em `DATA_DIR/data.json` e são retomados após reiniciar (veja as limitações abaixo).

## Como o JSON é interpretado (genérico: nada depende dos valores do exemplo)
- **Níveis:** `nivel_minimo`/`nivel_maximo`; `null` = não definido (nunca zero). Se só um existe, ele é o nível; se os dois existem, é uma região.
- **Função do nível** vem de `tipo_evento` (perda, rompimento, confirmacao, alvo, monitoramento) e de `invalidacoes[].tipo` (alerta_enfraquecimento, invalidação_da_tese, stop_operacional). Isso nunca muda.
- **Leitura visual (suporte/resistência):** derivada do cenário e do evento. Perda = lado de baixo. Rompimento/confirmação/alvo seguem a `direcao` do cenário. Monitoramento usa a posição do preço na importação. Stop e invalidação aparecem como stop/invalidação, nunca como resistência.
- **Sequência:** cada cenário direcional avança na ordem de `ordem`. Uma etapa só é avaliada quando a anterior foi cumprida; alvo antes da confirmação não conta.
- **Fechamento:** perda/rompimento/confirmação exigem fechamento de candle no `timeframe` da etapa. Toque ou cruzamento intracandle gera só um aviso "não confirmado". Se o candle fechar de volta, o alerta é FALSO ROMPIMENTO.
- **Reteste:** se a `condicao` menciona "reteste", o robô exige o toque de volta no nível e um novo fechamento do lado correto (rejeição ou sustentação). Fechar de volta do outro lado = falso rompimento.
- **Cenário confirmado:** etapas que correspondem ao nível de `confirmacao[]` (ou etapas do tipo confirmacao) cumpridas.
- **Alvo:** registrado como "alvo atingido", sem sinal de entrada. **Stop operacional:** só vale depois do cenário confirmado e encerra o cenário. **Invalidação da tese:** só vale depois que o cenário começou; com "fechamento" no texto, exige fechamento de candle.
- **Cenário neutro (espera):** níveis `monitoramento` geram só avisos informativos (aproximação, teste, cruzamento, fechamento), sem confirmação automática. O cenário vira "superado" quando A ou B começa a se desenvolver (`ativacao_cenario_alternativo`).
- Ao importar, nada é alertado retroativamente.

## Dados que o robô coleta (e o que NÃO coleta)
Coleta: preço, candles de qualquer timeframe do JSON, volume e agressão compradora/vendedora do candle, order book (20 níveis). **Não coleta CVD nem Open Interest:** essas confirmações aparecem como "NÃO VERIFICADA" no aviso de importação e no alerta de cenário confirmado; nunca são dadas como cumpridas. Condições textuais que o robô não consegue interpretar também são marcadas como não verificadas.

## Teste
`node teste.js` roda o motor offline com `exemplos/planejamento-exemplo.json` (sem rede).

## Limitações adicionais
- Fechamentos de candle ocorridos enquanto o serviço estava parado não são recuperados; o estado volta ao ponto salvo.
- A interpretação do texto de `condicao` usa palavras-chave (fechamento, reteste, rejeição, sustentação). Condições fora desse padrão são tratadas só pelo tipo do evento; confira o painel após importar.
- Não foi possível testar contra a Binance ao vivo no ambiente de desenvolvimento: teste primeiro e confira os alertas.

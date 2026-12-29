# ARQUITETURA — Painel PILAR

> Retrato técnico do sistema, fiel ao código real (`painel.html`, `painel-proxy.js`,
> `painel/js/calc.js`, `painel/js/calc-processo.js`, `index.html`).
> Manutenção obrigatória: ver a regra em `CLAUDE.md`.

---

## 1. VISÃO GERAL

Sistema web da PILAR Imports para precificação e gestão operacional de importações
(regime Lucro Presumido ou Real · MG · venda interestadual; a Calculadora também simula
venda interna MG). Roda num VPS (Ubuntu, nginx + PM2 em
`/opt/pilar-calculadora`), servido pelo próprio proxy Node em `:8080` (`PORT`).

### Arquivos principais

| Arquivo | Papel |
|---|---|
| `index.html` (~2349 linhas) | **Calculadora** standalone — precificação rápida de itens (usa `Calc` do `calc.js`). Aceita `?seed=` (pré-preenche a partir de uma demanda) e `?demandaId`. |
| `painel.html` (~6900+ linhas) | **Painel operacional** SPA — todas as telas (Dashboard, Processos, Fluxo de Caixa, Câmbio, Fornecedores, Demanda, documentos, catálogo, config). HTML + CSS + JS inline num arquivo só. |
| `painel-proxy.js` (~1050 linhas) | **Backend** Node puro (sem framework): serve estáticos, expõe `/api/*`, proxeia Omie e Anthropic, persiste os JSON no servidor. |
| `painel/js/calc.js` | **Motor fiscal por item** (`Calc.calcItem`, `Calc.calcProcesso`, `Calc.difalRate`). Módulo dual: `require` no Node, global no browser. |
| `painel/js/calc-processo.js` | **Régua fiscal de processo** (`npCalcResultado`, `impostosPosVenda`, `vencMesSeguinte`) — camada acima do `calc.js`, **fonte única** usada IGUAL pelo browser e pelo backend. |
| `gerar_proposta.py` | **Gerador da Proposta Comercial `.docx`** — lê JSON no stdin, preenche `proposta_modelo.docx` (tokens `{{...}}`), escreve o `.docx` no stdout. Chamado por `POST /api/proposta`. |
| `proposta_modelo.docx` | **Modelo** da proposta (página/margens/Arial/header/footer + placeholders). Reformatado por `_reformar_modelo.py`. |

`painel/js/app.js`, `documentos.js`, `fluxo-caixa.js`, `omie.js`, `processos.js`,
`ptax.js` são de uma estrutura modular antiga (mai/2024) — **o painel em produção é o
`painel.html` monolítico**; só `calc.js` e `calc-processo.js` de `painel/js/` são usados.

### Stack e libs
- **Backend:** Node.js `http`/`https` puros (sem Express). Escrita atômica em disco.
- **Frontend:** HTML/CSS/JS vanilla, sem framework. Navegação por hash.
- **Libs externas:** `xlsx-js-style@1.2.0` (via CDN jsdelivr) para exportar/importar
  `.xlsx`. Sem outras dependências de runtime no frontend.
- **Externos:** API Omie (produtos), API Anthropic (`claude-sonnet-4-6`) para os fluxos de IA.

---

## 2. ESTRUTURA DE DADOS (arquivos no servidor)

Todos vivem na raiz do projeto no servidor, **gitignorados** (dado, não código):
`dados.json`, `fornecedores.json`, `cambios.json`, `catalogo_omie.json`,
`produtos_genericos.json`, `pilar-config.json`, `config/fornecedores-bloqueados.json`.

### `dados.json` — store principal (objeto)
Lido por `lerDados()` (garante as chaves-array). Chaves:
- `pilar_processos: []` — os processos de importação (ver schema abaixo).
- `pilar_demandas: []` — demandas/cotações (Nova Demanda).
- `pilar_simulacoes: []` — simulações (cotações) da Calculadora. Cada item = `{ id, nome, ...getSimState() }`.
  **Schema estendido p/ criação via API (dez/2026, ex.: Astrid):** cada `items[]` agora carrega `ncm`
  e `aliquotas` (frações — `itemAliq`: ii, ipi, pis_imp, cof_imp, icms_inter/intra, reg_espec_inter/intra),
  tornando a sim **self-contained** (reabre com os mesmos impostos sem depender do catálogo). No
  `applySimState` a alíquota do item resolve por prioridade: (1) produto do catálogo pelo nome; (2)
  `item.aliquotas` (frações); (3) `item.ncm` + um mapa de topo `ncm_aliquotas` (NCM → `{ii,ipi,pis,cofins}`
  em **%** — formato da planilha da Astrid; ICMS/reg.espec. caem no default se omitidos); (4) só `item.ncm`.
  `getSimState` salva `ncm`+`aliquotas` por item. Criação: `POST /api/simulacoes` (array, merge por id).
- `pilar_config: {}` — configurações; inclui `frete_referencia` (frete 40'HC de
  referência, alimentado pela Astrid **ou lançado à mão** em Configurações) e `defaults`
  (custos operacionais padrão). Forma: `frete_referencia = { atual: {valor_usd, data},
  historico: [{valor_usd, data}, …] }` — `historico[0]` = mais recente; `atual` = topo.
  Tela "Frete de Referência 40'HC" (Configurações): destaque do atual + histórico com
  🗑 Apagar (`freteRefApagar` → `freteRefRemover`, promove o próximo) + **entrada manual**
  (Valor USD + Data, default hoje; `freteRefAdicionar` → `freteRefIncluir` faz `unshift`
  e seta `atual`; valida valor > 0 e data). Ambos persistem via
  `localStorage.setItem('pilar_config')` → auto-sync → `POST /api/dados` (merge) e
  re-renderizam só `#cfg-frete-ref-body`. **À prova de erro (dez/2026):** `salvarConfig`
  ("Salvar Configurações") também grava o frete se o campo `#cfg-frete-ref-valor` tiver valor > 0
  (usa a data do campo ou hoje; chama `freteRefIncluir`, limpa o campo p/ não duplicar) — cobre o
  caso de o usuário digitar o valor e clicar em "Salvar Configurações" em vez do botão ➕; campo
  vazio → não mexe (diff zero). A Calculadora lê `.atual` do servidor (`/api/dados`) e só
  pré-preenche o frete quando o campo ainda é o default `3500` (reload pega a referência nova). `freteInicialNovoProcesso` lê `.atual` para
  sugerir o frete no Novo Processo.
  No servidor, `pilar_config` é mesclado por sub-chave no `POST /api/dados` (gravador parcial —
  ex.: Astrid só com `frete_referencia` — não apaga `defaults`/`empresa`/`omie`).
- `pilar_descricoes_di: {}` — descrições de DI por família/código.

### `fornecedores.json` — cadastro de fornecedores (array) [Fatia 1]
`{ nome, endereco, dados_bancarios, pais_origem }` — `endereco` e `dados_bancarios`
são TEXTO LIVRE (blocos com quebras de linha). Fonte do match do memorando de câmbio.

### `cambios.json` — histórico de fechamentos de câmbio (array) [Fatia 2B] — APPEND-ONLY
Cada registro (gravado por `mcBuildRegistro` — pelo 🏦 da seção 5 ou pelo fechamento em lote
da aba Câmbio › Em Aberto, sempre UM por parcela — regenerável em PDF pela Rastreabilidade):
```
{ id, criado_em, processo_id, processo_num, parcela_id, fornecedor,
  data_emissao, data_fechamento,
  exportador:{ nome, endereco, dados_bancarios, pais_origem },
  importador:{ nome, cnpj },
  itens_cambio:[ { _parcela_id, invoice, bl, valor_usd, moeda, taxa, valor_reais, prev_embarque } ],
  total:{ usd, reais },
  modalidade:{ antecipado_pct, avista_pct, aprazo_pct, outros_pct, outros_desc, fluxo } }
```

### `catalogo_omie.json` — catálogo Omie (array), sincronizado da API/planilha Omie
`{ produto, codigo, ncm, familia, unidade, peso_liq_unit, peso_bruto_unit, ii, ipi,
  pis_importacao, cofins_importacao, ..., origem:'omie' }`.

### `produtos_genericos.json` — catálogo genérico (array), semente `produtos_genericos.seed.json`
Mesma forma do Omie + `origem:'generico'`. Base de alíquotas por produto/NCM.

### Schema de um **PROCESSO** (`pilar_processos[i]`)
```
{
  id, numero (ex "PIL-009-2026"), status ('ativo'|'finalizado'), criado_em, atualizado_em,
  dados_gerais: { data_pedido, cliente, fornecedor, pais, incoterm, numero_proforma,
                  prev_embarque, prev_chegada_porto, prev_chegada_cliente,
                  cliente_sem_ie (bool → DIFAL), aliq_interna_destino (%) },
  cambios: { di:{taxa}, fiscal:{taxa}, cliente:{taxa} },
  frete: { valor_usd, containers },
  custos_defaults: { comissao_pct, frete_rodoviario, siscomex, despachante,
                     agente_cargas, armazenagem, capatazia, operador_logistico },
  itens: [ { codigo, descricao, quantidade, fob_unit_usd, unidade, margem_pct,
             pv_fixo_usd?, aliquotas:{ii,ipi,pis_*,cofins_*,icms_*,reg_espec_*}, resultado? } ],
  operacional: { invoice:{num,data}, packing:{num,data}, bl:{num,data}, di:{num,data},
                 conteineres, navio, viagem, free_time_dias, demurrage, onedrive_link,
                 recebidos:{...checklist}, enviados:{...checklist} },
  notasFiscais: [ {tipo,numero,data} ],
  pagamentos_fornecedor: [ { id, descricao, percentual, valor_usd, data_prevista,
                             data_realizada, cambio, valor_reais, status ('previsto'|'pago'|'atrasado'), usd_manual } ],
  recebimentos_cliente:  [ { ...análogo, status ('previsto'|'parcial'|'recebido'|'atrasado'),
                             cliente?,                      // cliente opcional: parcela de um cliente; vazio/ausente = processo inteiro
                             baixas?: [ {id, data, valor_reais} ] } ],  // pagamentos PARCIAIS do cliente (modelo Omie: título + baixas).
                             // Com baixas, status é DERIVADO (fcSyncStatusBaixas): soma<valor→'parcial', soma≥valor→'recebido' (data_realizada = data da última baixa).
  numerario_despachante: [ ... ],
  resultado: { fob_total_usd, cif_total_brl, custo_final_total, nf_total_brl, lucro_brl, margem_pct, ... },
  pvItens?, demandaId?,  // quando o processo nasceu de uma demanda
  proposta?: {           // estado salvo da tela Proposta — CLIENTE ÚNICO (propSalvar)
    cliente, numero, qtd_containers, tipo_container,
    itens:[{codigo,produto,quantidade,unidade,pvUnitarioUSD}], grupos_nomes:{key→nome},
    pct_sinal, cambio_sinal, data_sinal, data_venc_sinal, cambio_ref, data_ref,
    dias_antes, frete_usd, modalidade_frete, prazo_entrega, observacoes,
    pagamento:{ modalidade:'avista'|'aprazo', parcelas?, periodicidade?, dias_1a_parcela? }, salvo_em },
  propostas?: { [cliente]: <mesmo objeto de proposta> }  // MULTI-CLIENTE (itens de 2+ clientes no processo)
}
```

---

## 3. BACKEND (`painel-proxy.js`)

### Helpers de I/O e store
- `lerJson(file, fallback)` — parse tolerante (retorna `fallback` em erro).
- `gravarAtomico(file, obj)` — escreve `.tmp` e `renameSync` por cima (**atômico**: crash
  no meio não corrompe o arquivo).
- `lerDados()` — lê `dados.json` garantindo `pilar_processos/demandas/simulacoes` como arrays.
- `salvarDados(d)` = `gravarAtomico(DADOS_FILE, d)`.
- `mergeFatiaPorId(req,res,chave,label)` — **merge por id** (upsert, nunca remove o
  omitido) das fatias-array do `dados.json`; `?modo=substituir` faz replace total.
  Para `pilar_processos` roda `validarCodigosProcessos` → `gerarCodigosFaltantes` →
  `completarNcmAliquotas` antes de gravar (rejeita código malformado com 400).
  **Processo já existente → `mesclarProcesso` (merge de chaves de TOPO)**, não replace.
  Demais fatias (demandas/simulações) seguem replace por item.
- `mesclarProcesso(existente, item)` — `{ ...existente, ...item }`. **Contrato de escrita
  parcial de processo:** chave AUSENTE no payload = preservada do disco; chave presente =
  substituída inteira (sem deep merge — mandar `dados_gerais` parcial ainda troca o objeto
  `dados_gerais` todo). Consequência: **não dá para remover uma chave de topo via POST**
  (o front não faz isso). Sinaliza suspeita (`payload_sem_itens` / `itens_zerados_no_payload`)
  quando o disco tinha itens>0 — só `console.warn` + log; o merge já evita a perda.
  Origem: incidentes PIL-007/008/010/021 (ago–out/2026) — o sync Handline da Astrid gravava
  `{id,numero,status,dados_gerais}` e o replace apagava itens/câmbios/custos.
- `logGravacao(req, rota, antes, depois, extra)` — 1 linha JSON em **`logs/gravacoes.jsonl`**
  (gitignorado) por escrita em fatia-array: `ts`, `ip` (`x-forwarded-for`), `ua`, `rota`,
  `modo` (`merge`/`substituir`/`dados`/`delete`), `n_payload`, `suspeitos` e, por id
  ALTERADO, `numero`, `chaves:[antes,depois]`, `itens:[antes,depois]` (`null` = não existia).
  Chamado em `mergeFatiaPorId`, no `POST /api/dados` (só quando traz `pilar_processos`) e
  nos 3 DELETEs. Sem rotação (crescimento pequeno; podar à mão se precisar).
- `chamarAnthropic(systemPrompt, mensagens)` — POST `api.anthropic.com/v1/messages`
  via HTTPS puro; chave **só** de `process.env.ANTHROPIC_API_KEY` (nunca de arquivo);
  modelo `claude-sonnet-4-6`, `anthropic-version: 2023-06-01`.

### Rotas `/api/*`

| Método/Rota | O que faz |
|---|---|
| `POST /omie` | Proxy da API Omie (resolve CORS); credenciais de `pilar-config.json`. **Só fala com `/api/v1/geral/produtos/`** (OMIE_PATH fixo). |
| `GET /api/omie/conciliacao` | **[Fase A]** Pagamentos de cliente REALIZADOS no Omie, casados por projeto (PIL-xxx) aos processos ativos. `?nocache=1` zera o cache. 503 se sem credenciais. |
| `GET /api/dados` | Retorna o `dados.json` inteiro. |
| `POST /api/dados` | **Merge defensivo BLINDADO**: parte do disco e só sobrescreve chaves presentes no payload (chave ausente = preservada); valida tipos; escrita atômica. Evita apagar fatias por omissão. **Só chaves conhecidas** (`pilar_processos`, `pilar_config`, `pilar_descricoes_di`, `pilar_demandas`, `pilar_simulacoes`); qualquer outra é descartada com `console.warn` (não suja a raiz). **`pilar_config` = merge por SUB-CHAVE** (`{...disco, ...payload}`, 1 nível): POST só com `frete_referencia` preserva `defaults`/`empresa`/`omie` e vice-versa; cada sub-chave enviada substitui a do disco inteira. **Blindagem do frete (dez/2026):** um `frete_referencia` recebido com `atual.data` mais antiga que a do disco (ou sem data válida) é **rejeitado** e o do disco é preservado (`_dataFRAtual`, compara ISO lexicográfico) — impede que um gravador defasado (Astrid/sync automático com cache antigo) **rebaixe** o frete atual; data igual/mais nova substitui normal. `pilar_descricoes_di` segue **replace** de propósito (o painel exclui códigos via `diDeletar`; merge os ressuscitaria). Limpeza de lixo antigo na raiz: `node limpar_raiz_dados.js` (dry-run) / `--aplicar` (backup `dados.json.bak-<ts>` + escrita atômica). `pilar_processos` presente → o ARRAY é substituído pelo do payload, mas cada processo já existente passa por `mesclarProcesso` (objeto parcial não encolhe). Loga em `gravacoes.jsonl`. |
| `GET/POST/DELETE /api/produtos-genericos[/:nome]` | Catálogo genérico: GET lê; POST faz merge por nome (`?modo=substituir` com guarda de encolhimento ≥20); DELETE remove 1 por nome. |
| `GET/POST /api/catalogo-omie` | Catálogo Omie: GET lê; POST substitui o array inteiro. |
| `GET/POST /api/fornecedores` | **[Fatia 1]** Cadastro: GET lê; POST substitui o array inteiro. |
| `GET/POST /api/cambios` | **[Fatia 2B]** Histórico de câmbio: GET lê; **POST é APPEND-ONLY** (recebe UM registro, faz `push`, carimba `id`/`criado_em`; nunca sobrescreve). |
| `GET /api/produtos` | Alias read-only do catálogo genérico (compat). `POST` → 410. |
| `GET/POST/DELETE /api/processos[/:id]` | GET lista/1; **POST = `mergeFatiaPorId('pilar_processos')`** (merge por id + merge de chaves de topo do processo — POST parcial só atualiza as chaves enviadas); DELETE remove 1. Toda escrita loga em `gravacoes.jsonl`. |
| `GET/POST/DELETE /api/demandas[/:id]` | Fatia `pilar_demandas` (merge por id). |
| `GET/POST/DELETE /api/simulacoes[/:id]` | Fatia `pilar_simulacoes` (merge por id). |
| `GET /api/banco-di` | Lê `banco_di.json` (templates de descrição de DI por família). |
| `POST /api/etiquetas` | Gera etiquetas `.xlsx` (via script Python). |
| `POST /api/proposta` | Gera proposta `.docx` (via `gerar_proposta.py`): corpo com itens agrupados + anexo (larguras fixas) com todos os itens. Body inclui `itens` (com `codigo`), `grupos`, `modalidade_frete`, `pagamento` (à vista / a prazo). |
| `GET /api/resumo-diario` | **Read-only**. Monta o briefing diário consumido pela **Astrid** (Telegram): processos ativos, parcelas/recebimentos próximos etc. |
| `GET /api/impostos-posvenda` | **Read-only**. Impostos pós-venda por processo via a régua única (`calc-processo.js`). |
| `GET /api/grok/briefing` | **Read-only, p/ agente externo (Grok Bot). Token OBRIGATÓRIO** (variável de ambiente `GROK_API_TOKEN`, injetada no PM2 como `ANTHROPIC_API_KEY`; sem a var → **503**, nunca abre por omissão). Aceita `Authorization: Bearer <token>` **ou** header `X-Grok-Token`. Retorna só o **operacional** dos processos `status==='ativo'`: `processo`, `cliente`, `fornecedor`, `pais`, `produtos` (descrições DISTINTAS dos itens, truncadas em 80 ch) e `datas` (embarque/porto/cliente). **NÃO expõe** custos, FOB, quantidade, margens, impostos nem câmbios. Só GET — o agente não escreve. Fonte: `montarBriefingGrok()`. |
| `POST /api/grok/mcp` | **Servidor MCP (Streamable HTTP, JSON-RPC 2.0)** — é o que o Grok Bot registra como conector "HTTPS remoto". Mesma proteção do briefing (`GROK_API_TOKEN` via `Authorization: Bearer` ou `X-Grok-Token`, passado nos "Cabeçalhos HTTP" do Grok). **Stateless** (sem sessão). Métodos: `initialize`, `tools/list`, `tools/call`, `ping`; notificações (sem id) → **202** sem corpo. Uma tool: **`listar_processos_ativos`** (= `montarBriefingGrok`, mesma blindagem sem custo/FOB/margem). GET → 405 (sem SSE). |
| `POST /api/grok/acoes` | **MCP de ESCRITA (Fase 2)** — 2º conector do Grok ("ações"). Token SEPARADO `GROK_WRITE_TOKEN` (revogável sem afetar a leitura; sem a var → 503). Rate limit `GROK_WRITE_LIMIT`/min (janela deslizante, conta tentativas) + tamanho máx. por nota/demanda. Tools: **`anexar_nota_pesquisa(processo, texto)`** → `push` em `proc.notas_grok[]`; **`abrir_demanda(titulo, descricao?, cliente?)`** → `push` em `pilar_demandas`. **Tudo append-only e nasce `status:"pendente"`, `fonte:"grok"`** — só vale após aprovação humana no painel. Nunca toca `dados_gerais`/custos/itens/financeiro. Loga em `gravacoes.jsonl` (`modo: grok_nota`/`grok_demanda`). |
| `POST /api/ia/chat` | Chat com IA. Valida `fluxo` (`qualificacao`/`proposta`/`extracao`) + `mensagens`; teto de base64 (imagens); rate-limit 20/min; `systemPrompt` de `prompts/<fluxo>.md`; chama `chamarAnthropic`. |

### Auto-sync do `dados.json` (frontend → backend)
No `painel.html`, `localStorage.setItem` é interceptado **via `Storage.prototype.setItem`**
(só age quando `this === localStorage`). **Não** usar `localStorage.setItem = fn`: no
Safari/WebKit essa atribuição na instância é ignorada em silêncio → o hook nunca disparava,
nenhum `POST /api/dados` saía e o frete/config "voltava" no próximo load (bug dez/2026; Chrome
aceitava, por isso passou despercebido). `_lsSetOrig(k, v)` chama o setItem original do
protótipo (grava no cache sem disparar sync). Mudança nas chaves do
`_PILAR_KEYS` (`pilar_processos`, `pilar_config`, `pilar_descricoes_di`) registra a chave em
`_syncKeys` e dispara `_apiSincronizar()` (debounce 400ms) → `POST /api/dados`. **Sync GRANULAR
(dez/2026):** o POST envia **só as chaves que mudaram** (`_syncKeys`), não o store inteiro — o
servidor faz merge por chave (ausente = preservada). **Corrige bug crítico:** antes o sync mandava
SEMPRE `pilar_processos` junto; um único processo com código de item inválido fazia o
`POST /api/dados` ser rejeitado (400 na `validarCodigosProcessos`) e **a gravação de config/frete
ia junto** — por isso o frete/`defaults` não salvavam. Agora um update de config manda só
`pilar_config` e não passa pela validação de processos. Processos têm rota própria
(`/api/processos`, merge por id — todo save chama `_apiSalvarProcessos`); o **Importar dados** ainda
inclui `pilar_processos` porque faz `setItem` dessa chave. `pilar_demandas`/`pilar_simulacoes` não
vão mais no payload (têm rotas próprias e o merge preserva as ausentes). **Catálogos, fornecedores e
câmbio NÃO passam por aqui** — têm rotas próprias e são salvos explicitamente.

---

## 4. FRONTEND (`painel.html`)

### Navegação
- Menu lateral com seções: Visão Geral, Importação, Documentos, **Financeiro**, Produtos, Sistema.
- `navTo(el, renderFn)` → seta `location.hash`; `hashchange` → `aplicarHash()` →
  `_apiCarregarProcessos()` + `_despacharHash()`. Tabela `ROTAS` (hash→{fn,nav}) e
  `_fnParaHash` (fn→hash). Cada tela é uma `render*()` que preenche `#vc`.
- Boot: `_apiCarregar()` faz `Promise.all` de `/api/dados`, `/produtos-genericos`,
  `/catalogo-omie`, `/fornecedores`, `/cambios` → popula os caches em `localStorage`
  (`pilar_*`), sem disparar o hook de sync.

### Telas (`render*`)
- **Linha/tipo de produto (`linhaProduto`, dez/2026):** detecção em 3 níveis, por item.
  **(1) Override manual** — `dados_gerais.produto_manual` (campo `#np-produto-manual` no header da
  seção 3; vazio = auto). Quando preenchido, vence tudo. **(2) Descrição** — `linhaDeDescricao(desc)`
  normaliza (maiúsc/sem acento) e casa por palavra-chave via `LINHA_DESC` (específico→genérico:
  "Microfibra Estampada"/"Microfibra Lisa"/"Microfibra", "Flanel Estampado", "Flannel Fleece",
  Blackout, Cobre leito, Sherpa, Voil, Colcha, Rodapé, Escora, Tapete, Almofada, Toalha, Cortina).
  É a fonte **preferencial** (mais confiável que a sigla). **(3) Sigla** — `LINHA_FAMILIA` (4 letras
  do `codigo`/`familia` do item) como fallback. `linhaDeItens(itens)` devolve as linhas DISTINTAS
  (ex.: "Microfibra Lisa, Blackout"). Aparece no header da **seção 3** (`#np-linha-produto`,
  atualizado por `npAtualizarLinha` em `npRecalcular`; some quando há override manual) e numa coluna
  **"Produto"** no pipeline do Dashboard (após Cliente) + no Excel/PDF. Nada detectado → vazio/"—".
  `produto_manual` é persistido em `dados_gerais` por `npBuildProcessoAtual` e `npSalvar`.
- **Dropdown de FAMÍLIA do item novo (`npmFamiliasDosCatalogo`, dez/2026):** lista = `NPM_FAMILIAS`
  (fixa) ∪ prefixos de 4 letras dos códigos do **Catálogo Omie**, dos **genéricos** E das famílias
  **já usadas em qualquer processo salvo** (`pilar_processos`). Assim, ao cadastrar/usar uma família
  nova num processo, ela "sobe" sozinha no dropdown dos próximos itens — sem hardcode. `NPM_FAMILIAS`
  e `LINHA_FAMILIA` só guardam as famílias canônicas (ex.: FLFQ = Flannel Fleece). Família sem produto
  no catálogo aparece no dropdown, mas não auto-preenche NCM/alíquotas (sem fonte) — daí "NCM sem
  alíquotas" até cadastrar um produto dela no Catálogo Omie.
- **Tabela de itens — seção 3 (dez/2026):** rodapé (`npAtualizarRodape`) mostra **Total de Qtd
  agrupado por unidade** (KG · M · PC…, pois não se somam) **e** Total FOB USD. Cada linha tem
  **Duplicar** (`npDuplicarItem`, ícone ⧉): clona o item herdando a estrutura do código
  (FAMILIA.LARGURA.GSM), gera o **próximo sequencial** (varre `_itens` + Catálogo Omie), limpa
  cor/estampa e insere logo abaixo — ágil p/ variações de cor. Ao trocar p/ família sem produto no
  catálogo, `npmAtualizar` **limpa** Tipo/Matéria-prima não editados (não herda da família anterior).
- **Dashboard** (`renderDashboard`) — visão geral, alertas, atalhos. O card "Processos Ativos —
  Pipeline" tem botões **Excel** e **PDF** (dez/2026): `dashPipelineExport()` monta os dados em texto
  dos processos ATIVOS (Processo, Cliente, Produto, Embarque, Chegada Porto, Chegada Cliente — datas BR),
  **ordenados por Chegada ao Cliente crescente** (FUP; sem data por último — só no relatório, a tela
  mantém a ordem). `dashExportExcel`
  usa xlsx-js-style (cabeçalho turquesa, FOB numérico, autofiltro) e `dashExportPDF` usa **html2pdf**
  (CDN adicionado ao `painel.html`, mesma versão 0.12.1 da Calculadora) numa tabela A4 paisagem. Só
  leitura; nomes `Pipeline_Processos_<data>.xlsx/.pdf`.
- **Relatório Geral** (`renderRelatorioGeral`) — consolidado imprimível.
- **Processos** (`renderProcessos`) — lista/tabela filtrável; abre um processo.
- **Novo/Editar Processo** (`renderNovoProcesso`) — o formulário grande (dados gerais,
  câmbios, frete, itens, operacional, e as seções 5/6/7 de caixa). É onde vive o
  botão 🏦 do memorando de câmbio (por parcela).
- **Nova Demanda** (`renderNovaDemanda`) — cotação assistida por IA (fluxos qualificação/proposta).
- **Documentos:** Order Request (`renderOrderRequest`), Proposta (`renderProposta`),
  Pedido de Embarque (`renderPedidoEmbarque`), Resumo Despachante (`renderResumoDespachante`).
  Todos geram PDF via **HTML + `window.print()`** no `#or-print-area` (não há lib de PDF);
  o CSS `@media print` esconde a UI e mostra só a área de impressão.
  - **Seletor de processo**: os 4 documentos listam **apenas processos ativos**
    (`filter(p => (p.status || 'ativo') === 'ativo')` antes do `.reverse()`; status
    ausente conta como ativo). Finalizados/concluídos só aparecem na tela **Processos**
    (`renderProcessos`), que continua mostrando todos.
  - **PV unitário USD por item — precedência única dos documentos** (helpers
    `pvUnitCalcMap(proc)` + `pvUnitUSD(it, mapa)`, definidos junto de
    `rdBuildProcParaCalc`): `it.resultado?.pv_usd` → `it.pv_fixo_usd` → `pvUSD`
    calculado (`rdBuildProcParaCalc` + `npCalcResultado` → `itens_resultado[]`,
    mapa casado por REFERÊNCIA de item — filtros não desalinham índices).
    Consumida pelos 3 pontos: Proposta (`propSelecionarProcesso`), Pedido de
    Embarque (`peCompute`) e Fluxo de Caixa (`fcNfTotalUSD`) — documento e tela
    nunca divergem, inclusive em processo manual (PV derivado de FOB+margem).
    **`rdBuildProcParaCalc` copia `dados_gerais` (regime, reforma, cbs_pct,
    cobre_cambio/FOC, cliente_sem_ie, aliq_interna_destino)** — correção dez/2026:
    sem isso, o PV desses 3 documentos caía nos defaults (regime real, ATUAL, cobre
    câmbio) e ignorava reforma/CBS/FOC, fazendo o Pedido de Embarque sair com a NF
    cheia (ex.: R$ 100.150) em vez do FOC (R$ 59.643). Validado nos dois cenários.
    Só o PV resultante entra nos documentos — FOB/custo/margem continuam fora.
  - **Tabela de itens do Pedido de Embarque** (`peDocHTML`/`peLinhasHTML`, 7 colunas):
    `Descrição | Qtd Embarcada | Un | Preço Unit USD | Preço Unit R$ | Total USD | Total R$`.
    **Preço Unit R$** = `r.precoBrl` (já calculado em `peCompute`: `pvUsd × cambioMedio`,
    o câmbio médio ponderado por todas as parcelas do cliente — ou, no cliente 100% à vista,
    pelas parcelas do fornecedor; ver *PE à vista*), exibido com **4 casas** — mesma precisão do
    Preço Unit USD. É só renderização: o motor (`peCompute`) não mudou. No `tfoot`,
    Un / Preço Unit USD / Preço Unit R$ ficam vazias (não somam); só Qtd, Total USD e
    Total R$ totalizam. `peRefreshNumbers` não toca nessa célula — `precoBrl` não
    depende da qtd digitada. Larguras de impressão: `col-desc` 32% + 6 × `col-num` 10%.
  - **Herança na Proposta** (`propSelecionarProcesso`): com `proc.pvItens`
    (processo nascido de demanda) herda qtd+PV de lá e a **unidade** de
    `proc.itens` (por índice). Sem `pvItens` (processo manual), usa a precedência
    acima, arredondada a 4 casas (mesma precisão exibida pelo PE). Campo continua
    editável — o PV herdado é só o valor inicial. O **câmbio do sinal** também é
    herdado: 1ª parcela de `recebimentos_cliente`, fallback câmbio fiscal/DI —
    mesma regra do PE (`peSelecionar`).
  - **Agrupamento no corpo** (`propRecalcGrupos`/`propRenderGrupos`): entre os
    cards *Itens* e *Sinal* há o bloco **"Grupos (corpo da proposta)"**. A chave é a
    **descrição truncada em cascata** (`_propNomeGrupo`): 1) tem "…GSM" →
    trunca logo após (`/^(.*?\d+\s*GSM)/i`, têxtil); 2) senão, tem " COR " → trunca
    **antes** dele (`/\s+COR\b.*$/i`, enxoval — ex.: "COBRE LEITO UNIQUE KING COR 05
    - ROSE" → "COBRE LEITO UNIQUE KING"); 3) senão → descrição inteira. Chave =
    nome truncado **+ unidade + PV unitário**; qtd = soma. O
    **nome** do grupo é editável (persistido por chave em `_propGruposNomes`,
    reaplicado a cada reagrupamento); qtd/PV são só leitura. É o que sai no corpo
    da proposta — **um parágrafo por grupo**, sem marcador, PV unitário em negrito;
    a frase do total é emendada no último grupo. O **anexo** lista todos os itens
    (sem agrupar).
  - **Novos campos do payload** (`gerarProposta` → `POST /api/proposta`):
    `grupos: [{produto, qtd, unidade, pv_unit_usd}]` (nome editável do corpo),
    `modalidade_frete` (texto; default `"o container de 40hc"`, alternativa `"LCL"`;
    campo em *Condições gerais*) e `codigo` em cada item de `itens` (herdado de
    `proc.itens`, sem input na tela — usado só na coluna *Código* do anexo).
  - **Gerador `gerar_proposta.py`**: `fmt_preco` usa **2 casas quando PV ≥ USD 1**
    e **4 casas quando < 1**. `grupos_norm` usa os `grupos` do payload quando
    presentes (respeita nomes editados), senão agrupa (`agrupar`/`nome_grupo`, mesma
    regra do painel). `expandir_grupos` clona o parágrafo `{{GRUPOS}}` (recuado, sem
    marcador) por grupo, montando runs com negrito no PV. `adicionar_anexo` acrescenta,
    após quebra de página ao fim do documento, o **"Anexo — Relação de Itens"**: tabela
    Arial 9pt, cabeçalho em negrito e bordas simples, colunas
    `Código | Descrição | Qtd | Un | PV Unit. USD | Total USD` (coluna *Código* só
    quando algum item tem código) e linha final **TOTAL GERAL** (qtd e USD somados).
    O Sinal (i) é um único parágrafo contínuo; quando `data_venc_sinal` vem vazio,
    "até o dia " é removido (evita "à vista até o dia na conta"). Modelo mantém apenas
    qtd/tipo de container nos dados; não há mais linha de container no texto.
    A tabela do anexo tem **larguras fixas (DXA)**: `tblLayout=fixed` + `tblGrid` +
    `tcW` por célula (`_tabela_larguras`); com coluna Código
    `1818/3564/992/567/1418/1285`, sem Código a Descrição absorve os 1818 (`5382`).
    Ordem canônica de `<w:tblPr>` mantida (`_tabela_bordas` insere `tblBorders`
    antes de `tblLayout`).
  - **Formatação dos blocos do corpo** (`_reformar_modelo.py`, passos idempotentes):
    o parágrafo `{{GRUPOS}}` e o "Valor de referência…" seguem o **pPr alvo** do item
    (`pStyle=PargrafodaLista` + `spacing after=0 line=360` + `ind left=720 firstLine=0`)
    e **rPr** Arial sz 18 **sem** `w:color`/`w:b`/`w:highlight` (marca de parágrafo e
    runs). Antes, `{{GRUPOS}}` herdava `w:color=404040` (cinza) e o "Valor de referência"
    saía em `SemEspaamento` (entrelinha simples) com negrito+realce amarelo residuais.
    `gerar_proposta.py` (`_mk_run`/`substituir`) não injeta cor nem realce ao montar/
    substituir os textos (o PV do grupo continua o único run em negrito).
  - **Cabeçalho e rodapé em todas as páginas** (`_reformar_modelo.py`): o `sectPr` deixou
    de usar `titlePg`; agora um único par **default** aponta `header1.xml` (logo PILAR)
    e `footer2.xml` (institucional), então a página do anexo também sai com logo e rodapé
    completos. O nº de página (campo `PAGE`) foi adicionado discretamente à direita do
    `footer2` (antes só o `footer1` simples — hoje órfão — o trazia).
  - **Salvar proposta** (`propSalvar`/`propRestaurarEstado`/`_propColetarEstado`):
    o botão **"💾 Salvar proposta"** persiste o estado da tela em **`proc.proposta`**
    (cabeçalho, `_propItens` c/ `codigo`, nomes de grupo editados, sinal, datas,
    referência em R$, condições gerais, `modalidade_frete`, observações e a config
    de pagamento) pelo **padrão canônico** de fatia do processo (merge por `id` via
    `_apiSalvarProcessos`, sem clobber — igual `_procSetStatus`). `propSelecionarProcesso`
    restaura tudo de `proc.proposta` quando existe; senão cai na herança dos dados do
    processo. **Gerar o `.docx` também salva** (`gerarProposta` chama `propSalvar(true)`).
  - **Proposta por cliente (multi-cliente)** — um processo pode ter itens de clientes
    diferentes (`it.cliente` em `proc.itens`; ex.: PIL-008 com BARRIGA e JUMA). O
    fornecedor/desembaraço é um pedido só (**Order Request e Resumo Despachante NÃO
    mudam**); só a **venda** é segregada. `propSelecionarProcesso` deriva os clientes
    distintos (`_propClientesDistintos`): **0/1 → sem seletor** (comportamento atual,
    diff zero); **2+ →** card **"Cliente"** (`prop-cliente-sel`), default o 1º cliente.
    `_propCarregar()` (comum a processo/cliente) filtra `_propItens` só do cliente
    selecionado a partir de `proc.itens`, sempre pela via `pvUnitCalcMap` (o rateio do
    cálculo é sobre o processo inteiro; ignora `pvItens` no modo multi); cabeçalho,
    grupos, totais, sinal/parcelas, resumo e anexo ficam por cliente. `propSelecionarCliente`
    troca o cliente e recarrega. **Persistência:** multi salva em **`proc.propostas[cliente]`**
    (merge no objeto — salvar BARRIGA não clobbera JUMA); cliente único segue em
    `proc.proposta` (compat total). O `.docx` leva só os itens/grupos/valores do cliente
    e o nome do arquivo usa o cliente selecionado (`… - BARRIGA.docx`). No modo multi, o
    **câmbio do sinal** herda da 1ª parcela DO cliente selecionado (fallback: 1ª parcela
    "todos" → fiscal/DI). O Pedido de Embarque segue o mesmo molde (ver *PE por cliente*
    abaixo).
  - **Recebimentos do Cliente por cliente [Fase 2]** (Seção 6 do Novo/Editar Processo):
    cada parcela de `recebimentos_cliente` tem `cliente?` opcional (vazio/ausente = processo
    inteiro; nada é migrado). Coluna **"Cliente"** (select: clientes de `proc.itens` +
    "— todos —") aparece só quando há **2+ clientes distintos**. A **base do %** é a NF do
    cliente da parcela (`_fcNfClienteUSD`, soma qtd×PV via `pvUnitUSD/pvUnitCalcMap` —
    mesma de `fcNfTotalUSD`); parcela "todos" usa a NF total. Rótulo da seção mostra os
    subtotais ("Total NF: USD X — BARRIGA: USD Y · JUMA: USD Z"). **Conferência de 100%
    por grupo** (`fcAtualizarFootRec`): cada cliente deve fechar 100% da sua NF;
    `fcRedistribuirRecebimentos` redistribui dentro de cada grupo. Consolidados (Fluxo de
    Caixa `fcConsolidadoEventos`, Relatório Geral `parcRows`) exibem "— <cliente>" na
    descrição quando presente (sem mudança de cálculo). **Cliente único → coluna some,
    comportamento e valores idênticos.**
  - **Pedido de Embarque por cliente (multi-cliente) [Fase 3]** — espelha a Proposta, só
    filtro + UI (nada é gravado; dados e cálculo inalterados). `peSelecionar` usa
    `_propClientesDistintos`: **0/1 → sem seletor, `_peClienteSel = null`, HTML idêntico ao
    anterior (diff zero validado em jsdom)**; **2+ →** card **"Cliente"** (`pe-cliente-sel`),
    default o 1º cliente; `peSelecionarCliente` troca e refaz os campos
    (`_pePreencherCampos`: câmbios/datas/condição) e o preview.
    - **Parcelas (`_peRecs()`)** — única fonte de `peCondPgto`, `_pePreencherCampos`,
      `peCompute` e `peDuasParcelas`: cliente único → `recebimentos_cliente` inteiro;
      multi → parcelas com `.cliente` = selecionado (o % já é sobre a NF do cliente —
      Fase 2); sem parcelas próprias → parcelas "todos" (cliente vazio; % aplicado ao
      subtotal do cliente); sem nenhuma → `[]` (câmbio fiscal/DI, layout "pagamento total").
      Sinal/saldo continuam `recs[0]`/`recs[1]` — agora desse subconjunto.
    - **Itens:** `peCompute` filtra `it.cliente` do selecionado (itens sem cliente não
      entram em nenhum PE no modo multi); cada linha carrega `idx` = posição em
      `proc.itens`. **`_peQtd` é indexada por `proc.itens`** (preenchida 1× por processo)
      → `peSetQtd(r.idx)`; qtds editadas sobrevivem à troca de cliente. PV via
      `pvUnitCalcMap` do processo inteiro (rateio inalterado).
    - **Documento/PDF:** `CLIENTE:` mostra o cliente selecionado; título do preview
      "— cliente". `pePrint` no modo multi troca `document.title` para
      `Pedido de Embarque - <nº> - <cliente>` (nome do PDF no navegador) e restaura no
      `afterprint`; cliente único não mexe no título.
  - **Pedido de Embarque a prazo (N parcelas)** — só leitura/render + cálculo de exibição
    (nada é gravado; fonte única = `_peRecs()`, i.e. `recebimentos_cliente` do cliente;
    `proposta.pagamento` NÃO é consultado). Gate `peNParcelas()` = `_peRecs().length >= 3`.
    **1 parcela (à vista) e 2 (sinal/saldo) seguem o caminho original intacto** — controles,
    HTML, ids e fórmula idênticos (diff zero validado em jsdom; inclusive 2 parcelas ambas
    após faturamento continuam rotuladas SINAL/SALDO — limitação conhecida, aceita).
    - **Estado:** `_pePar[]` (câmbio/data editáveis por parcela, em memória, como `_peQtd`),
      montado por `_peMontarPar()` dentro de `_pePreencherCampos`: câmbio da parcela →
      da anterior → fiscal/DI; data = `data_prevista`. Controles: `_peRenderCtrlPar()` esconde
      `pe-ctrl-2p` (câmbio/data sinal, câmbio saldo) e `pe-ctrl-datapag` e mostra
      `pe-ctrl-np` (uma linha por parcela → `peSetPar(k, campo, v)`; mudar data refaz
      `peCondPgto`, pois muda a classificação).
    - **`_peParcelas()`:** `{descricao, pct, cambio, data, antecipado}`; % ausente → divide o
      restante entre as sem %. **Antecipada = `data < prev_embarque`** (mesma regra de
      `mcModalidadeDasParcelas`); sem data → após faturamento. **Todas entram, inclusive
      `recebido`** (o PE é a estrutura acordada, não extrato).
    - **`peCompute`:** devolve `parcelas[]` (`usd = totUsd·pct`, `brl = usd·câmbio`);
      `cambioMedio = Σ(pct·100·câmbio)/100` sobre **todas** as parcelas (→ Σ R$ das
      parcelas = Total R$ dos itens); `sinal*` = soma das antecipadas; `saldoPagar*` = soma
      das após faturamento.
    - **Documento (`_peFinN`):** cabeçalho `CÂMBIO MÉDIO`; `pe-fin` com uma linha por parcela
      (`SINAL` / `ANTECIPADO k/A` para antecipadas, `PARCELA k/M` para as demais, com % e
      data; ids `pe-par-usd-k`/`pe-par-brl-k`) + `SALDO A PAGAR` (ou `TOTAL A PAGAR` se
      nenhuma é antecipada — nunca diz "SINAL" nesse caso); texto "…em M parcelas, conforme
      vencimentos acima, … com 1º vencimento em: <data>"; Prev. Pagamento = 1ª parcela após
      faturamento. `peCondPgto`: "20% ANTECIPADO + 80% EM 4X APÓS FATURAMENTO" /
      "100% EM 3X APÓS FATURAMENTO". `peRefreshNumbers` atualiza os ids indexados.
  - **PE à vista — câmbio pelos pagamentos ao fornecedor** — gate: `_peRecs().length === 1`
    (cliente 100% à vista; nunca no caminho N). `_peCambioFornecedor()` devolve
    `cambioMedio = Σ(pct_i·câmbio_i)/Σpct_i` sobre `proc.pagamentos_fornecedor` (Seção 5 —
    sinal no fechamento + saldo pós-embarque, câmbios diferentes); parcela sem câmbio →
    `cambios.di.taxa` (→ fiscal se DI vazio), marcada "(DI)". Sem pagamentos ou Σpct = 0 →
    `null` = comportamento anterior (câmbio da parcela única do cliente, input
    `pe-cambio-sinal`). Com o gate ativo: `peCompute` usa esse `cambioMedio` para
    `precoBrl`/`totBrl` (→ PAGAMENTO TOTAL / TOTAL A PAGAR e texto do pedido, que já usam
    `totBrl`) e devolve `camFornecedor: true`; `peDocHTML` troca o cabeçalho
    `CÂMBIO SINAL | CÂMBIO SALDO` por **`CÂMBIO MÉDIO`**; `_peRenderCtrlPar` esconde
    `pe-ctrl-2p` (inputs sem efeito) e mostra em `pe-ctrl-np` o detalhamento só leitura
    ("R$ 5,5647 = Sinal 30% @ 5,8825 + Saldo 70% @ 5,4285").
    **Tabela financeira (`pe-fin`):** no lugar de "PAGAMENTO TOTAL", `peCompute` devolve
    `parcForn[]` e `peDocHTML` desenha uma linha por parcela do fornecedor — rótulo
    `SINAL` (1ª) / `SALDO` (2ª) / `PARCELA k` (3+), `(pct%) — R$ câmbio` (+ "(DI)" no
    fallback), USD = `totUsd·pct/Σpct`, R$ = USD × câmbio da parcela (ids
    `pe-pf-usd-k`/`pe-pf-brl-k`, atualizados por `peRefreshNumbers`) — e fecha com
    `TOTAL A PAGAR` (`totUsd`/`totBrl`). Valores em centavos; a **última parcela absorve o
    resíduo de arredondamento** → Σ das linhas = TOTAL A PAGAR ao centavo. Ex. PIL-010
    (USD 113.624,13; 20% @ 5,16 + 80% @ 5,4925): SINAL R$ 117.260,10 + SALDO
    R$ 499.264,43 = R$ 616.524,53. **Cliente sinal+saldo (2) e
    a prazo (3+) seguem pelas parcelas do CLIENTE — diff zero validado em jsdom.**
  - **Pagamento do saldo — à vista x a prazo** (seção *Sinal*): select
    `prop-pgmodalidade`; a prazo mostra Nº de parcelas (**≥1**), periodicidade
    (mensal/quinzenal) e **Dias para 1ª parcela (após faturamento)** (`prop-pgdias1a`,
    numérico, default 30, mín 1). Parcelas **iguais** em USD (`saldo ÷ N`, 2 casas),
    **sem juros**, com a diferença de centavos na última (`calc_parcelas`).
    Payload ganha `pagamento: {modalidade, parcelas, periodicidade, dias_1a_parcela}`
    (**número** de dias, não data). O documento diz "vencendo a primeira
    `{{DIAS_1A_PARCELA}}` dias a partir do faturamento" — o número entra direto,
    com extenso. **Compat:** `proc.proposta` salvo no formato antigo
    (`data_1a_parcela`, data) é ignorado no restore e cai no default 30.
  - **Parcela única (N=1)**: com `parcelas=1`, o campo Periodicidade é escondido
    (`propTogglePeriodicidade`) e a cláusula a prazo vira singular. No gerador,
    `ajustar_parcela_unica(doc, com_sinal)` (rodado após `ajustar_variantes` e antes
    de `substituir`, só quando `aprazo` e `n_parc==1`) reescreve o corpo do parágrafo
    a prazo (o que contém `{{N_PARCELAS}}`), preservando o rótulo em negrito: "…em
    **parcela única**, correspondente ao saldo/valor total apurado na data do
    faturamento (valor estimado nesta data: USD `{{VALOR_PARCELA_USD}}`), vencendo
    `{{DIAS_1A_PARCELA}}` dias a partir do faturamento;" (sem periodicidade nem "e as
    demais"). `VALOR_PARCELA_USD` = saldo/total inteiro (`calc_parcelas(...,1)`).
    Sem alteração no modelo (mecânica de reescrita de texto no gerador). Com N≥2,
    texto atual inalterado.
  - **Matriz de variantes (sinal × modalidade)** — o modelo guarda TODAS as
    variantes de parágrafo/bullet e `gerar_proposta.py:ajustar_variantes(doc,
    com_sinal, aprazo)` remove as que não se aplicam (classificadores por texto:
    `_classificar_pagamento`/`_classificar_perda`/`_classificar_cambio`).
    `com_sinal = pct_sinal > 0`.
    - **Condições de Pagamento:** com sinal → **(i) Sinal** + **(ii) Saldo de
      `{{PCT_SALDO}}`** (à vista = dias antes do desembarque; a prazo =
      `{{N_PARCELAS}}/{{PERIODICIDADE}}/{{VALOR_PARCELA_USD}}/{{VALOR_PARCELA_EXTENSO}}`,
      1ª parcela `{{DIAS_1A_PARCELA}}` dias após o faturamento). **Sem sinal**
      (`pct_sinal=0`) → item único **(i) Pagamento integral** (à vista = "valor total
      da mercadoria… dias antes do desembarque"; a prazo = "`{{N_PARCELAS}}` parcelas…
      iguais de `{{PCT_PARCELA}}` = 100/N do total, valor estimado USD
      `{{VALOR_PARCELA_USD}}` = total/N cada, vencendo a primeira `{{DIAS_1A_PARCELA}}`
      dias a partir do faturamento"). Não sai "Sinal de 0%" nem "Saldo de 100%".
    - **Condições Gerais — bullet perda:** com sinal à vista = "Caso o Saldo de
      `{{PCT_SALDO}}` não seja pago… nesta proposta…"; com sinal a prazo = "Caso
      qualquer parcela do saldo não seja paga na data de seu vencimento…"; **sem
      sinal = bullet removido**. (Corrigido "no presente e-mail"→"nesta proposta",
      "à título"→"a título".)
    - **Condições Gerais — bullet fechamento do câmbio:** 4 variantes por
      (com_sinal × modalidade) — com sinal cita "data do sinal" (+ "cada parcela do
      saldo" no a prazo); sem sinal cita só "data do pagamento" / "cada parcela".
      (Corrigido "será considerada"→"será considerado".)
    - Bullets de frete e entrega não têm variante. `DIAS_1A_PARCELA` = número de
      dias informado (`dias_1a_parcela`, default 30); `PCT_PARCELA` = `pct_parcela_txt(N)`.
- **Fluxo de Caixa** (`renderFluxoCaixa`) — consolidado de todos os processos: resumo por
  mês + linha do tempo (parcelas previstas/realizadas), filtro por processo, export `.xlsx`
  (`fcExportarExcel`). Só leitura.
- **Câmbio** (`renderCambio`, rota `#/cambio`) — tela com **2 abas** (`cambioMostrarAba`;
  conteúdo em `#cb-aba`): **Em Aberto** (padrão) e **Rastreabilidade**.
  - **Rastreabilidade** (`cambioRenderRastreabilidade`) **[Fatia 2C]** — fechamentos
    gravados (lê `pilar_cambios`); tabela filtrável (processo/fornecedor/período), rodapé
    TOTAL, botão 🖨 por linha (regenera o PDF via `cambioReimprimir`→`mcDocHTML`) e export
    `.xlsx` (`cambioExportarExcel`, espelha `fcExportarExcel`). Só leitura.
  - **Em Aberto** (`cambioRenderAberto`, estado `_ca*`) — contas a pagar ao fornecedor:
    `_caColetar()` varre `pilar_processos` e pega toda parcela de `pagamentos_fornecedor`
    com `status !== 'pago'` (inclui `atrasado`); fornecedor = `dados_gerais.fornecedor`.
    USD = `valor_usd` gravado (o que a seção 5 mostra); só se zerado e não manual, deriva
    `_fobTotalProc(proc) × percentual` (`_caUsdParcela`; `fcFobTotal` delega a
    `_fobTotalProc`). Filtros combináveis fornecedor/processo/vencimento (`data_prevista`);
    agrupado por fornecedor com subtotal USD/R$, TOTAL GERAL e total SELECIONADO.
    Clique na linha → `procEditar`. **Simulação**: campo "Taxa de simulação" (pré-preenchido
    pela PTAX via `fetchPTAX`; offline → segue manual) recalcula R$ por linha/subtotal/total
    — nunca grava. Export `.xlsx` com a simulação (`cambioAbertoExportarExcel`).
  - **Fechar câmbio em lote** (`cambioAbertoAbrirFechamento` → modal com taxa REAL + data e
    resumo por fornecedor/total → `cambioAbertoExecutarFechamento`). **Um memorando por
    parcela** (mantém o contrato: `parcela_id` único; Rastreabilidade lê `itens_cambio[0]`).
    Parcela a parcela, tolerante a falha parcial:
    1. `GET /api/processos/:id` (estado fresco; parcela casada por `id`, ou índice+descrição
       se sem id — ganha `id` no fechamento);
    2. já `pago` no servidor → pula (e atualiza o cache local);
    3. aplica o contrato do `mcAplicarNaParcela` (`cambio`, `valor_usd`, `valor_reais=usd×taxa`,
       `usd_manual=true`, `data_realizada`, `status='pago'`; `data_prevista` intacta);
    4. `POST /api/processos` com **`[{ id, pagamentos_fornecedor, atualizado_em }]`** (merge
       de chaves de topo → demais seções preservadas); cache via `_lsSetOrig` (`_caCacheFatia`,
       não dispara `/api/dados`). Falhou → pula, **sem** memorando;
    5. só após a baixa: `mcBuildMemorando`→`mcBuildRegistro`→`_apiSalvarCambio` (ids únicos no
       lote). Se o memorando falhar, avisa "parcela baixada, memorando NÃO gravado" e remove
       o registro do cache.
    No fim, modal de resultado "X fechadas, Y puladas/erro" com motivo e 🖨 PDF por
    memorando (`cambioReimprimir`). Sem storage/rota nova.
- **Fornecedores** (`renderFornecedores`) **[Fatia 1]** — CRUD do cadastro (lista + busca,
  modal add/editar espelhando `npm*`, remover). Persiste em `/api/fornecedores`.
- **Catálogo** (`renderCatalogo`), **Banco DI** (`renderBancoTabela`), **Configurações** (`renderConfig`).

### Numeração de processo (`PIL-NNN-AAAA`)
- **`gerarNumero()`** — próximo número do ANO corrente = **MAX(sequencial) + 1** entre
  os processos cujo `numero` casa `/^PIL-(\d+)-(\d{4})$/` (formatos fora do padrão e de
  outros anos são ignorados). Sem processos no ano → `001`. **Não usa `length + 1`**:
  com processos excluídos (lista com buracos) o `length+1` repetia número, e como a
  edição navega por `numero` (`#/processo/<numero>` → `_procPorNumero` pega o 1º match),
  abrir um número duplicado carregava os dados do outro processo.
- **Guarda de unicidade no `npSalvar`** — antes de gravar, se o `numero` digitado já
  existir em OUTRO processo (id diferente de `_npEditId`), bloqueia com toast
  ("Número X já usado pelo processo …") e não salva. Cobre criação e edição; editar
  mantendo o próprio número é permitido (o próprio id é ignorado na checagem).
- **Diagnóstico no proxy** — `logNumerosDuplicados()` (`painel-proxy.js`) roda no salvar
  de `pilar_processos` (merge e substituir); NÃO bloqueia, só faz `console.warn` dos
  números repetidos no `dados.json` (para correção manual de duplicatas legadas em prod).

### Como um processo é montado/salvo
- **`npSalvar()`** — monta `dadosForm` (dados_gerais, cambios, frete, custos, itens,
  operacional, `pagamentos_fornecedor: _fcPagamentos`, recebimentos, numerário),
  aplica a **guarda de unicidade de `numero`** (acima), calcula `resultado` via
  `npCalcResultado`, faz upsert por `id` em `pilar_processos`
  (`localStorage.setItem` + `_apiSalvarProcessos`) e **permanece no processo**
  (salvar sem fechar): na edição re-renderiza o detalhe com os dados salvos; na
  criação abre o detalhe do recém-criado já em modo edição. O re-render usa
  `renderNovoProcesso(procSalvo)` (proc lido de `todos`), que reancora `_npEditId`
  (`proc.id`) e recarrega o estado de caixa `_fc*` do salvo via `fcCarregarEstado`
  (deep-clone) — sem duplicar parcelas nem perder edições não relacionadas. O hash
  `#/processo/<numero>` é atualizado por `history.replaceState` (não dispara
  hashchange → sem reload/duplo-render); cobre o rename do `numero` sem deixar
  processo órfão. Toast **"✓ Salvo"**.
- **Cópia de item (`_npItensParaCopia`, botão "Copiar pedido")** — clona por whitelist
  `COPIAR`: `codigo, descricao, ncm, aliquotas, familia, largura_cm, gsm, cor,
  margem_pct, unidade, cliente` (aliquotas é clonado por valor). `quantidade`/
  `fob_unit_usd` nascem **zerados** (via `newItemRow`), por design.
- **Default de margem** — `newItemRow()` cria item novo (à mão) com `margem_pct: 0.06`
  (**6% = padrão PILAR**). Os fallbacks `?? 0.20` (`calc-processo.js`, display em
  `s4`) foram **mantidos** de propósito: mudá-los alteraria resultados históricos de
  itens salvos sem `margem_pct`; alinhar a 0.06 só depois de confirmar (via
  diagnóstico) que nenhum item em produção está sem o campo.
- **`_procSetStatus(id, status)`** — padrão canônico de "salvar uma fatia do processo"
  SEM navegar: lê `todos`, acha por id, muta só o necessário, `atualizado_em`,
  `localStorage.setItem` + `_apiSalvarProcessos`, re-renderiza. É o mecanismo reusado
  pela 2B para aplicar o fechamento na parcela.
- **`_apiSalvarProcessos(arr)`** — `POST /api/processos` (array inteiro; servidor faz merge por id).
- **Estado de caixa** — `_fcPagamentos`/`_fcRecebimentos`/`_fcNumerario` são o estado em
  memória da seção 5/6/7; só persistem via `npSalvar` (ou fatia via `_procSetStatus`).

### Fluxo de caixa (motor)
`fcConsolidadoEventos()` varre todos os processos ativos e emite eventos (parcela = 1
evento; numerário = 1 consolidado/processo), usando `data_realizada` se houver, senão
`data_prevista`. Alimenta a linha do tempo e o `fcExportarExcel`.
- **Recebimentos com baixas parciais:** se `r.baixas` tem itens, cada baixa vira uma
  **entrada REALIZADA na sua própria data** (`{data, valor_reais}`) e o **saldo em aberto**
  (`valor_reais − Σbaixas`) vira uma entrada **prevista** na `data_prevista`. Sem baixas,
  mantém 1 evento pelo valor total (comportamento anterior). Isso corrige o descasamento
  do resumo por mês quando o cliente paga em várias vezes.

#### Baixas (pagamentos parciais) — seção 6, Fluxo de Caixa
Modelo Omie (título + baixas). Cada recebimento ganha botão **▾ Baixas (n)** que expande
uma sub-linha (`fcRenderBaixasRow`) com lista de baixas (data + valor R$, inputs em
`onchange` p/ não roubar foco) e rodapé "Recebido R$X de R$Y — falta/quitado".
`fcAddBaixa`/`fcChangeBaixa`/`fcRemoveBaixa` mutam `r.baixas` e chamam `fcSyncStatusBaixas`
(status derivado: `parcial`/`recebido`; o `<select>` de status fica `disabled` quando há
baixas). `fcRecebidoBaixas(r)` = Σ valor_reais das baixas. O flag UI `r._open` é removido
no save (`recebimentos_cliente: _fcRecebimentos.map(({_open,...r})=>r)`). Só recebimentos
por ora (pagamentos ao fornecedor seguem só por status).

#### Conciliação Omie (Fase A — puxar pagamentos realizados)
Casa por **projeto**: no Omie o projeto é o número do processo (`PIL-xxx`), então o
casamento é exato, não por nome/valor. Backend (`painel-proxy.js`):
- `omieChamar(path, call, param)` — POST genérico à API Omie (credenciais do `pilar-config.json`,
  trata `faultstring`, timeout 25s). `_omiePaginar` pagina em **paralelo** (pág.1 → total → demais
  em lotes de 8; keys variam por método).
- **Cálculo em 2º plano** (`_concState` + `_concRefresh`, TTL 3min): varrer o extrato (~10 mil
  movimentos) é lento, então NUNCA roda dentro do request (evitava 504 do nginx). O endpoint serve
  o último resultado pronto e dispara o refresh; se ainda não há dado, responde `{status:'calculando'}`
  e o painel faz **polling** (`_concCarregar`, a cada 4s, até ~20x). `?nocache=1` força recálculo.
- Caches em memória (`_omieCache`, TTL): `omieProjetosMap` (10min, `{byCod, byNome}` de
  `ListarProjetos`), `omieClientesMap` (10min, código→nome), `omieContasReceber` (3min,
  `ListarContasReceber`), `omieMovimentos` (3min, `ListarMovimentos` = extrato).
- `montarConciliacaoOmie()`: processos ativos → projetos PIL → `codigo_projeto` ativos →
  títulos de contas a receber desses projetos (`titMap` por `codigo_lancamento_omie`) →
  movimentos de **receita realizada** (`detalhes.cNatureza==='R'`, `nCodTitulo∈títulos`,
  `resumo.nValPago>0`) com data (`dDtPagamento`), valor pago e saldo. Cada baixa carrega
  `omie_ref = nCodTitulo|data|valor` (dedupe). **O detalhe do título (`ConsultarContaReceber`)
  NÃO traz baixas** — por isso a fonte é o extrato (`ListarMovimentos`).
- Painel (`renderConciliacaoOmie`, rota `#/conciliacao-omie`, menu Financeiro): puxa
  `/api/omie/conciliacao`, lista por processo as baixas do Omie; cada uma sugere o recebimento
  com saldo mais próximo e importa via `concImportar` (append em `recebimentos_cliente[idx].baixas[]`
  com `omie_ref`, recalcula status, salva em `/api/processos`). `_concJaImportada` evita duplicar.
  Botão "↻ Recarregar do Omie" usa `?nocache=1`.
- **Fase 2 (futuro):** painel criar/empurrar a conta a receber no Omie carimbando o `PIL-xxx`
  no `codigo_lancamento_integracao` (hoje vazio) — hoje o casamento já é exato via projeto.

### Trava de câmbio fechado (seção 5 — pagamentos ao fornecedor)
Regra: **câmbio fechado → o dólar da parcela não muda.** Condição da trava
(`_fcCambioFechado(p)`): **`status === 'pago' && cambio > 0`** — todo fechamento real
(memorando 🏦 / Câmbio › Em Aberto / taxa digitada) grava `cambio > 0`; o "✓ Pago" rápido
sem taxa (`cambio = 0`) **não** trava (segue editável até fechar um câmbio de verdade).
- **Avaliada no render** (`fcRenderPagamentos` → `_fcPagTravadas`, WeakSet; consulta via
  `_fcPagTravada(p)`): assim digitar a taxa numa parcela "✓ Pago" não trava no 1º dígito;
  ela trava no próximo render (salvar/reabrir o processo ou troca de status).
- **UI:** %, USD e taxa ficam `readonly` (fundo cinza, 🔒, tooltip "Câmbio fechado — valor
  em dólar travado"). Descrição, data, status e ✕ seguem como antes. Parcelas não
  travadas: HTML idêntico ao anterior.
- **Guarda:** `fcChangePagamento` faz early-return (toast "Parcela com câmbio fechado —
  valor travado") para `percentual`/`valor_usd`/`cambio` em parcela travada. Troca de
  status que entra/sai de `pago` redesenha a tabela (trava aparece/some na hora).
- **🏦 não re-fecha:** `mcAbrirParcela` recusa parcela travada (aponta p/ Rastreabilidade);
  `mcPrint` e `mcAplicarNaParcela` também recusam (sem memorando duplicado no
  `cambios.json`, sem sobrescrever taxa/USD).
- **Sem recálculo em massa:** nada reescreve `valor_usd` de parcela por mudança de
  FOB/itens (`fcFobTotal` só é lido ao editar o %; `_derivarCaixa` só mexe em datas e pula
  finalizadas). Câmbio › Em Aberto já ignora/pula `pago`.
- **Destravar** = select de status `pago → previsto` (único caminho; não há estorno
  formal). O memorando gravado permanece no `cambios.json` (append-only).

### Régua de datas derivadas (`_derivarOperacional` / `_derivarCaixa` / numerário)
Derivação estimada de `data_prevista`, usada por `npDerivarDatas` (tela, sobre inputs +
`_fc*`) e por `derivarDatasProcesso` (objeto processo). Modo `'vazios'` só completa
vazias; `'tudo'` re-deriva as derivadas. Âncoras nunca mudam (`data_pedido`,
`prev_embarque` preenchido) e `data_realizada` nunca é tocada.
- **Operacional** (`_derivarOperacional`, muta `dados_gerais`): `prev_embarque` = âncora
  ou `d0+50`; `prev_chegada_porto` = embarque+40; `prev_chegada_cliente` = porto+15.
- **Pagamentos** (`_derivarCaixa`): última parcela `d0+60`, anteriores `d0+2`.
- **Recebimentos** (`_derivarCaixa`): **a prazo APÓS ATRACAÇÃO (dez/2026)** — se o processo tem
  `dados_gerais.receb_dias_apos_atracacao` (N > 0) e `prev_chegada_porto`, cada parcela cai em
  `porto + N × ordem` (1ª `+N`, 2ª `+2N`, …). Campo `#np-receb-dias` em Dados Gerais; `onchange`
  `npReceberDiasChange` re-deriva só os recebimentos previstos na hora. **Sem o campo (0/vazio)** cai
  na regra antiga: o **"saldo" POR CLIENTE** — a **última parcela de CADA grupo de cliente** =
  `prev_chegada_porto − 20`; sem porto → fallback `d0+70`; demais parcelas do grupo (sinal/
  intermediárias) = `d0+10`. Agrupamento por `(r.cliente||'').trim()` (parcelas
  "todos"/cliente vazio = grupo próprio), o **mesmo** critério de `fcAtualizarFootRec`/
  `fcRedistribuirRecebimentos`. Assim os saldos de **todos** os clientes acompanham o
  embarque, não só a última linha global do array (corrige o bug em que só um cliente
  ancorava no porto e os demais ficavam presos em `d0+10`). Cliente único/sem cliente
  = um único grupo → idêntico ao comportamento anterior. `_derivarCaixa` recebe `porto`
  além de `d0`. O toast de "Recalcular tudo" (`npDerivarDatas`) mostra a(s) data(s) de
  saldo por cliente (ex.: "Saldo(s): BARRIGA 10/10, JUMA 09/10.") — pista útil quando o
  recálculo é idempotente.
- **Numerário**: **`data_prevista = prev_chegada_porto − 5`** (5 dias antes de atracar);
  sem porto → fallback `d0+86`. Aplicado nos dois pontos (`_fcNumPag` em `npDerivarDatas`
  e `numerario_despachante` em `derivarDatasProcesso`).
- **Guarda de status:** mesmo em `'tudo'`, parcela/numerário liquidado NÃO tem
  `data_prevista` re-derivada — só `'previsto'`/`'atrasado'`. Predicado `_fcFinalizado`
  (`'pago'` p/ pagamentos e numerário, `'recebido'` p/ recebimentos).

### Módulo de câmbio (memorando) — 2A/2B/2C
- **2A (gerar PDF, leitura):** `mcAbrirParcela(i)` garante `id` estável na parcela e abre
  `mcAbrir` com **só aquela parcela**. `mcBuildMemorando(proc)` monta `_mcMemorando`
  (objeto único), casando o exportador com o cadastro por **nome case-insensitive**
  (`mcMatchFornecedor`); fallback com dropdown/campos editáveis se não casar. `mcDocHTML()`
  renderiza o documento "DRAFT P/ FECHAMENTO DE CÂMBIO" (importador PILAR fixo em `MC_PILAR`,
  sem campo de débito).
- **2B (gravar + aplicar):** `mcPrint()` é um ato só — exige processo salvo (senão avisa e
  aborta sem PDF); **«2B-SALVAR»** `_apiSalvarCambio` (append no `cambios.json` + cache);
  **«2B-APLICAR»** `mcAplicarNaParcela` casa por `_parcela_id` e grava na parcela
  `cambio/valor_usd/valor_reais/data_realizada + status:'pago'` via `_procSetStatus`
  (**`data_prevista` fica intacta**; só toca `pagamentos_fornecedor`); depois imprime.
- **2C (rastreabilidade):** `renderCambio` (acima). Reversão pelo motor normal (pago→previsto
  editável, sem trava).

### Calculadora (`index.html`)
Página standalone de precificação por item. O motor fiscal é **inline** no próprio
`index.html` (`calcItem`, `calcAll`), não o `Calc` de `calc.js` (esse é do painel). Lê
`?seed=` para pré-preencher a partir de uma demanda e grava simulações (via
`/api/simulacoes`).

**Filtro das Simulações Salvas (`#sim-filtro`, `_simFiltrar`):** barra de busca no topo
do `#sim-panel`, ACIMA do `#sim-list` (fora dele de propósito: `renderSimList` só reescreve
o `#sim-list`, então o foco no campo sobrevive ao `oninput`). **Só front-end** — não
persiste, não toca em `_simGet`/`_simSalvarServidor` nem no motor.
- `#sim-busca` (texto, `oninput`) casa, sem acento e sem caixa (`_semAcento`, NFD +
  `[\u0300-\u036f]`), em **`s.nome`** OU em **qualquer `s.items[].prod`** OU na **data
  formatada** pt-BR (então `15/06` também casa). Campo a campo, não no texto concatenado.
- `#sim-data` (`type=date`, `onchange`) casa o **dia local** de `s.ts` (`_simDiaISO`,
  mesmo fuso do input — sem `toISOString`, que jogaria para UTC).
- Os dois combinam com **E**; sem nenhum → lista completa, ordem original preservada.
- `#sim-contador` mostra "N de M simulações"; filtro sem resultado → "Nenhuma simulação
  encontrada para o filtro" (distinto de "Nenhuma simulação salva.", quando não há nada).
  Sem simulações, a barra inteira some.
- `limparFiltroSim()` (botão ✕) zera os dois campos e re-renderiza. `deleteSim`/`loadSim`
  chamam `renderSimList`, que reaplica o filtro — o estado da busca sobrevive ao
  fechar/reabrir o painel (fica no DOM, à vista, acima da lista).

**Regime tributário (parâmetro do motor — Fase 1):** `calcItem(id, …, regime)` aceita
`regime` (`'real'` | `'presumido'`), lido do toggle `#regime` no cabeçalho via
`getRegime()`. Default de nova simulação = `'presumido'` (regime real da empresa);
simulação legada sem o campo → `'real'` no `applySimState` (preserva o resultado
original — diff zero). Persistido em `getSimState().regime`. Diferenças vs. Lucro Real:
- **Presumido NÃO credita importação:** `credTotal = 0` (PIS/COFINS/IPI de importação
  ficam no custo). No Real, `credTotal = IPI+PIS+COFINS` de importação (comportamento
  histórico, inalterado). ICMS-imp é informativo nos dois (não entra no custo).
- **IRPJ/CSLL sobre base presumida:** base = **8% da receita bruta** (`pv×qtd×0,08`);
  IRPJ 15%, **CSLL 9% sobre a mesma base de 8%** (fiel à planilha do contador
  `referencia-presumido.xlsx`, não 12%). No Real, a base é o lucro efetivo (`o26×qtd`),
  inalterada.
- **Adicional de IR (10% acima de R$60k) — agregado no Presumido:** o `calcItem` devolve
  `irAdic = 0` no Presumido (tanto no loop iterativo do PV quanto no cálculo final), e o
  `calcAll` apura o adicional **UMA vez** sobre a base presumida do processo inteiro:
  `adic = 10% × max(0, Σ(pv×qtd)×8% − 60.000)`, deduzido do lucro agregado (`sLucro`) antes
  do DIFAL e somado ao Custo Total Operação (`s_custo_op`); vai para a linha **IR** do
  Resumo Fiscal (`t.irAdic`). Somar o teto de R$60k item a item subestimava o adicional —
  com 2 itens de R$500k cada, cada um ficava abaixo do teto e o adicional saía **zero**.
  Espelha exatamente o `npCalcResultado` (§5). **No Real nada muda:** adicional por item,
  dentro do loop, como sempre. Efeito colateral esperado no Presumido: o `irAdic`/lucro
  **por item** na tela não incluem o adicional (ele só existe no agregado) — mesmo
  comportamento do painel.
- **PIS/COFINS de venda (corrigido dez/2026): segue o REGIME.** **Lucro Real → 1,65% + 7,6%
  = 9,25%** (não-cumulativo); **Lucro Presumido → 0,65% + 3,0% = 3,65%** (cumulativo).
  Implementado como `pisVendaEf`/`cofVendaEf` em `calc.js` e no `index.html` (espelho), a
  partir de `regime`. Antes era fixo em 0,65/3,0 nos DOIS regimes — o que, no Real,
  **subtributava a venda** (creditava a importação como não-cumulativo mas tributava a saída
  como cumulativo) e **inflava artificialmente a diferença para o CBS da reforma**. Os campos
  `aliq.pis_venda`/`cofins_venda` ainda recebem o valor por regime (compat. de leitura), mas
  o cálculo da venda usa `pisVendaEf`/`cofVendaEf`. Em `reforma=true` não se aplica (CBS
  substitui PIS/COFINS na venda).

Validação cent-a-cent contra `referencia-presumido.xlsx` (aba `CALCULO GERAL`): base
presumida 44.482,15, IRPJ 6.672,32, CSLL 4.003,39, adicional 0 — batem. Real com
diff zero (só ramos guardados por `regime==='presumido'`). **Fase 2 levou o regime ao
motor do processo (`calc.js`/`calc-processo.js`) — ver §5.**

**Rateio automático de container (`ratearContainers()`, dez/2026):** na linha de ações, um `<select>`
`#rateio_base` (Peso / FOB / Quantidade) + botão "⚡ Ratear". Preenche a fração `#cont_<id>` de cada
item válido (qtd>0 e fob>0 — conjunto de `_validarFracoesContainer`) pela base escolhida:
`peso` → `N × peso_i/Σpeso` (ideal p/ **frete aéreo**; exige `#peso_<id>` em TODOS os válidos, senão
`alert` e não calcula — fallback FOB/Qtd); `fob` → `N × (qtd_i×fob_i)/ΣFOB` (valor, base histórica);
`qtd` → `N × qtd_i/Σqtd`. Arredonda a 4 casas e joga o resto no **último** item → soma fecha
**exatamente** com N (= `#n_containers`) e a trava libera; depois `calcAll()`. Campo **Peso (kg)**
opcional por item (`#peso_<id>`, no acordeão ao lado da Fração; só alimenta o rateio por peso, não
entra no motor) — persistido em `getSimState().items[].peso`. Validado em jsdom (3 itens, N=1): as
três bases somam 1,0000 e dão distribuições bem diferentes (peso 0,20/0,13/0,66; fob 0,20/0,57/0,23;
qtd 0,67/0,06/0,28); peso sem preencher → alerta. Guardas: sem itens válidos / N≤0 / base zerada →
`alert`. Motivação: em embarque aéreo o frete é por peso/cubagem — ratear por FOB faz o frete/kg
variar demais entre itens (ex.: R$1–93/kg num mesmo embarque), distorcendo o custo por item.
**Colar pesos em lote (`togglePesoPaste`/`aplicarPesosColados`, botão "📋 Colar pesos"):** abre painel
`#peso-paste` com textarea; cola-se a coluna de kg da planilha (1 valor por linha, na ordem dos itens)
e preenche os `#peso_<id>` em sequência. Parser `_parseNumBR` aceita `27`, `4.16` e `4,16` (pt-BR e
en; `1.234,5` → milhar/decimal). Avisa quando a qtd de valores ≠ qtd de itens (confira a ordem).
Evita digitar peso item a item no aéreo com muitos itens. Validado jsdom (mix `,`/`.`, rateio por
peso libera a trava; descasamento alerta).

**Modelo tributário (Atual 2026 | Reforma 2027 — CBS/IBS) — Calculadora (`index.html`, dez/2026):**
select `#reforma` (`'atual'` padrão | `'reforma'`) no card "Informações do Processo", após o Regime,
lido por `getReforma()` (`=== 'reforma'`). Campo `#cbs_pct` (default **10,5%**, editável, oculto em
`#cbs_wrap` quando atual; `getCbs()` → fração) alimenta a CBS. `onReformaChange()` mostra/oculta o
campo e recalcula. **`'atual'` = motor idêntico ao anterior (diff zero, validado em jsdom contra
HEAD: FOB/CIF/impostos/custo/venda/lucro/margem e o texto do Resumo Fiscal batem).** Em `'reforma'`,
dentro do `calcItem`:
- **Importação:** `pisImp = cofImp = 0`; `ipiEf = 0` (IPI zera em 2027, salvo ZFM fora de escopo);
  `cbsImp = (cifRS + ii) × cbs` (**base CIF+II, por fora**); `ibsImp = (cifRS+ii) × 0,1%` —
  **informativo**, não entra no custo (como o ICMS-imp). `totalValAdu = cifRS + ii + ipi + pisImp +
  cofImp + cbsImp`. ICMS-Importação segue informativo (transição, mantido).
- **Crédito:** CBS é não-cumulativa → **credita SEMPRE** (`credTotal = cbsImp` no Real **e** no
  Presumido). Fora da reforma, mantém a regra atual (só o Real credita PIS/COFINS/IPI). Efeito: no
  Presumido 2027 o custo final cai vs. hoje (passa a creditar).
- **Venda:** `pisV = cofV = 0`; `cbsV = bcV × cbs` (substitui PIS/COFINS de saída, mesma alíquota);
  `ipiV = 0`; **ICMS de venda mantido** (`icmsEf`, reg. especial — IBS de saída só pega tração de
  2029 em diante). PV sobe para manter a margem alvo na medida em que a alíquota de CBS supera
  a de PIS/COFINS de saída do regime (Real 9,25% · Presumido 3,65%).
- **Créditos de CBS dos SERVIÇOS e da COMISSÃO (regra Sigrid / LC 214/2025, dez/2026):** além do
  crédito da CBS-importação (acima), credita a CBS embutida nos **serviços nacionais** e na
  **comissão**. Premissa: valor da despesa **inclui** a CBS → `crédito = base × cbs/(1+cbs)`.
  Serviços creditáveis: **dif. frete intl, despachante, agente, armazenagem, capatazia, operador
  logístico, frete rodoviário** (variáveis `difFrete/despRat/agenteC/armazC/capatC/oplogC/frodC`).
  **NÃO entram:** AFRMM e Siscomex (compõem a base da CBS-importação) nem o frete internacional do
  CIF (já creditado via CBS-importação — evita duplicar, art. 64 §4º). `credCBSserv` e `credCBScom`
  são calculados por item em `calcItem` (calc.js e espelho index.html), **somados ao
  `lucroLiqTotal`** (ADIÇÃO ao resultado — NÃO re-precificam o PV), agregados em `npCalcResultado`
  (`cred_cbs_serv`, `cred_cbs_comissao`) e exibidos como `+` na seção **Resultado** do Resumo Fiscal
  (só visão interna; **ocultos na cotação do cliente**). Validado contra o exemplo da Sigrid:
  serviços R$ 4.020,72 (base 42.313,28 × 10,5%/1,105). **IR/CSLL** (item 8 da regra): se outras
  despesas zerarem o lucro tributável no Real, a parcela não é devida — isso é decisão de
  apuração da empresa, **não** automatizada por processo (o motor mantém IR/CSLL na base do regime).
- **Resumo Fiscal / anexo da cotação (`resumoFiscalCorpo`, `cotacaoCustosHtml`):** quando
  `t.reforma`, a seção Importação troca IPI/PIS/COFINS por **CBS Importação** + **IBS (0,1%
  informativo)**; o bloco de créditos vira **Crédito CBS**; a Venda troca PIS/COFINS por **CBS
  Venda**; o "Resumo por NCM" usa colunas CIF/II/CBS/IBS(inf)/ICMS-imp(inf), Total = II+CBS. Badge
  do card ganha "· Reforma 2027". `importacaoCreditos(t)` devolve `credCBS` quando `t.reforma`.
- **Persistência:** `getSimState()` grava `reforma` (`'atual'|'reforma'`) e `cbs_pct`; `applySimState`
  restaura e ajusta a visibilidade de `#cbs_wrap` (sim legada sem o campo → `'atual'`, diff zero).

**Cobertura cambial — Calculadora (`index.html`, dez/2026):** select `#cobre_cambio`
(`'cobre'` padrão | `'nao'`), lido por `getCobreCambio()` (`!== 'nao'`). **`'nao'` = remessa gratuita
(FOC):** o valor FOB da mercadoria NÃO é desembolso → sai do custo (`custoImpTotal = custoProcesso −
credTotal − fobRS`, `fobRS = fobItem × dólar`), mas **continua na base** de II/IPI/PIS/COFINS/ICMS/CBS
(calculados sobre o CIF cheio, inalterados). PV/margem passam a ser sobre o custo menor. No Resumo
Fiscal (`resumoFiscalCorpo`), quando FOC, o "Custo Bruto Total" é exibido **cheio** (com o FOB) e uma
linha **"Mercadoria sem desembolso (remessa gratuita)"** deduz `fobRS` → reconcilia com o Custo Final;
o título ganha "· Remessa gratuita (FOC)". `calcItem` devolve `fobRS`; `calcAll` acumula `t.fobRS` e
`t.cobreCambio`. Persistido em `getSimState().cobre_cambio` (sim legada → `'cobre'`, diff zero).
Validado jsdom: cobre = diff zero vs HEAD; não cobre mantém os impostos e reduz o custo exatamente
pelo FOB em R$.

**Cobertura cambial — Processos (painel, dez/2026):** mesma regra, agora no processo.
`dados_gerais.cobre_cambio` (bool; legado/ausente → `true`), select **`#np-cobre-cambio`** em Dados
Gerais, persistido por `npBuildProcessoAtual` e `npSalvar`. `calc.js/calcItem` recebe `ctx.cobreCambio`
(default `true`) e faz `custoImpTotal = custoProcesso − credTotal − (cobreCambio?0:fobRS)` — FOB sai do
custo mas continua na base dos impostos (II/CBS-imp inalterados). `npCalcResultado` lê
`proc.dados_gerais.cobre_cambio !== false` e passa no ctx. **Pagamento ao fornecedor:** `_fobTotalProc`
retorna **0** quando FOC — então o FOB não entra como parcela a pagar (câmbio em aberto / pagamentos),
só o que de fato será desembolsado. Validado: FOC reduz o custo exatamente pelo FOB e mantém os
impostos iguais.

**Frete internacional PREPAID (dez/2026) — espelho do FOC, só que no frete.** Quando o frete é
**pago na origem pelo exportador** (AWB "FREIGHT PREPAID"), ele **sai do custo da PILAR mas CONTINUA na
base dos impostos** (CIF/valor aduaneiro — II/ICMS/CBS-imp são pagos no desembaraço sobre o frete).
Motor: `calc.js/calcItem` recebe `ctx.fretePrepaid` (default `false`) e faz
`custoImpTotal = custoProcesso − credTotal − (cobreCambio?0:fobRS) − (fretePrepaid?freteItemRS:0)`.
`calc-processo.js` lê `proc.dados_gerais.frete_prepaid === true` e passa no ctx. **Painel:** select
`#np-frete-prepaid` (Pago pela PILAR | Prepaid) em Dados Gerais, persistido por `npBuildProcessoAtual` e
`npSalvar` (`frete_prepaid`). **Calculadora (`index.html`):** select `#frete_prepaid`, `getFretePrepaid()`,
dedução no `custoImpTotal`, acumula `t.freteRS`/`t.fretePrepaid`, e o Resumo Fiscal mostra a linha
**"Frete sem desembolso (prepaid na origem)"** (`− freteDed`); persistido em `getSimState().frete_prepaid`
(legada → `'nao'`, diff zero). Validado: prepaid reduz o custo exatamente pelo frete R$ e mantém CIF/II/CBS
iguais. FOC e prepaid são **independentes** e combináveis (cliente que é exportador: FOB + frete ambos na
origem → só impostos + serviços entram no custo).
- **Numerário / Resumo Despachante (dez/2026):** `fcCalcNumerarioItens` (itens que viram o pagamento ao
  despachante no fluxo de caixa) e `rdNumerarioHTML` (Simulação de Numerário na tela) agora são
  **reforma-aware** — sob a reforma somam **CBS Importação** (IBS fica informativo, fora do total) em vez
  de IPI/PIS/COFINS. **BUG corrigido:** antes a CBS-importação ficava de fora do numerário. E quando
  `frete_prepaid`, o **Frete Internacional não entra no numerário** (o despachante não paga o frete).
- **Resumo Fiscal (seção 5) e Resumo Despachante:** exibem **FOB Mercadoria** e **Frete Internacional**
  (USD e R$) antes do CIF Total (CIF = FOB + Frete), para clareza do que compõe a base.
- **Caixa líquido (dez/2026):** `rdNumerarioHTML` acrescenta, após o Total Numerário, **"(−) CBS a
  recuperar como crédito"** e **"Caixa líquido após crédito"** (`totalNumerario − fi.cbs`, só na reforma)
  — o numerário é caixa bruto no desembaraço; a CBS volta como crédito.

**Export de novos produtos p/ Omie — GERAL (dez/2026):** `_omieBuildExportXLSX(novos, nomeArquivo)` é o
builder único (formato de importação Omie, 34 colunas; lê `peso_liq_unit`/`peso_liq`, `largura_cm`/`largura`
etc. p/ servir item do editor E item salvo). `npExportarOmie` exporta os novos do processo aberto;
`exportarNovosOmieGeral` varre **todos os pedidos** (`pilar_processos`), junta os produtos cujo código NÃO
está no `pilar_catalogo_omie`, sem repetir código, numa só planilha. Botão **"⬇ Exportar novos p/ Omie
(todos os pedidos)"** no topo da tela Catálogo Omie (`renderCatalogo`).

**Layout Dados Gerais:** os campos fiscais/logísticos (Regime, Modelo tributário, CBS, Cobertura cambial,
Frete internacional, Recebimento dias após atracação) ficam numa grade `.g3` (3 colunas, lado a lado) em
vez de empilhados.

**Modelo tributário no Painel (etapa 2, dez/2026) — `calc.js` + `calc-processo.js` + `painel.html`:**
espelha a Calculadora. No editor de processo há o select `#np-reforma` (Atual 2026 | Reforma 2027)
e, quando reforma, o campo `#np-cbs` (alíquota CBS %, default 12; `npReformaToggle` mostra/oculta).
Persistem em `dados_gerais.reforma` (`'atual'|'reforma'`) e `dados_gerais.cbs_pct` (fração) —
`npBuildProcessoAtual` grava os dois. **Motor:** `Calc.calcItem` (calc.js) recebe `reforma`/`cbs` no
ctx e aplica a mesma régua da calculadora (PIS/COFINS-imp → CBS base CIF+II; IPI → 0; IBS 0,1%
informativo; crédito CBS SEMPRE — Real e Presumido; venda PIS/COFINS → CBS). `npCalcResultado`
(calc-processo.js) lê `reforma` de `dados_gerais.reforma` e `cbs` de `dados_gerais.cbs_pct` ??
`custos_defaults.cbs_pct` ?? 0,105, repassa no ctx, agrega `imp_imp.cbs/ibs` e `imp_venda.cbs`, e
expõe `res.reforma`/`res.cbs`. `impostosPosVenda`: no reforma a linha líquida é **CBS = CBS venda −
crédito CBS importação** (PIS/COFINS/IPI somem). `npRenderResumoFiscal` troca IPI/PIS/COFINS por
CBS + IBS(informativo) e "Crédito CBS", e marca "· Reforma 2027". Validado (node): reforma **off** =
diff zero vs. versão anterior; **on** credita CBS nos dois regimes (custo final = Real no Presumido)
e mantém a margem. `calcProcesso` do calc.js é legado/não usado (não foi alterado). Base CBS = CIF+II
por fora e crédito no Presumido ainda a confirmar com o contador (alíquota editável).
**Pendência:** o gerador da Proposta/docx ainda não mostra CBS/IBS (só o Resumo Fiscal da tela).

**Modal (Marítimo | Aéreo | Rodoviário) — só na Calculadora (`index.html`):** select `#modal`
no card "Informações do Processo" (antes do frete), valores `'maritimo'` (padrão) | `'aereo'` |
`'rodoviario'` (mapa `MODAIS` valor→rótulo), lido por `getModal()` (valor fora do mapa →
`'maritimo'`). `semAfrmm()` = modal ≠ marítimo. Persistido em `getSimState().modal`; sim legada
sem o campo (ou valor desconhecido) → `'maritimo'` no `applySimState` (diff zero). **AFRMM é
tributo só do marítimo** (aéreo e rodoviário/terrestre = 0, mesmo tratamento): a fórmula
vive SÓ em `afrmmDe(freteRS, nContainers)` (marítimo = 8% × frete R$ + **R$20 × nº de
containers**; aéreo/rodoviário = **0** via `semAfrmm()`), via `afrmmTotalProcesso()` = `afrmmDe(freteRSProcesso(),
totalContainersProcesso())` — `totalContainersProcesso()` lê `#n_containers` (fallback sim
legada: Σ frações dos itens preenchidos; vazio → 1) e `freteRSProcesso()` = frete/container ×
containers × dólar. Um ÚNICO total alimenta os três pontos — `updateAFRMM()` (campo `c_afrmm`
→ `totalCF`/`#total_cf`), `calcItem` (`afrmmItem = afrmmTotalProcesso() × prop` — **rateio
por FOB**, devolvido em `r.afrmmItem` → Custo Desembaraço, `custoImpTotal`/`custoImpUnit`,
`cfRat`, loop do PV) e `calcAll` (`t.afrmm = Σ r.afrmmItem` = total, Resumo Fiscal / anexo do
PDF interno). Campo = Σ itens = Resumo Fiscal, sempre. AFRMM não entra no CIF nem na
base de nenhum imposto ⇒ no aéreo o custo final cai **exatamente** o AFRMM e o PV para a
mesma margem alvo cai junto (CIF/II/IPI/PIS/COFINS/ICMS-imp inalterados). Apresentação (em
`aplicarRotulosTipoVenda`, início do `calcAll`): no aéreo/rodoviário o `c_afrmm` fica `0.00`
e `disabled`, nota "AFRMM não se aplica (modal aéreo|rodoviário)", `#modal_note` "<Modal>: sem
AFRMM", cabeçalho ganha " | Modal Aéreo" / " | Modal Rodoviário" (`#hdr_modal`; vazio no
marítimo). Rodoviário (dez/2026) validado em jsdom: marítimo e aéreo diff zero vs. HEAD (itens,
`c_afrmm`, `total_cf`, rótulos); rodoviário = aéreo em todos os números; salvar/reabrir mantém
o modal; sim sem `modal` reabre marítimo. **Não chega ao painel** (`calc.js` segue com AFRMM sempre,
e ainda com o R$20 **por item** — `painel/js/calc.js` não foi alinhado).
**Correção dez/2026 (R$20 por container):** antes o motor somava R$20 **por item** (N itens =
R$20×N) e o campo somava R$20 uma vez — divergiam. Agora parte fixa = R$20 × nº de containers,
uma vez no processo; o 8% passou a ser rateado por FOB junto (antes ia pela fração de container
do item). Validação jsdom HEAD×novo: 1 container/1 item marítimo e aéreo → diff zero (custo,
PV); 2 containers/3 itens → AFRMM = 0,08×frete R$ + 40, campo = Σ itens. Validação jsdom anterior (modal) (16 cenários: Real/Presumido ×
Inter/Interna × PV manual × DIFAL): sim legada e "marítimo" com diff zero em `r_*`/`s_*`,
`c_afrmm`, `total_cf`, PV, margem, Resumo Fiscal, cotação, PDF cliente e interno; aéreo:
AFRMM 0 nos 3 pontos, custo final e `cfRat` caem exatamente o AFRMM por item, margem alvo
mantida com PV menor.

**Tipo de venda (Interestadual | Interna MG) — só na Calculadora (`index.html`):** select
`#tipo_venda` no card "Informações do Processo" (ao lado do Regime), valores
`'interestadual'` (padrão) | `'interna'`, lido por `getTipoVenda()`. Persistido em
`getSimState().tipo_venda`; sim legada sem o campo → `'interestadual'` no `applySimState`
(diff zero). O tipo muda **só o ICMS efetivo e o DIFAL**:

| Tipo | ICMS destacado NF | ICMS efetivo (custo/margem) | DIFAL |
|---|---|---|---|
| Interestadual | 4% | `aliq.reg_espec_inter` (1,5%) | `difalRateAtual()` se cliente sem IE (como antes) |
| Interna MG | 18% | **14%** fixo (`ICMS_EF_INTERNA_MG`) | **0** sempre (mesmo com cliente sem IE) |

- No `calcItem`, os dois pontos que calculavam `pv × aliq.reg_espec_inter` (loop iterativo do
  PV e cálculo final) usam `pv × icmsEfRate(aliq)`; `icmsEfRate` devolve 0,14 na interna e
  `aliq.reg_espec_inter` na interestadual (idêntico ao anterior). `difalRateAtual()` devolve
  0 na interna antes de olhar o checkbox.
- A **BC de PIS/COFINS de venda continua `PV − IPI − icmsEf`** (ICMS *efetivo*, como antes)
  — na interna passa a usar os 14%. Se o contador pedir base pelo destacado, é ajuste à parte.
- Como o ICMS efetivo entra no `o24` (custo antes da nota), na interna o lucro cai a PV fixo
  e o PV sobe para bater a mesma margem alvo (o loop iterativo absorve).
- Apresentação: `aplicarRotulosTipoVenda()` (chamada no início do `calcAll`) atualiza o
  cabeçalho (`#hdr_tipo_venda`: "Venda Interestadual"/"Venda Interna MG"), a nota do select,
  o badge "ICMS destacado em NF / ICMS efetivo recolhido" de cada item (`.icms-dest-pct`/
  `.icms-ef-pct`, via `icmsRotulos()`) e mostra o aviso `#difal_interna_mg_note` ("DIFAL não
  se aplica") na interna. A linha do Resumo Fiscal vira "ICMS Efetivo (14%)" / "(1,5%)". A
  cotação/PDF não mostra ICMS — os valores em R$ recalculam pelo PV novo.
- Chips de alíquota por item (`aliq_<id>`, `.aliq-tag`): montados SÓ em `renderAliqTags(id)`
  (usado por `setAliq`, `selectProd`, `cadAliqLive` e pelo `aplicarRotulosTipoVenda`, que
  re-renderiza os chips já exibidos a cada `calcAll` — logo, na troca do select). II/IPI/
  PIS imp/COFINS imp não mudam; os de ICMS seguem o tipo: interestadual → "ICMS inter"
  (`a.icms_inter`, 4%) + "Reg.Espec" (1,5%); interna → "ICMS intra" = **`a.icms_intra`
  do item** (campo "ICMS Intra %" do cadastro; 18% por padrão — só exibição, o motor não usa)
  + "Reg.Espec" **14%** (`icmsEfRate`, efetivo interno global, o mesmo número do motor).
  Chip vazio (produto não encontrado) continua vazio.
- **Não chega ao painel:** `calc.js`/`calc-processo.js`/`npCalcResultado` seguem só
  interestadual.
- Validação jsdom (8 cenários: Real/Presumido × DIFAL on/off × PV manual on/off): sim
  antiga e sim "interestadual" com **diff zero** em todos os `r_*`/`s_*`, PV, margem,
  cotação e estado salvo. Interna, PV fixo R$100: ICMS efetivo R$14,00 (inter: R$1,50),
  DIFAL 0 (inter, sem IE a 18%: taxa 17,07%); margem alvo 20% → PV R$106,31 (inter: R$87,89).

**Resumo Fiscal consolidado (`renderResumoFiscal`, container `#rf-calc`):** card abaixo
do "Resumo Geral do Processo", espelho do **"5 — Resumo Fiscal" do painel**
(`npRenderResumoFiscal`) — mesmo layout/labels/ordem, mesmas classes `.rf-*` (copiadas do
`painel.html`) e badge de regime no cabeçalho (LUCRO REAL / LUCRO PRESUMIDO). É **só
renderização**: `calcItem`/`calcAll` não mudaram e nada aqui realimenta o motor. Blocos:
Importação (CIF USD/R$, II, IPI, PIS, COFINS, **ICMS-imp informativo** — linha `.rf-info`,
extra em relação ao painel, explicitamente marcada "fora do custo" — AFRMM, Siscomex,
Dif. Frete, despachante, agente, armazenagem, capatazia, oplog, frete rodoviário →
Custo Bruto Total − créditos PIS/COFINS/IPI → Custo Final), Venda (NF Total, ICMS efetivo
1,5% ou 14% conforme o tipo de venda, PIS, COFINS, CSLL, IR = `ir+irAdic`, Comissão → Total Impostos Venda) e Resultado
(Receita, Custo Final, DIFAL quando > 0, Lucro, Margem).
- Os totais são acumulados no loop de `calcAll` a partir do `r` de cada item. Onde o `r`
  traz valor **unitário** (`icmsEf`, `pisV`, `cofV`, `com`), soma-se `× qtd` — mesmo
  critério do `npCalcResultado`; `csll`/`ir`/`irAdic` já vêm totais do item.
- O que não está no `r` é reconstruído com as **mesmas fórmulas do `calcItem`** (AFRMM
  vem de `r.afrmmItem` — rateio por FOB do total `0,08×freteRS + 20×containers`; Dif. Frete `2,5%`, Siscomex/despachante rateados por FOB via `r.prop`,
  agente/armazenagem/capatazia/oplog × fração de container do item), sem recalcular imposto.
- Créditos zerados no Presumido (⇒ Custo Bruto = Custo Final), igual ao painel.
- Lucro/Margem são **os mesmos** do Resumo Geral (DIFAL já descontado do lucro agregado).
  Erro de fração de container → `renderResumoFiscal(null)` e o card some, como o resto.
- No Presumido a linha **IR** já traz o adicional agregado apurado no `calcAll`
  (`t.irAdic`, ver "Adicional de IR" acima), não a soma dos `irAdic` dos itens (que são 0).
- Regressão via jsdom: linha a linha vs. soma dos itens, vs. Resumo Geral, nos dois
  regimes, com DIFAL, na trava de container e **confronto com `npCalcResultado`** (mesmos
  inputs, frações de container proporcionais ao FOB → distribuição idêntica à do painel):
  todos os totais batem, **inclusive no Presumido** com base agregada acima de R$60k.

**Cotação / PDF (client-side):** `showCotacao()` monta a tela `#cotacao-sec` (container
`.cot-wrap#cot-content`, largura de projeto **1020px**) com Opção 1 (à vista) / Opção 2
(a prazo) e 3 campos livres (Prazo, Condições, Observações). `gerarPdfCotacao(btn)` gera o
PDF via **html2pdf (CDN)** — fora do caminho de `window.print()`, sem URL/rodapé do
navegador. Não toca no motor: clona `#cot-content` e (a) renderiza sempre a **1020px**
(`holder`/`clone` fixos, `maxWidth:none`) **e força o html2canvas a rasterizar nessa
largura** (`windowWidth:1020`, `width:1020` — senão, em janela < 1020px, o canvas usava a
largura do viewport e cortava as últimas colunas / o bloco `.cot-info`), independente do
viewport; (b) aplica
`white-space:nowrap` nos `<td>` numéricos da `.cot-table` (colunas à direita, ambas as
serializações do atributo `style`) p/ valores tipo `USD 11.687,86` não quebrarem;
(c) converte `<textarea>` → `<div>` com visual do `@media print` (`border:none;padding:0`),
**removendo o campo + o `.cot-lbl` anterior quando vazio** (sem label órfão nem caixa vazia);
(d) restringe `pageBreakInside:avoid` a `tr`/`.cot-hdr`/`.cot-nota` (não à tabela nem ao
`.cot-footer`), deixando o rodapé fluir na mesma página quando couber.

**Cotação — anexo "Resumo Fiscal" opcional NA COTAÇÃO DO CLIENTE (checkbox):** checkbox
`#cot_custos_imp` ("Incluir Resumo Fiscal na cotação") no card "Configuração da Cotação";
**default desligado** → cotação limpa, só a proposta (byte-idêntica à de antes da feature).
Persistido em `getSimState().cot_custos_imp` (bool; sim sem o campo → desligado). **Ligado**
→ a cotação DO CLIENTE (tela `#cot-content`, PDF `Cotação - <cliente>.pdf` via
`gerarPdfCotacao`, e `window.print()`) sai com o anexo no final, em página própria —
**inclui lucro e margem de propósito** (decisão do usuário, dez/2026: transparência /
cost-plus). Histórico: 69063ec (checkbox, só custos de importação) → 2210033 (anexo com
Resumo Fiscal completo) → 03d4d5c (separou cliente × "PDF Interno", cliente nunca via
margem) → **revertido** para o modelo do 2210033 (checkbox na cotação do cliente; sem
botão/arquivo "interno"). A regra "a cotação do cliente nunca mostra margem" **não vale
mais**. **Ordem do documento:** itens → [`div.cot-anexo`, se ligado] → `.cot-encerramento`
(Prazo/Condições de Pagamento/Observações) → `.cot-footer` (câmbio + frete de referência + site)
**uma vez, por último**. Em `showCotacao` o `${custosHtml}` vem logo após `${op2Html}` e ANTES do
`.cot-encerramento` (dez/2026: o bloco Prazo/Condições/Observações foi tirado do meio — ficava entre
os itens e o anexo — e virou o fecho da cotação, logo antes do rodapé). Off → `custosHtml` = '' →
itens → encerramento → rodapé (igual ao anterior, agora com a classe `cot-encerramento`).
Conteúdo do anexo (`cotacaoCustosHtml()`, um `div.cot-anexo`, entre os itens e o `.cot-encerramento`):
- **"ANEXO — RESUMO FISCAL"** (título + "Lucro Real/Presumido · Venda <tipo>") e a **réplica
  completa** do Resumo Fiscal da tela — Importação, Venda (NF Total, ICMS Efetivo, PIS/COFINS
  Venda, CSLL, IR, Comissão, Total Impostos Venda) e Resultado (Receita, Custo Final, DIFAL
  quando > 0, Lucro R$, Margem %). **Mesmos números e mesmo HTML:** o corpo das 3 seções é
  gerado por `resumoFiscalCorpo(t)`, fonte única usada também pelo `renderResumoFiscal`
  (card da tela), sobre o mesmo `t` que o `calcAll` grava em `_fiscalAtual = { t, itens }`.
  Créditos/custo bruto via `importacaoCreditos(t)`.
- **Alíquotas no "Resumo por NCM" (dez/2026):** cada coluna de imposto mostra, sob o valor, a
  **alíquota** usada em fonte pequena (`tdA(valor, taxa)` → `pctC`), quando uniforme no grupo
  (II/IPI/PIS/COFINS/ICMS; CBS/IBS no modo reforma — IBS fixo 0,1%). Se itens do mesmo NCM tiverem
  alíquotas diferentes (`setAliq` marca `NaN`/misto) ou na linha TOTAL, a % é omitida. As taxas vêm
  do `calcItem` (`aliqII/aliqIPI/aliqPIS/aliqCOF/aliqICMS/aliqCBS`) → `tItens` → grupo.
- **"Honorário Pilar R$" (dez/2026):** no anexo da cotação do cliente, a linha "Lucro R$" do Resultado
  vira **"Honorário Pilar R$"** — `resumoFiscalCorpo(t, cliente=true)` chamado por `cotacaoCustosHtml`;
  o card do Resumo Fiscal na TELA (`renderResumoFiscal`) segue com "Lucro R$" (cliente=false).
- **"Resumo por NCM"** — itens agrupados por `ncm_<id>` (vazio → "Sem NCM"; ordem da 1ª
  ocorrência; "(N itens)" quando agrupa): CIF R$, II, IPI, PIS Imp, COFINS Imp, ICMS Imp e
  Total Impostos (= soma dos 5, **inclui ICMS-imp informativo** — nota no rodapé da tabela).
  Linha TOTAL = totais do bloco acima (soma das linhas bate).
- **PDF:** com anexo, `gerarPdfCotacao` move para o `anexoWrap` (parte 2), nesta ordem,
  `.cot-anexo` → `.cot-encerramento` → `.cot-footer` (encerramento e rodapé vão para o fim da
  última página; ambos entram nas quebras do `_pdfQuebrasAnexo` para não partir ao meio) e gera um PDF em
  **duas partes** (`from(clone).toPdf()` → `pdf.addPage()` → `from(anexoWrap)`), o anexo
  começando em página nova, também a 1020px (proposta inteira na pág. 1). As quebras do
  anexo são feitas por `_pdfQuebrasAnexo` (espaçadores antes de título do anexo, título de
  grupo + 1ª linha, `.rf-row`/`.rf-sep`, linha de tabela e nota que cruzariam a borda) com o
  pagebreak do html2pdf desligado nessa parte. Motivo: o html2pdf mede a página em px de
  tela (277mm ≈ 1047px), mas a cotação é renderizada a 1020px e reduzida a 190mm (página
  real ≈ 1487px) — as quebras dele caem a ~70% da folha. **Pendência conhecida (anterior,
  não tocada):** a parte da proposta segue com o pagebreak do html2pdf; com muitos itens
  (~14 + opção a prazo) surge um vão no meio da tabela e uma 2ª página quase vazia.
  Impressão (`window.print`): `@media print .cot-anexo{break-before:page}`; o rodapé segue
  a ordem do DOM (fim do anexo).
- Validação (jsdom, 16 cenários: Real/Presumido × prazo × Interestadual/Interna × multi/um
  NCM, DIFAL, margem negativa): checkbox **off** → cotação, clone do PDF e card do Resumo
  Fiscal byte-idênticos ao 2210033 off (sem nenhum termo de venda/margem); **on** →
  byte-idênticos ao 2210033 on, anexo no fim = card da tela (classe + texto), soma por NCM =
  TOTAL; estado = 2210033 + `modal`. Modal aéreo: off limpo; on com AFRMM 0 no anexo.
  PDF real (Chrome + pdf.js, no 2210033, mesmo clone): 4 itens → 2 págs (anexo em página
  própria); 14 NCMs → anexo em 2 págs, tabela NCM quebrando entre linhas.

---

## 5. O CÁLCULO — régua fiscal

**Fonte única:** `painel/js/calc-processo.js` (`npCalcResultado`) sobre
`painel/js/calc.js` (`Calc.calcItem`). Consumida IGUAL pelo browser e pelo backend
(`/api/impostos-posvenda`, resumo diário). MG · venda interestadual · **regime Real ou
Presumido** (parâmetro — ver abaixo).

### Regime tributário (Real | Presumido) — Fase 2
O regime vive em **`proc.dados_gerais.regime`** (`'real'` | `'presumido'`). Default de
processo NOVO vem do global **`pilar_config.defaults.regime`** (config → "Regime
Tributário Padrão", default `'presumido'`); processo legado sem o campo → **`'real'`**
(tanto no motor quanto ao editar na tela — preserva o resultado histórico). `npCalcResultado`
resolve o regime e o passa a cada `Calc.calcItem` via `ctx.regime`; devolve `res.regime`.
Diferenças vs. Lucro Real (espelham a Fase 1 da calculadora):
- **Presumido NÃO credita importação:** `credTotal = 0` (PIS/COFINS/IPI de importação
  ficam no custo). ICMS-imp segue informativo nos dois.
- **IRPJ/CSLL sobre base presumida:** por item, `ir = 15%×(pv×qtd×8%)`, `csll = 9%×(pv×qtd×8%)`
  (CSLL na mesma base de 8%, fiel à planilha, não 12%). O **adicional NÃO é apurado por item**
  no presumido (`irAdic=0` no item) — é agregado no processo (ver `npCalcResultado`).
- **PIS/COFINS de venda (corrigido dez/2026): por REGIME** — `calcItem` usa `pisVendaEf`/
  `cofVendaEf`: **Real 1,65%+7,6% (9,25%, não-cumulativo)**, **Presumido 0,65%+3,0% (3,65%,
  cumulativo)**. Reverte a "harmonização" anterior (que fixava 0,65/3,0 nos dois regimes e,
  no Real, subtributava a saída). Import segue por NCM. **Re-precifica processos Reais**
  (decisão do usuário).

### `Calc.calcItem(item, ctx)` — por item
**Entradas:** item (`quantidade`, `fob_unit_usd`, `margem_pct`, `pv_fixo_usd?`,
`aliquotas`) + contexto (`fobTotalUSD`, `freteUSD` rateado, `taxaCalc` fiscal,
`taxaCliente`, `comissaoPct`, `custos` rateados, **`regime`** default `'real'`).
**Calcula:**
- **CIF** = FOB×taxaCalc + frete R$ do item.
- **Importação:** II, IPI, PIS-imp, COFINS-imp (sobre CIF); **Total Valor Aduaneiro**;
  Siscomex rateado por FOB; **AFRMM** = 8%×frete R$ + R$20; **Dif. Frete** = 2,5%×frete R$;
  ICMS-imp informativo (não entra no custo).
- **Créditos recuperáveis** (IPI+PIS+COFINS de importação) → **custo final de importação**
  = custo processo − créditos. **Presumido: créditos = 0** (import fica no custo).
- **PV** iterativo (até 300 iterações, convergência < 0,0001) resolvendo comissão, IPI de
  venda, ICMS efetivo (`reg_espec_inter`), PIS/COFINS de venda (0,65%/3%), CSLL 9%, IR 15%.
  Base do IRPJ/CSLL: Real = lucro efetivo; Presumido = 8% do PV. Adicional de IR (10% acima
  de R$60k) só entra no PV no Real. Se `pv_fixo_usd` > 0, usa PV manual (sem iterar).
- **Venda** com PV convergido; **lucro líquido** e **margem real** por item.

### `npCalcResultado(proc)` — agrega o processo
Ratея frete e custos por-container por `prop = FOB do item / FOB total` (força
`containers:1` por item — Siscomex/despachante são rateados dentro do `calcItem`), soma os
itens e monta:
- `regime` (`'real'`|`'presumido'`), `imp_imp` (importação: ii, pis, cofins, ipi, siscomex, afrmm, dif_frete, total),
- `imp_venda` (débito: icms, ipi, pis, cofins, csll, ir, ir_adicional, comissao),
- `cif_total_brl`, `custo_final_total`, `custos_op_total`, `nf_total_brl` (venda total),
- **DIFAL** (Opção B): `nf_total × difalRate(cliente_sem_ie, aliq_interna_destino)` — só
  quando o cliente é sem IE; interna default 18%, interestadual fixa 4%; **absorvido pela
  PILAR** (descontado do lucro, não repassado, não altera PV nem escudo IR/CSLL),
- `lucro_brl` (= lucro − DIFAL − adicional agregado) e `margem_pct`.

**Adicional de IR no Presumido (agregado):** como os itens vêm com `irAdic=0`, após somar
os itens o `npCalcResultado` apura o adicional UMA vez sobre a base presumida do processo
inteiro: `adic = 10% × max(0, Σ(pv×qtd)×8% − 60.000)`, gravado em `imp_venda.ir_adicional`
e deduzido de `lucro_brl`. Somar o teto de R$60k por item subestimaria o adicional. No
Real mantém a soma dos `irAdic` por item.

### `impostosPosVenda(proc)` — read-only, NÃO persistido
Líquido a recolher por processo (débito de venda − crédito de importação; ≤0 omite),
ICMS efetivo 1,5% sempre, IRPJ/CSLL como estimativa. **No Presumido não há crédito de
importação** (PIS/COFINS/IPI de venda entram cheios, sem abater o de importação — usa
`res.regime`). Vencimentos no **mês seguinte à entrega** (`prev_chegada_cliente`): ICMS
dia 8, federais dia 26 (`vencMesSeguinte`, string-math, dez→jan).

**Validação contra Excel:** a lógica de `calcItem` replica a planilha "TABELA DE PREÇOS —
MATRIZ — JUROS — LR.xlsx" (CIF, AFRMM 8%+R$20, Dif.Frete 2,5%, custo final col45, PV
iterativo, IR adicional > R$60k). O DIFAL Opção B espelha `difalRateAtual()` do `index.html`.

---

## 6. INTEGRAÇÕES

### Astrid (bot Telegram — externo ao repo)
Consome, **read-only**, endpoints do proxy:
- `GET /api/resumo-diario` — briefing diário (processos ativos, parcelas/recebimentos próximos).
- `GET /api/impostos-posvenda` — impostos a recolher (mesma régua da tela).
- Também **escreve** via `POST /api/processos` (merge por id + merge de chaves de topo —
  payload parcial não apaga o resto do processo) e alimenta o **frete de referência** (`pilar_config.frete_referencia`, tela
  "Frete de Referência 40'HC" no painel — que também aceita entrada manual na mesma estrutura).
- O dashboard e o resumo diário filtram `status === 'ativo'` (finalizados somem de ambos).
- **Sync Handline → Painel** (job cron da OpenClaw, terça 18h SP; script
  `/root/.openclaw/integrations/sync_handline.py`, só no servidor, fora do repo): lê o
  relatório de embarque da Handline no Outlook e atualiza `prev_embarque` /
  `prev_chegada_porto` / `prev_chegada_cliente`. Faz GET de `/api/processos` e reenvia o
  **processo COMPLETO** com `dados_gerais` alterado (até out/2026 mandava só 4 chaves e,
  com o replace antigo, zerava o processo). Aceita `--dry-run` (não grava; mostra
  chaves/itens que enviaria).

### Grok Bot (agente externo — fase 1: só leitura)
Integração com agentes da xAI (Grok Bot) pelo mesmo padrão da Astrid: o agente é um
**cliente da API do painel**, não se "liga dentro" da Astrid — ambos tocam o mesmo datastore.
- **Fase 1 (implementada, dez/2026):** dois endpoints só-leitura, ambos com token OBRIGATÓRIO em
  `GROK_API_TOKEN` (variável de ambiente no PM2; vive no `ecosystem.config.js` junto do `ANTHROPIC_API_KEY`):
  - `GET /api/grok/briefing` — REST simples (debug/curl).
  - `POST /api/grok/mcp` — **servidor MCP** (JSON-RPC), que é o que o **Grok Bot** registra: menu do bot →
    Conectores → "Adicionar um conector personalizado" → Tipo **HTTPS remoto**, URL
    `https://painel.pilarimports.com.br/api/grok/mcp`, Cabeçalho HTTP `Authorization: Bearer <GROK_API_TOKEN>`.
  - Ambos expõem só o operacional dos processos ativos (sem custo/FOB/margem/imposto/câmbio), via
    `montarBriefingGrok()`. `grok-briefing.openapi.yaml` documenta o REST (não é o que o Grok consome).
- **Fase 2 (implementada, dez/2026) — escrita com aprovação humana:** 2º conector do Grok ("ações")
  aponta p/ `POST /api/grok/acoes` (MCP de escrita) com `GROK_WRITE_TOKEN` próprio. **Três tools**,
  todas **append-only e nascendo `pendente`**: `anexar_nota_pesquisa` (→ `proc.notas_grok[]`),
  `abrir_demanda` (→ `pilar_demandas` com `fonte:grok`) e `registrar_baixa(processo, valor, data?,
  observacao?)` (→ `proc.baixas_pendentes[]`, helper `grokRegistrarBaixa`; data normalizada por
  `_normBaixaData`, aceita aaaa-mm-dd ou dd/mm/aaaa, vazio=hoje). **Divisão de raias:** Astrid escreve
  operacional/financeiro (`dados_gerais`, fatias financeiras); Grok escreve só nota/demanda/baixa. Sem
  sobreposição.
  - **Controle:** token de escrita separado (revogável só a escrita), rate limit + tamanho, tudo
    logado. Nada vale até aprovação humana.
  - **Painel:** tela **"Pendências do Grok"** (`renderGrokPendencias`, rota `#/grok-pendencias`,
    item no menu com badge de contagem `#grok-badge` atualizado em `_despacharHash`). Lista notas
    pendentes (por processo) e demandas `fonte:grok` pendentes, com **Aprovar/Rejeitar**
    (`grokDecidirNota` → merge em `/api/processos`; `grokDecidirDemanda` → merge em `/api/demandas`).
    Status vira `aprovada`/`rejeitada` + `decidido_em`. Texto externo é escapado com `_grokEsc`.
    A lista "Nova Demanda" filtra `fonte!=='grok'` (demandas do Grok só aparecem na tela de pendências).
    - **Baixas pendentes** (`_grokBaixasPendentes`, seção no topo da tela): cada baixa mostra
      processo/valor/data e um **dropdown dos recebimentos do processo**; aprovar (`grokDecidirBaixa`)
      anexa `{data, valor_reais}` ao `recebimentos_cliente[idx].baixas[]` escolhido e recalcula o
      status derivado (mesma regra de `fcSyncStatusBaixas`), depois merge em `/api/processos`; rejeitar
      só marca a pendência. Processo sem recebimentos → aprovação bloqueada (cria o recebimento antes).

### IA da Nova Demanda / documentos
`POST /api/ia/chat` com `fluxo ∈ {qualificacao, proposta, extracao, descricao_di}`; system prompts em
`prompts/*.md`; modelo `claude-sonnet-4-6` via `chamarAnthropic`. Aceita imagens
(base64, teto ~14MB), rate-limit 20/min. Chave só em `ANTHROPIC_API_KEY` no servidor.

### Descrição DI assistida por IA (Resumo Despachante, dez/2026)
Na coluna "Descrição DI" de cada item do Resumo Despachante há **✨ Gerar (IA)** e **💾 Salvar no
banco**. `rdGerarDI(i)` chama `/api/ia/chat` fluxo **`descricao_di`** (prompt `prompts/descricao_di.md`)
passando a descrição do produto + NCM + até 3 exemplos do banco (p/ estilo); preenche o campo, **não
grava**. Você revisa e `rdSalvarDI(i)` grava em `pilar_descricoes_di[codigo]` (sync p/ servidor).
Assim a descrição é reaproveitada por código nos próximos processos. Nada vai ao banco sem seu OK.
Como a IA varia o texto a cada chamada, há **↧ Aplicar a iguais** (`rdAplicarDITodos`): copia a
descrição validada da linha para todas as cores do mesmo tecido (mesmo prefixo
`FAMILIA.LARGURA.GRAMATURA`, ignora o sequencial/cor) **acrescentando a COR de cada item**
(`_rdCorDoItem`: campo cor/estampa, ou o texto após o último "<n>CM " da descrição) como sufixo
"COR: <cor>." — base igual para todas, cor por item; e **💾 Salvar todos no banco**
(`rdSalvarDITodos`): grava de uma vez todas as descrições preenchidas. O prompt instrui a NÃO
acrescentar "CÓDIGO DO PRODUTO/FORNECEDOR" no fim (vai em coluna separada) e a descrever o produto
de forma que a mesma descrição sirva para todas as cores da referência.

---

## 7. CONVENÇÕES E ARMADILHAS

### Padrões a seguir
- **Novo "banco de dados" no servidor:** espelhar `catalogo_omie.json`/`fornecedores.json`
  — arquivo próprio na raiz, **gitignorado**, constante `X_FILE`, par de rotas
  `GET/POST /api/x` com `lerJson` + `gravarAtomico`, fora do auto-sync do `/api/dados`,
  e cache `pilar_x` populado no boot por `_apiCarregar`. Entra na proteção de backup do deploy.
- **Gravar uma fatia do processo sem navegar:** usar o padrão **`_procSetStatus`**
  (upsert por id + `_apiSalvarProcessos` + re-render). **Não** chamar `npSalvar` (ele
  salva o processo INTEIRO a partir do formulário e re-renderiza o detalhe — pensado
  para o botão "Salvar" da tela de Processo, não para uma fatia).
- **Append-only (`cambios.json`):** o POST anexa UM registro (nunca substitui) — histórico
  de rastreabilidade não pode ser apagado por engano.
- **Documentos = `window.print()`** no `#or-print-area`; não há lib de PDF. Reusar
  `mcDocHTML`/`peDocHTML` para regenerar a partir de um registro salvo.
- **`esc(s)`** escapa só aspas (`"`), não `<`/`>` — convenção do código; textos livres do
  cadastro usam `white-space:pre-wrap` para preservar quebras.

### Bugs latentes / código morto
- **`Calc.calcProcesso` é código paralelo** ao `npCalcResultado` e **não é usado** pela
  régua de produção (`calc-processo.js` agrega por conta própria via `calcItem`). Os dois
  têm **defaults divergentes** (agente 1700 vs 1800, armazenagem 2500 vs 2600, comissão
  0,015 vs 0,02, taxa fallback 5,80). Se algum dia `calcProcesso` voltar a ser chamado,
  vai divergir do resultado real da tela — **fonte de verdade é `npCalcResultado`**.
- Estrutura modular antiga em `painel/js/` (`app.js`, `processos.js`, etc.) está **morta**
  — só `calc.js`/`calc-processo.js` são usados.

### Quirks
- **`xlsx-js-style` / datas:** datas são exportadas como **serial do Excel** (`t:'n'` +
  formato `dd/mm/yyyy`), TZ-safe via `Date.UTC` das partes locais (evita as quirks de
  célula `t:'d'` desta build). Ver `fcExportarExcel`/`cambioExportarExcel`.
- **PV manual vs iterativo:** `pv_fixo_usd > 0` desliga a convergência (usa o PV fixado).
- **Persistência do PV manual na Calculadora:** `getSimState` grava por item `pvusd` +
  `pv_manual`; `applySimState` restaura o flag/valor quando `pv_manual===true` e `pvusd>0`
  (senão limpa, como sim antigas). Sem isso o PV manual seria recalculado no load e
  divergiria, pois a margem derivada usa base de custo diferente do loop iterativo.
- **Códigos de processo/item:** o servidor valida/gera código (`FAMÍLIA.LARGURA.GRAMATURA.NNNN`)
  no `mergeFatiaPorId` — um item com código malformado faz o POST inteiro do processo
  retornar 400.
- **`data_realizada` vs `data_prevista`:** o fechamento de câmbio (2B) grava a data real em
  `data_realizada` e **preserva `data_prevista`**; o fluxo de caixa usa `data_realizada`
  quando existe.

---

## Deploy (resumo)
VPS `/opt/pilar-calculadora`, Node + PM2 (processo `painel-proxy`), nginx. **Receita segura**
(os `*.json` de dados são gitignorados, então o `reset` não os toca — **não** copiar o
`dados.json` para `/tmp` e de volta: isso sobrescreve o arquivo vivo e perde saves feitos durante
o deploy): `cd /opt/pilar-calculadora && git fetch origin main && git reset --hard origin/main &&
pm2 restart painel-proxy`. Estáticos `.html`/`.js` saem com
`Cache-Control: no-store, no-cache, must-revalidate` (o nginx repassa): deploy chega ao navegador
no próximo load. Mudança só em
`painel.html`/`index.html` → basta subir o arquivo. Mudança em `painel-proxy.js` (rota nova)
→ subir o proxy **e** reiniciar o PM2. Os `*.json` de dados vivem só no servidor
(gitignorados) e entram na rotina de backup.

**Backup (`backup_dados.sh`, versionado; cron root `0 */6 * * *`):** copia `dados.json`,
`produtos_genericos.json` e `catalogo_omie.json` para `backups/` (a cada 6h, retém **28 ≈ 7
dias**) e, no primeiro run do dia, para `backups/diario/` (retém **30 ≈ 30 dias**).
`backups/` é gitignorado. Logs de escrita: `logs/gravacoes.jsonl`.

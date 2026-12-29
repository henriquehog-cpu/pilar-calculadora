# Roadmap — Agentes Grok (captação & leads) · início 2027

Plano para automatizar captação de clientes, qualificação de leads e captação de
fornecedores com agentes Grok, todos **reportando ao Henrique no dia a dia**.
Base: o que já existe (conector Grok leitura + ações, Pendências do painel, Astrid,
`pilar_demandas`, skill de prospecção/qualificação). Filosofia mantida: **nada vale
até o Henrique aprovar** — os agentes *pesquisam e propõem*, não agem sozinhos.

## Princípio que atravessa tudo
- **Agente propõe, humano decide.** Captar e qualificar = gerar registros *pendentes*
  no painel. Disparar contato (e-mail/WhatsApp) = sempre com aprovação sua.
- **Append-only + rastreável.** Todo agente escreve com `fonte` e `status:pendente`,
  igual às notas/baixas de hoje. Nada sobrescreve dado seu.
- **Reaproveitar o que já temos:** MCP de ações (`/api/grok/acoes`), tela de
  Pendências, Astrid (Telegram) para o report diário.

## Os 3 agentes
1. **Caçador de Clientes** (captação) — acha empresas que importam/compram nas
   categorias-alvo da PILAR (têxtil, construção, ferramentas, tapetes, automação…).
   Entrega: leads crus (empresa, segmento, indício de demanda, fonte).
2. **Qualificador de Leads** — pega os leads crus, enriquece e pontua (fit com o
   perfil ideal, porte, contactabilidade, sinais de necessidade). Entrega: leads
   priorizados (quente/morno/frio) com o "porquê".
3. **Caçador de Fornecedores** — a partir de uma demanda (cliente pediu produto X),
   acha fornecedores China/Dubai, compara e resume. Entrega: shortlist por demanda.

Todos alimentam **um report diário** pra você (Astrid no Telegram + fila no painel).

## Decisões (status Dez/2026)
1. **Fonte dos leads — DEFINIDO:** Instagram, web, fontes de potenciais importadores,
   e-commerce, construtoras, etc.
   - *Nota de realidade:* **web + dados de importação (Comex Stat) + diretórios
     setoriais + e-commerces/construtoras** funcionam bem pra prospecção ativa (o
     agente busca e lista). **Instagram** rende melhor como fonte *inbound* — monitorar
     o perfil da PILAR (comentários/DMs de quem já te procura) via API oficial da Meta;
     varrer o Instagram atrás de estranhos é frágil e contra os termos. Então: IG =
     capturar quem interage; web/importação/diretórios = achar quem ainda não te conhece.
2. **Perfil ideal de cliente (ICP) — A MONTAR JUNTOS (Fase 0).** Segmento, porte,
   região, ticket. É a régua do Qualificador.
3. **Critério de fornecedor — a montar junto.** País, MOQ, certificações, prazo.
4. **Política de contato — confirmado:** outreach só com sua aprovação (agente redige,
   você dispara). Automatizar envio depois.
5. **Report diário — DEFINIDO:** **e-mail + Astrid (Telegram).**
6. **CRM — DEFINIDO: usar o CRM do Omie** (integração via API, mesmo caminho do proxy
   Omie que já temos). Não construímos CRM próprio. Leads aprovados por você sobem pro
   Omie como contas/oportunidades. *Fase 0: confirmar os endpoints de CRM da API Omie.*

## Fases de execução

### Fase 0 — Definições (1 conversa)
Fechar as 6 decisões acima. Sem código. Saída: um documento curto de ICP + critérios
de fornecedor + fontes de dados.

### Fase 1 — Fundação do pipeline de leads (fila no painel + CRM Omie)
- **Fila de triagem no painel** (não é CRM — é a antessala de aprovação): leads crus
  chegam como `pendente`, você aprova/descarta na tela de Pendências (reaproveita o
  que já existe). Store leve `pilar_leads_pendentes` só pra essa fila.
- Tools de escrita no `/api/grok/acoes` (append-only, `fonte:grok`, `pendente`):
  `registrar_lead_cliente`, `registrar_lead_fornecedor`.
- **Aprovou → vai pro CRM do Omie** via API (conta/oportunidade). O Omie vira a fonte
  da verdade do funil; o painel só faz a triagem antes. *Fase 0 confirma os endpoints
  de CRM do Omie (listar/criar oportunidade e conta).*
- *Entrega: lead entra, você aprova, sobe pro Omie — sem digitar nada à mão.*

### Fase 2 — Agente 1 (Caçador de Clientes)
- Criar o agente no Grok Bot com prompt de papel + acesso ao MCP (ler briefing,
  escrever `registrar_lead_cliente`).
- Rodar em lote controlado; leads entram como `novo/pendente`.
- *Entrega: fluxo de leads crus chegando ao painel.*

### Fase 3 — Agente 2 (Qualificador)
- Agente lê os leads `novo`, enriquece (site, CNPJ, porte, sinais) e pontua.
- Marca quente/morno/frio + justificativa; sobe `qualificado/pendente`.
- *Entrega: você olha só os quentes primeiro.*

### Fase 4 — Agente 3 (Caçador de Fornecedores)
- Disparado por demanda (reaproveita `pilar_demandas`): dado o produto, acha e
  compara fornecedores, gera shortlist por demanda.
- *Entrega: cotação começa mais rápido (liga com a skill de prospecção que já existe).*

### Fase 5 — Report diário consolidado
- Tarefa agendada (scheduled task) compila o que os 3 agentes produziram em 24h:
  novos leads, quentes do dia, fornecedores achados, o que espera sua decisão.
- Entrega via Astrid (Telegram) + resumo no painel. 1 mensagem por dia, às X h.

### Fase 6 — Assistente de outreach (opcional, depois)
- Agente redige a 1ª mensagem (e-mail/WhatsApp) por lead; você aprova e dispara.
- Mede conversão (contatado → respondeu → virou demanda/processo).

## Track B — Grok no WhatsApp da PILAR (DEFINIDO)

**Arquitetura escolhida (Dez/2026):**
1. **Número exclusivo da PILAR em modo Coexistência, via um BSP oficial** (ex.: 360dialog)
   → a equipe continua respondendo no **app do WhatsApp Business** (histórico preservado)
   e a **Cloud API** fica disponível pro bot, no mesmo número.
2. **Integração nossa, no nosso VPS** (sem conector terceiro tipo TimelinesAI no meio):
   `WhatsApp Cloud API (via BSP) → webhook no VPS → roteia pro Grok COM contexto do
   painel (processo, status, CRM) → responde`. O dado é nosso, integrado a painel/Omie/leads.

**Papel do bot (v1):** responder FAQ + status de pedido, captar lead novo (joga na fila
de triagem do Track A), e fazer **handoff pro humano** quando fugir do script. Resposta
100% automática só depois de calibrado. Nunca confirma valores/compromissos sozinho.

**Decisões da Fase 0 (WhatsApp):**
- **Qual BSP** — 360dialog (barato, forte no Brasil, coexistência) × Twilio (robusto,
  mais caro) × Meta direto (mais setup). *Eu faço o comparativo com custo quando você pedir.*
- **O "cérebro"** — chamar o **Grok via API da xAI** (precisa de uma API key da xAI,
  diferente dos tokens atuais, que são pro Grok LER o painel) **ou** reaproveitar o
  **pipeline de IA que já existe** no painel (`/api/ia/chat` com Claude). Decidir qual.
- **Conta Meta Business** verificada + número + **nome de exibição aprovado** pela Meta.
- **Backup das conversas** antes de qualquer onboarding (coexistência preserva, mas por
  segurança).

**Fases WhatsApp:**
- **B0 — setup:** escolher BSP + "cérebro"; conta Meta Business; onboarding do número em
  coexistência; obter credenciais (API key do BSP, phone number ID, verify token).
- **B1 — webhook no VPS:** endpoint `/api/whats/webhook` (GET verify + POST receber),
  validação de assinatura, log; enviar 1 mensagem de teste pela API do BSP.
- **B2 — cérebro com contexto:** receber msg → montar contexto do painel → chamar o LLM
  → responder. Começa com FAQ + status de pedido.
- **B3 — handoff + captação:** lead novo → cria lead pendente (Track A) + avisa você
  (Astrid/e-mail); "quero falar com humano" → silencia o bot e notifica.
- **B4 — calibrar:** ampliar resposta automática; métricas de conversa.

**Custo a orçar:** mensalidade do BSP + tarifa da Meta por conversa (janela de 24h);
no Brasil a tarifa varia por tipo de conversa. Levantar na B0.

## Como os agentes "reportam a você"
- **No painel:** fila de Pendências/Leads (aprovar, mover, descartar).
- **No Telegram (Astrid):** digest diário + alerta de lead quente.
- Tudo com o "porquê" do agente, pra decisão rápida.

## Ordem sugerida de arranque (janeiro)
**Track A (captação):** Fase 0 (ICP + confirmar CRM Omie) → Fase 1 (fila + integração
CRM Omie) → Agente 1 → Agente 3 (fornecedor, amarra com o que já existe) → Agente 2
(qualificador) → report diário (e-mail + Astrid) → outreach.

**Track B (WhatsApp):** pode começar em paralelo assim que você escolher o provedor e
o número. Primeiro valor: Grok respondendo status/FAQ com handoff; depois captação.

Cada etapa entrega valor sozinha — não precisa esperar tudo pra usar.

---
*Rascunho inicial — revisar na Fase 0. Mantido no repositório para versionar junto
com o painel.*

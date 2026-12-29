'use strict';
const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { spawn } = require('child_process');
// Régua fiscal ÚNICA (mesma que o painel usa na tela) — para o endpoint de impostos
// pós-venda ler o LÍQUIDO já calculado, sem recalcular/duplicar.
const posvenda = require('./painel/js/calc-processo.js');

const PORT        = process.env.PORT || 8080;
const ROOT        = __dirname;
const CONFIG_FILE = path.join(ROOT, 'pilar-config.json');
const DADOS_FILE  = path.join(ROOT, 'dados.json');
const PROD_FILE   = path.join(ROOT, 'produtos.json');            // legado: só fonte da migração
const PROD_GEN_FILE      = path.join(ROOT, 'produtos_genericos.json');      // runtime (gitignorado)
const PROD_GEN_SEED      = path.join(ROOT, 'produtos_genericos.seed.json'); // semente versionada
const CATALOGO_OMIE_FILE = path.join(ROOT, 'catalogo_omie.json');          // runtime (gitignorado)
const FORNECEDORES_FILE  = path.join(ROOT, 'fornecedores.json');           // runtime (gitignorado)
const CAMBIOS_FILE       = path.join(ROOT, 'cambios.json');                // runtime (gitignorado) — histórico append-only
const BANCODI_FILE = path.join(ROOT, 'banco_di.json');
const OMIE_HOST   = 'app.omie.com.br';
const OMIE_PATH   = '/api/v1/geral/produtos/';

// ── IA (Fase 3) ──────────────────────────────────────────────────────────────
const PROMPTS_DIR     = path.join(ROOT, 'prompts');
const FORNEC_BLOQ_FILE = path.join(ROOT, 'config', 'fornecedores-bloqueados.json');
const LOG_DIR         = path.join(ROOT, 'logs');
const IA_LOG_FILE     = path.join(LOG_DIR, 'ia-chat.log');
const ANTHROPIC_HOST  = 'api.anthropic.com';
const ANTHROPIC_PATH  = '/v1/messages';
const IA_MODELO       = 'claude-sonnet-4-6';
const IA_MAX_TOKENS   = 2048;
const IA_RATE_LIMIT   = 20;     // máx. de requisições
const IA_RATE_WINDOW  = 60000;  // por janela (ms) = 1 minuto

// ── Grok — escrita (Fase 2) ───────────────────────────────────────────────────
// Limites de contenção para o agente externo que ESCREVE (notas/demandas pendentes).
const GROK_NOTA_MAX      = 2000;   // tamanho máx. (chars) do texto de uma nota
const GROK_DEMANDA_MAX   = 2000;   // tamanho máx. (chars) da descrição de uma demanda
const GROK_WRITE_LIMIT   = 15;     // máx. de escritas
const GROK_WRITE_WINDOW  = 60000;  // por janela (ms) = 1 minuto
let   _grokWriteHits     = [];      // timestamps das escritas recentes (rate limit em memória)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

function lerConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch { return {}; }
}

function lerJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Grok-Token, Mcp-Session-Id');
}

// dados.json — lê garantindo as chaves pilar_processos, pilar_demandas e pilar_simulacoes; cria o arquivo se não existir
function lerDados() {
  const d = lerJson(DADOS_FILE, null);
  if (!d || typeof d !== 'object') return { pilar_processos: [], pilar_demandas: [], pilar_simulacoes: [] };
  if (!Array.isArray(d.pilar_processos))  d.pilar_processos  = [];
  if (!Array.isArray(d.pilar_demandas))   d.pilar_demandas   = [];
  if (!Array.isArray(d.pilar_simulacoes)) d.pilar_simulacoes = [];
  return d;
}
// Escrita atômica: grava num temporário no MESMO diretório e renomeia por cima.
// rename() é atômico no mesmo filesystem — um crash no meio da escrita não deixa
// o arquivo truncado/corrompido (o arquivo antigo permanece intacto até o rename).
function gravarAtomico(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
function salvarDados(d) { gravarAtomico(DADOS_FILE, d); }
if (!fs.existsSync(DADOS_FILE)) {
  try { fs.writeFileSync(DADOS_FILE, JSON.stringify({ pilar_processos: [] }, null, 2)); }
  catch {}
}

// ── Migração única dos catálogos (idempotente: nunca sobrescreve runtime) ─────
// produtos_genericos.json: a partir do produtos.json atual (332, validados como
// genéricos) marcando origem:"generico"; se ausente, usa a semente versionada.
// catalogo_omie.json: nasce vazio até o primeiro sync Omie.
function migrarCatalogos() {
  try {
    if (!fs.existsSync(PROD_GEN_FILE)) {
      let base = lerJson(PROD_FILE, null);
      if (!Array.isArray(base)) base = lerJson(PROD_GEN_SEED, []);
      const comFlag = (Array.isArray(base) ? base : []).map(p => ({ ...p, origem: 'generico' }));
      gravarAtomico(PROD_GEN_FILE, comFlag);
      console.log('Migração: produtos_genericos.json criado com', comFlag.length, 'itens (origem=generico).');
    }
    if (!fs.existsSync(CATALOGO_OMIE_FILE)) {
      gravarAtomico(CATALOGO_OMIE_FILE, []);
      console.log('Migração: catalogo_omie.json criado vazio.');
    }
  } catch (e) { console.error('Falha na migração de catálogos:', e.message); }
}
migrarCatalogos();

function json(res, code, obj) {
  cors(res);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// Merge por ID de uma fatia-array do dados.json (pilar_simulacoes / pilar_demandas).
// CORREÇÃO (pós-incidente): antes a rota fazia `dados[chave] = arr`, então uma lista
// PARCIAL apagava as fatias omitidas (apagou 20 de 24 simulações). Agora:
//   • DEFAULT = MERGE POR ID: atualiza itens de mesmo id, adiciona novos e NUNCA
//     remove os que não vieram no payload. Cada item precisa ter `id`.
//   • ?modo=substituir = substituição total EXPLÍCITA (única forma de encolher o
//     array por POST). Deleção pontual continua só pelo DELETE /api/<fatia>/:id.
//   • Escrita ATÔMICA (salvarDados → .tmp + rename). Payload malformado → 400 SEM
//     tocar no arquivo (validação antes de qualquer escrita).
// Validação de código de item de processo — MESMA regra do front (painel.html):
// FAMILIA(4 letras).LARGURA(3díg).GRAMATURA(3díg).SEQ(4díg numéricos). Código
// vazio/ausente é ACEITO (a geração do sufixo é uma fatia separada); só rejeita
// código PRESENTE e mal formado (ex.: nome de cor no lugar do sufixo).
const RE_CODIGO_PRODUTO = /^[A-Z]{4}\.\d{3}\.\d{3}\.\d{4}$/;

// Varre os processos recebidos; retorna mensagem de erro (string) no 1º item com
// código presente e inválido, ou null se tudo ok. Não muta nada.
function validarCodigosProcessos(processos) {
  if (!Array.isArray(processos)) return null;
  for (const proc of processos) {
    if (!proc || typeof proc !== 'object' || !Array.isArray(proc.itens)) continue;
    for (let i = 0; i < proc.itens.length; i++) {
      const item = proc.itens[i];
      if (!item || typeof item !== 'object') continue;
      const cod = item.codigo;
      if (cod == null || cod === '') continue;            // vazio/ausente: aceito nesta fatia
      if (!RE_CODIGO_PRODUTO.test(cod)) {
        const proref = proc.numero || proc.id || '(sem número)';
        return `Código inválido no processo ${proref}, item #${i + 1}: "${cod}". `
             + `O sufixo deve ser sequencial de 4 dígitos numéricos (ex.: 0001), não texto/cor. `
             + `Use o formato FAMÍLIA.LARGURA.GRAMATURA.NNNN (família 4 letras), `
             + `ou deixe o código vazio que o servidor irá gerá-lo.`;
      }
    }
  }
  return null;
}

// ── Fatia 2: geração de sufixo sequencial para item SEM código ───────────────
// Porta a regra do front (npmProximoSequencial): código = FAMILIA.LARGURA.
// GRAMATURA.NNNN, com NNNN = maior sequencial NUMÉRICO existente do mesmo prefixo
// + 1. Numeração GLOBAL: varre catalogo_omie.json + dados.json (todos os
// processos). Sufixos não-numéricos são ignorados no cálculo (proteção isNaN).
const RE_FAMILIA = /^[A-Z]{4}$/;
const _seg3 = v => String(parseInt(v, 10)).padStart(3, '0');   // 80 → "080"

// Índice prefixo("FAM.LAR.GSM.") → maior sufixo numérico, do disco + catálogo.
function _maxSeqPorPrefixo() {
  const map = new Map();
  const considerar = cod => {
    const partes = String(cod || '').split('.');
    if (partes.length < 4) return;
    if (!/^\d+$/.test(partes[3])) return;            // ignora sufixo não-numérico
    const prefixo = partes.slice(0, 3).join('.') + '.';
    const n = parseInt(partes[3], 10);
    if (n > (map.get(prefixo) || 0)) map.set(prefixo, n);
  };
  (lerJson(CATALOGO_OMIE_FILE, []) || []).forEach(p => considerar(p && p.codigo));
  lerDados().pilar_processos.forEach(pr => {
    if (pr && Array.isArray(pr.itens)) pr.itens.forEach(it => considerar(it && it.codigo));
  });
  return map;
}

// Muta os itens SEM código, preenchendo item.codigo. Retorna {erro} se algum item
// sem código não tiver dados para gerar (familia 4L / largura_cm / gsm), ou null.
function gerarCodigosFaltantes(processos) {
  if (!Array.isArray(processos)) return null;
  const map = _maxSeqPorPrefixo();                   // base global (disco + catálogo)
  const ehNum = v => v != null && v !== '' && /^\d+$/.test(String(v).trim());
  for (const proc of processos) {
    if (!proc || typeof proc !== 'object' || !Array.isArray(proc.itens)) continue;
    const proref = proc.numero || proc.id || '(sem número)';
    for (let i = 0; i < proc.itens.length; i++) {
      const item = proc.itens[i];
      if (!item || typeof item !== 'object') continue;
      if (item.codigo != null && item.codigo !== '') continue;   // já tem código (Fatia 1 validou)
      const familia = String(item.familia || '').toUpperCase();
      const faltam = [];
      if (!RE_FAMILIA.test(familia))   faltam.push('familia (4 letras)');
      if (!ehNum(item.largura_cm))     faltam.push('largura_cm (número)');
      if (!ehNum(item.gsm))            faltam.push('gsm (número)');
      if (faltam.length) {
        return { erro: `Item sem código no processo ${proref}, item #${i + 1}: faltam ${faltam.join(', ')}. `
                     + `Para o servidor gerar o código, envie familia (4 letras), largura_cm e gsm, `
                     + `ou mande o código pronto no formato FAMÍLIA.LARGURA.GRAMATURA.NNNN.` };
      }
      const prefixo = `${familia}.${_seg3(item.largura_cm)}.${_seg3(item.gsm)}.`;
      const prox = (map.get(prefixo) || 0) + 1;
      map.set(prefixo, prox);                         // reserva p/ não colidir no mesmo POST
      item.codigo = `${prefixo}${String(prox).padStart(4, '0')}`;
    }
  }
  return null;
}

// ── Fatia 3: completar NCM + alíquotas pela família ──────────────────────────
// Porta a lógica do front (npmNCMdaFamilia + _aliquotasPorNCM). Roda DEPOIS da
// geração de código (Fatia 2), então todo item já tem código → a família sai do
// campo familia OU do prefixo do código. NUNCA sobrescreve: só preenche o que
// falta. NUNCA rejeita: se a família não achar NCM, deixa vazio (completável no
// painel depois). Diverge do front de propósito: só preenche alíquotas se o
// bloco estiver AUSENTE ou vazio {} (respeita II=0 legítimo enviado pela Astrid).
const _soDigitos = s => String(s || '').replace(/\D/g, '');

// Família → NCM mais frequente no catálogo Omie (produtos cujo codigo começa com "FAM.").
function _ncmDaFamilia(familia, catalogo) {
  const ncms = {};
  for (const p of catalogo) {
    if (p && String(p.codigo || '').startsWith(familia + '.') && p.ncm)
      ncms[p.ncm] = (ncms[p.ncm] || 0) + 1;
  }
  return Object.entries(ncms).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

// NCM → 10 alíquotas. Compara NCM só por dígitos; exige ii>0 na FONTE. Ordem:
// catálogo Omie, depois genérico. Retorna objeto normalizado ou null.
function _aliquotasPorNCM(ncm, catalogo, genericos) {
  const alvo = _soDigitos(ncm);
  if (!alvo) return null;
  const acha = arr => (Array.isArray(arr) ? arr : []).find(p => p && _soDigitos(p.ncm) === alvo && (p.ii || 0) > 0);
  const ref = acha(catalogo) || acha(genericos);
  if (!ref) return null;
  return {
    ii:                ref.ii                || 0,
    ipi:               ref.ipi               || 0,
    pis_importacao:    ref.pis_importacao    || 0.021,
    cofins_importacao: ref.cofins_importacao || 0.1065,
    pis_venda:         ref.pis_venda         || 0.0165,
    cofins_venda:      ref.cofins_venda      || 0.076,
    icms_intra:        ref.icms_intra        || 0.14,
    icms_inter:        ref.icms_inter        || 0.04,
    reg_espec_intra:   ref.reg_espec_intra   || 0.14,
    reg_espec_inter:   ref.reg_espec_inter   || 0.015
  };
}

// Completa ncm/alíquotas faltantes nos itens. Não rejeita; muta no lugar.
function completarNcmAliquotas(processos) {
  if (!Array.isArray(processos)) return;
  const catalogo  = lerJson(CATALOGO_OMIE_FILE, []) || [];
  const genericos = lerJson(PROD_GEN_FILE, []) || [];
  for (const proc of processos) {
    if (!proc || typeof proc !== 'object' || !Array.isArray(proc.itens)) continue;
    for (const item of proc.itens) {
      if (!item || typeof item !== 'object') continue;
      const famCampo = String(item.familia || '').toUpperCase();
      const fam = RE_FAMILIA.test(famCampo) ? famCampo
                : String(item.codigo || '').slice(0, 4).toUpperCase();
      // NCM: só se ausente/vazio e a família for válida.
      if ((item.ncm == null || item.ncm === '') && RE_FAMILIA.test(fam)) {
        const ncm = _ncmDaFamilia(fam, catalogo);
        if (ncm) item.ncm = ncm;                      // achou → preenche; senão deixa vazio
      }
      // Alíquotas: só se o bloco estiver AUSENTE ou vazio {} (respeita II=0 legítimo).
      const al = item.aliquotas;
      const blocoVazio = !al || typeof al !== 'object' || Array.isArray(al) || Object.keys(al).length === 0;
      if (blocoVazio && item.ncm) {
        const novas = _aliquotasPorNCM(item.ncm, catalogo, genericos);
        if (novas) item.aliquotas = novas;            // achou → preenche; senão deixa como está
      }
    }
  }
}

// ── Diagnóstico: números de processo duplicados ──────────────────────────────
// NÃO bloqueia nada. Só varre o conjunto que será persistido e loga no console
// os numeros repetidos (mesmo numero em ids diferentes) para correção manual em
// produção. O front já usa MAX+1 (gerarNumero) e guarda de unicidade no salvar;
// este log serve para achar duplicatas que já existiam no dados.json legado.
function logNumerosDuplicados(processos) {
  if (!Array.isArray(processos)) return;
  const cont = new Map();
  for (const p of processos) {
    const num = p && p.numero ? String(p.numero).trim() : '';
    if (!num) continue;
    if (!cont.has(num)) cont.set(num, []);
    cont.get(num).push(p && p.id);
  }
  const dups = [...cont.entries()].filter(([, ids]) => ids.length > 1);
  if (dups.length) {
    console.warn('[PILAR] Números de processo DUPLICADOS no dados.json (corrigir manualmente):');
    for (const [num, ids] of dups) console.warn(`  ${num} → ids: ${ids.join(', ')}`);
  }
}

// ── Merge de PROCESSO por chaves de topo (incidentes PIL-008/010/021) ─────────
// O sync Handline (OpenClaw) gravava {id,numero,status,dados_gerais} e o merge por
// id SUBSTITUÍA o processo inteiro → itens/cambios/frete/custos sumiam. Contrato de
// escrita agora: chave AUSENTE no payload = PRESERVADA do disco; chave presente =
// substituída (sem deep merge). Save completo do front continua atualizando tudo.
// Retorna lista de motivos de suspeita (só log — o merge já evita a perda).
// Data (YYYY-MM-DD) do frete_referencia.atual, ou '' se ausente/ inválida. Usada na
// blindagem do frete: compara datas lexicograficamente (ISO) p/ não rebaixar o atual.
function _dataFRAtual(fr) {
  const d = fr && fr.atual && fr.atual.data;
  return (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) ? d : '';
}

function mesclarProcesso(existente, item) {
  const suspeitas = [];
  const nItensAntes = Array.isArray(existente.itens) ? existente.itens.length : 0;
  if (nItensAntes > 0 && !('itens' in item)) suspeitas.push('payload_sem_itens');
  else if (nItensAntes > 0 && !(Array.isArray(item.itens) && item.itens.length)) suspeitas.push('itens_zerados_no_payload');
  return { proc: { ...existente, ...item }, suspeitas };
}

// ── Log de gravações (logs/gravacoes.jsonl, gitignorado) ───────────────────────
// Uma linha JSON por escrita em fatia-array: quem (ip/UA), rota e, por id ALTERADO,
// numero + nChaves/nItens antes→depois. Objetivo: flagrar o próximo encolhimento.
const GRAV_LOG_FILE = path.join(LOG_DIR, 'gravacoes.jsonl');
function logGravacao(req, rota, antes, depois, extra) {
  try {
    const porId = arr => new Map((Array.isArray(arr) ? arr : []).map(x => [String(x && x.id), x]));
    const mA = porId(antes), mD = porId(depois);
    const n = (x, f) => (x == null ? null : f(x));
    const afetados = [...new Set([...mA.keys(), ...mD.keys()])]
      .filter(id => JSON.stringify(mA.get(id)) !== JSON.stringify(mD.get(id)))
      .map(id => {
        const a = mA.get(id), d = mD.get(id);
        return {
          id, numero: (d || a).numero,
          chaves: [n(a, x => Object.keys(x).length), n(d, x => Object.keys(x).length)],
          itens:  [n(a, x => Array.isArray(x.itens) ? x.itens.length : 0), n(d, x => Array.isArray(x.itens) ? x.itens.length : 0)],
        };
      });
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(GRAV_LOG_FILE, JSON.stringify({
      ts: new Date().toISOString(),
      ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
      ua: req.headers['user-agent'] || '',
      rota: req.method + ' ' + req.url,
      afetados, ...extra,
    }) + '\n');
  } catch {}
}

function mergeFatiaPorId(req, res, chave, label) {
  const substituir = new URLSearchParams(req.url.split('?')[1] || '').get('modo') === 'substituir';
  readBody(req).then(body => {
    const arr = Array.isArray(body) ? body
              : (body && Array.isArray(body[chave]) ? body[chave]
              : (body && typeof body === 'object' && !Array.isArray(body) && body.id != null ? [body] : null));
    if (!arr) return json(res, 400, { erro: `Esperado array de ${label}, {${chave}:[...]} ou uma ${label} única com id` });
    // Validação de código (só processos): rejeita gravação inteira se algum item
    // tiver código presente e mal formado. Antes dos dois modos → cobre merge e substituir.
    if (chave === 'pilar_processos') {
      const erroCod = validarCodigosProcessos(arr);
      if (erroCod) return json(res, 400, { erro: erroCod });
      const erroGen = gerarCodigosFaltantes(arr);    // Fatia 2: gera sufixo p/ itens sem código (muta arr)
      if (erroGen) return json(res, 400, erroGen);
      completarNcmAliquotas(arr);                    // Fatia 3: completa ncm/alíquotas faltantes (muta arr, nunca rejeita)
    }
    const dados = lerDados();
    const antes = dados[chave];
    if (substituir) {
      dados[chave] = arr;                       // escape hatch explícito
      salvarDados(dados);
      logGravacao(req, chave, antes, arr, { modo: 'substituir', n_payload: arr.length });
      if (chave === 'pilar_processos') logNumerosDuplicados(dados[chave]);
      return json(res, 200, { ok: true, modo: 'substituir', total: arr.length });
    }
    // Merge por id: cada item precisa de id estável.
    for (const item of arr) {
      if (!item || typeof item !== 'object' || item.id == null || item.id === '') {
        return json(res, 400, { erro: `Cada item de ${label} precisa de um id para o merge` });
      }
    }
    const porId = new Map(dados[chave].map(x => [String(x.id), x]));
    let atualizados = 0, adicionados = 0;
    const suspeitos = [];
    for (const item of arr) {
      const k = String(item.id);
      if (porId.has(k)) atualizados++; else adicionados++;
      if (chave === 'pilar_processos' && porId.has(k)) {
        // Processo: merge de chaves de topo (payload parcial não apaga seções).
        const { proc, suspeitas } = mesclarProcesso(porId.get(k), item);
        if (suspeitas.length) suspeitos.push({ id: k, numero: proc.numero, suspeitas });
        porId.set(k, proc);
      } else {
        porId.set(k, item);                     // demais fatias: atualiza no lugar ou adiciona
      }
    }
    dados[chave] = [...porId.values()];         // nenhum id omitido é removido
    salvarDados(dados);
    if (suspeitos.length) console.warn('[PILAR] Gravação SUSPEITA em processos (merge preservou o disco):', JSON.stringify(suspeitos));
    logGravacao(req, chave, antes, dados[chave], { modo: 'merge', n_payload: arr.length, ...(suspeitos.length ? { suspeitos } : {}) });
    if (chave === 'pilar_processos') logNumerosDuplicados(dados[chave]);
    json(res, 200, { ok: true, modo: 'merge', total: dados[chave].length, atualizados, adicionados });
  }).catch(() => json(res, 400, { erro: 'JSON inválido' }));
}

// ── IA: helpers ──────────────────────────────────────────────────────────────
// Lê o system prompt do fluxo a partir de prompts/*.md (versionados, sem segredos).
function lerPromptFluxo(fluxo) {
  const arquivo = fluxo === 'qualificacao' ? 'qualificacao.md'
                : fluxo === 'extracao'     ? 'extracao.md'
                : fluxo === 'descricao_di' ? 'descricao_di.md'
                : 'proposta.md';
  try { return fs.readFileSync(path.join(PROMPTS_DIR, arquivo), 'utf8'); }
  catch { return null; }
}

// Visão: media types de imagem aceitos pela Messages API.
const IA_MEDIA_OK = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
// Teto de base64 por request (margem do limite de 32MB da API). ~20MB de base64 ≈ ~15MB de arquivo.
const IA_TETO_BASE64 = 20 * 1024 * 1024;

// Valida o content de uma mensagem: STRING (texto puro) OU ARRAY de blocos
// {type:"text"} / {type:"image", source:{type:"base64", media_type, data}}.
// Retorna null se ok, ou uma string de erro clara.
function validarConteudoMensagem(content) {
  if (typeof content === 'string') return content.length ? null : 'content não pode ser string vazia';
  if (!Array.isArray(content) || content.length === 0)
    return 'content deve ser string ou array de blocos não-vazio';
  for (const b of content) {
    if (!b || typeof b !== 'object') return 'bloco de content inválido';
    if (b.type === 'text') {
      if (typeof b.text !== 'string' || !b.text) return 'bloco "text" exige campo "text" string não-vazio';
    } else if (b.type === 'image') {
      const s = b.source;
      if (!s || typeof s !== 'object' || s.type !== 'base64')
        return 'bloco "image" exige source.type "base64"';
      if (!IA_MEDIA_OK.includes(s.media_type))
        return `media_type inválido (use: ${IA_MEDIA_OK.join(', ')})`;
      if (typeof s.data !== 'string' || !s.data)
        return 'bloco "image" exige source.data (base64) não-vazio';
    } else {
      return `bloco type inválido: "${b.type}" (use "text" ou "image")`;
    }
  }
  return null;
}

// Soma o tamanho do base64 de todas as imagens das mensagens (para o teto).
function tamanhoBase64Total(mensagens) {
  let total = 0;
  for (const m of mensagens) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content)
      if (b && b.type === 'image' && b.source && typeof b.source.data === 'string')
        total += b.source.data.length;
  }
  return total;
}

// Rate limit simples em memória (por processo): IA_RATE_LIMIT por IA_RATE_WINDOW.
const _iaReqTimes = [];
function iaRateLimited() {
  const agora = Date.now();
  while (_iaReqTimes.length && agora - _iaReqTimes[0] > IA_RATE_WINDOW) _iaReqTimes.shift();
  if (_iaReqTimes.length >= IA_RATE_LIMIT) return true;
  _iaReqTimes.push(agora);
  return false;
}

// Guardrail determinístico (fluxo proposta): bloqueia se achar dado interno.
// Retorna o termo detectado (string) ou null se o texto estiver limpo.
function verificarGuardrail(texto) {
  const t = texto || '';
  const reTermos = /\b(fob|custo|margem|markup)/i; // erra para o lado de bloquear
  const m = t.match(reTermos);
  if (m) return m[1].toUpperCase();
  const lista = lerJson(FORNEC_BLOQ_FILE, []);
  if (Array.isArray(lista)) {
    const lower = t.toLowerCase();
    for (const nome of lista) {
      if (typeof nome === 'string' && nome.trim() && lower.includes(nome.toLowerCase().trim()))
        return nome.trim();
    }
  }
  return null;
}

// Registra custo por chamada em logs/ia-chat.log (gitignorado).
function logIA(fluxo, usage) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const linha = JSON.stringify({
      ts: new Date().toISOString(),
      fluxo,
      input_tokens:  (usage && usage.input_tokens)  || 0,
      output_tokens: (usage && usage.output_tokens) || 0,
    }) + '\n';
    fs.appendFileSync(IA_LOG_FILE, linha);
  } catch {}
}

// Chama POST https://api.anthropic.com/v1/messages (raw HTTPS, sem dependências).
// A chave vem SOMENTE de process.env.ANTHROPIC_API_KEY — nunca de arquivo.
function chamarAnthropic(systemPrompt, mensagens) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) { const e = new Error('ANTHROPIC_API_KEY ausente'); e.code = 'NO_KEY'; return reject(e); }
    const payload = JSON.stringify({
      model: IA_MODELO,
      max_tokens: IA_MAX_TOKENS,
      system: systemPrompt,
      messages: mensagens,
    });
    const opts = {
      hostname: ANTHROPIC_HOST, path: ANTHROPIC_PATH, method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    };
    const areq = https.request(opts, ares => {
      let data = '';
      ares.on('data', c => data += c);
      ares.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { return reject(new Error('Resposta inválida da API')); }
        if (ares.statusCode >= 400) {
          const e = new Error((parsed.error && parsed.error.message) || ('HTTP ' + ares.statusCode));
          e.status = ares.statusCode;
          return reject(e);
        }
        resolve(parsed);
      });
    });
    areq.on('error', reject);
    areq.write(payload);
    areq.end();
  });
}

// ── Helpers Grok (compartilhados entre o REST /api/grok/briefing e o MCP) ─────
// Auth: 'disabled' (sem GROK_API_TOKEN no ambiente), 'ok' ou 'bad'. Aceita o token
// por "Authorization: Bearer <token>" ou pelo header "X-Grok-Token".
function grokAuthStatus(req) {
  const GROK_TOKEN = process.env.GROK_API_TOKEN;
  if (!GROK_TOKEN) return 'disabled';
  const auth   = req.headers['authorization'] || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.headers['x-grok-token'] || '');
  return bearer === GROK_TOKEN ? 'ok' : 'bad';
}
// Briefing operacional dos processos ATIVOS — SEM custos/FOB/margens/impostos/câmbios.
function montarBriefingGrok() {
  const relogioSP = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).format(new Date());
  const geradoEm = relogioSP.replace(' ', 'T') + '-03:00';
  const ativos = lerDados().pilar_processos.filter(p => p.status === 'ativo');
  const processos = ativos.map(proc => {
    const g = proc.dados_gerais || {};
    const produtos = [];
    (proc.itens || []).forEach(it => {
      const d = String(it.descricao || '').trim().slice(0, 80);
      if (d && !produtos.includes(d)) produtos.push(d);
    });
    return {
      processo:   proc.numero,
      status:     proc.status,
      cliente:    g.cliente     || null,
      fornecedor: g.fornecedor  || null,
      pais:       g.pais         || null,
      produtos,
      datas: {
        embarque:        g.prev_embarque        || null,
        chegada_porto:   g.prev_chegada_porto   || null,
        chegada_cliente: g.prev_chegada_cliente || null,
      },
    };
  });
  return { geradoEm, processosAtivos: ativos.length, processos };
}

// ── Escrita Grok (Fase 2) — append-only, tudo nasce "pendente" ────────────────
// Token de ESCRITA separado do de leitura: pode-se revogar a escrita (remover
// GROK_WRITE_TOKEN) sem afetar a leitura. 'disabled' se a var não existe.
function grokWriteAuthStatus(req) {
  const T = process.env.GROK_WRITE_TOKEN;
  if (!T) return 'disabled';
  const auth   = req.headers['authorization'] || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.headers['x-grok-token'] || '');
  return bearer === T ? 'ok' : 'bad';
}
// Rate limit em memória (janela deslizante). true = pode gravar; false = estourou.
function grokRateOk() {
  const agora = Date.now();
  _grokWriteHits = _grokWriteHits.filter(t => agora - t < GROK_WRITE_WINDOW);
  if (_grokWriteHits.length >= GROK_WRITE_LIMIT) return false;
  _grokWriteHits.push(agora);
  return true;
}
function _grokId(pref) { return pref + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

// Acrescenta uma NOTA DE PESQUISA pendente a um processo (append em notas_grok[]).
// Por construção não toca nenhum outro campo do processo.
function grokAppendNota(numero, texto, req) {
  const num = String(numero == null ? '' : numero).trim();
  const txt = String(texto  == null ? '' : texto ).trim();
  if (!num) return { erro: 'Informe o número do processo (ex.: PIL-009-2026).' };
  if (!txt) return { erro: 'Texto da nota vazio.' };
  if (txt.length > GROK_NOTA_MAX) return { erro: `Nota longa demais (máx. ${GROK_NOTA_MAX} caracteres).` };
  const dados = lerDados();
  const proc  = dados.pilar_processos.find(p => String(p.numero) === num);
  if (!proc) return { erro: `Processo ${num} não encontrado.` };
  if (!Array.isArray(proc.notas_grok)) proc.notas_grok = [];
  const nota = { id: _grokId('nota'), texto: txt, fonte: 'grok', status: 'pendente', criado_em: new Date().toISOString() };
  const antes = JSON.parse(JSON.stringify(dados.pilar_processos));
  proc.notas_grok.push(nota);
  proc.atualizado_em = new Date().toISOString();
  salvarDados(dados);
  logGravacao(req, 'pilar_processos', antes, dados.pilar_processos, { modo: 'grok_nota', processo: num });
  return { ok: true, nota_id: nota.id, processo: num, status: 'pendente' };
}
// Abre uma DEMANDA pendente (fatia pilar_demandas), sempre fonte=grok, status=pendente.
function grokAbrirDemanda(params, req) {
  const t = String(params && params.titulo    != null ? params.titulo    : '').trim();
  const d = String(params && params.descricao != null ? params.descricao : '').trim();
  const c = params && params.cliente ? String(params.cliente).trim().slice(0, 120) : null;
  if (!t) return { erro: 'Informe um título para a demanda.' };
  if (d.length > GROK_DEMANDA_MAX) return { erro: `Descrição longa demais (máx. ${GROK_DEMANDA_MAX} caracteres).` };
  const dados = lerDados();
  if (!Array.isArray(dados.pilar_demandas)) dados.pilar_demandas = [];
  const dem = { id: _grokId('dem'), titulo: t.slice(0, 200), descricao: d, cliente: c,
                fonte: 'grok', status: 'pendente', criado_em: new Date().toISOString() };
  const antes = JSON.parse(JSON.stringify(dados.pilar_demandas));
  dados.pilar_demandas.push(dem);
  salvarDados(dados);
  logGravacao(req, 'pilar_demandas', antes, dados.pilar_demandas, { modo: 'grok_demanda' });
  return { ok: true, demanda_id: dem.id, status: 'pendente' };
}

// Normaliza data de baixa p/ aaaa-mm-dd (aceita aaaa-mm-dd ou dd/mm/aaaa; vazio = hoje).
function _normBaixaData(s) {
  s = String(s == null ? '' : s).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return new Date().toISOString().slice(0, 10);
}
// Registra uma BAIXA (pagamento parcial do cliente) PENDENTE num processo. Entra em
// proc.baixas_pendentes[] como fonte=grok/status=pendente e só vira baixa de verdade
// após o humano aprovar no painel (onde escolhe a qual recebimento anexar). Não toca
// recebimentos nem nenhum outro campo até a aprovação.
function grokRegistrarBaixa(params, req) {
  const num   = String(params && params.processo != null ? params.processo : '').trim();
  const valor = Number(params && params.valor);
  const data  = _normBaixaData(params && params.data);
  const obs   = params && params.observacao ? String(params.observacao).trim().slice(0, 200) : '';
  if (!num)            return { erro: 'Informe o número do processo (ex.: PIL-009-2026).' };
  if (!(valor > 0))    return { erro: 'Informe um valor de baixa maior que zero (em R$).' };
  const dados = lerDados();
  const proc  = dados.pilar_processos.find(p => String(p.numero) === num);
  if (!proc) return { erro: `Processo ${num} não encontrado.` };
  if (!Array.isArray(proc.baixas_pendentes)) proc.baixas_pendentes = [];
  const bx = { id: _grokId('bx'), valor: Math.round(valor * 100) / 100, data, observacao: obs,
               fonte: 'grok', status: 'pendente', criado_em: new Date().toISOString() };
  const antes = JSON.parse(JSON.stringify(dados.pilar_processos));
  proc.baixas_pendentes.push(bx);
  proc.atualizado_em = new Date().toISOString();
  salvarDados(dados);
  logGravacao(req, 'pilar_processos', antes, dados.pilar_processos, { modo: 'grok_baixa', processo: num });
  return { ok: true, baixa_id: bx.id, processo: num, valor: bx.valor, data: bx.data, status: 'pendente' };
}

// ── Conciliação Omie (Fase A) ────────────────────────────────────────────────
// Puxa do Omie os pagamentos REALIZADOS de clientes e casa com os processos do
// painel pelo PROJETO (o projeto do Omie é o número PIL-xxx). Fonte das baixas:
// ListarMovimentos (extrato) — é o único lugar com data+valor de cada pagamento
// (o detalhe do título vem sem baixas). Casamento: título → codigo_projeto →
// nome do projeto (PIL-xxx) → processo. Tudo em cache curto (Omie tem rate limit).
const _sleep = ms => new Promise(r => setTimeout(r, ms));
function _omieReq(pathApi, call, param) {
  return new Promise((resolve, reject) => {
    const cfg = lerConfig();
    if (!cfg.omie_app_key || !cfg.omie_app_secret) return reject(new Error('Credenciais Omie não configuradas.'));
    const payload = JSON.stringify({ call, app_key: cfg.omie_app_key, app_secret: cfg.omie_app_secret, param });
    const opts = { hostname: OMIE_HOST, path: pathApi, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } };
    const r = https.request(opts, rs => {
      let d = ''; rs.on('data', c => d += c);
      rs.on('end', () => {
        let j; try { j = JSON.parse(d); } catch { return reject(new Error('Resposta Omie inválida.')); }
        if (j && j.faultstring) { const e = new Error('Omie: ' + j.faultstring); e.fault = j.faultstring; return reject(e); }
        resolve(j);
      });
    });
    r.on('error', reject);
    r.setTimeout(25000, () => r.destroy(new Error('Timeout na API do Omie.')));
    r.write(payload); r.end();
  });
}
// Retry com backoff no limite de requisições do Omie ("Too many requests").
async function omieChamar(pathApi, call, param) {
  const esperas = [1500, 3000, 6000, 9000];
  for (let i = 0; ; i++) {
    try { return await _omieReq(pathApi, call, param); }
    catch (e) {
      const limite = e && e.fault && /too many requests/i.test(e.fault);
      if (limite && i < esperas.length) { await _sleep(esperas[i]); continue; }
      throw e;
    }
  }
}
const _omieCache = {};
function _omieCacheGet(k, ttl) { const e = _omieCache[k]; return (e && Date.now() - e.ts < ttl) ? e.data : null; }
function _omieCacheSet(k, data) { _omieCache[k] = { data, ts: Date.now() }; return data; }
// "dd/mm/aaaa" → "aaaa-mm-dd" (vazio se não casar).
function _omieDataISO(s) {
  const m = String(s || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}
// Pager genérico SEQUENCIAL (Omie dispara "Too many requests" com concorrência).
// Pequena pausa entre páginas; roda em 2º plano, então latência não é problema.
async function _omiePaginar(pathApi, call, baseParam, keys, maxPag) {
  const { pag, reg, list, tot } = keys;
  let out = [], pagina = 1, totPag = 1;
  do {
    const r = await omieChamar(pathApi, call, [Object.assign({}, baseParam, { [pag]: pagina, [reg]: 500 })]);
    out = out.concat(r[list] || []);
    totPag = Math.min(Number(r[tot]) || 1, maxPag);
    pagina++;
    if (pagina <= totPag) await _sleep(250);
  } while (pagina <= totPag);
  return out;
}
async function omieProjetosMap() {
  const c = _omieCacheGet('projetos', 600000); if (c) return c;
  const arr = await _omiePaginar('/api/v1/geral/projetos/', 'ListarProjetos', {},
    { pag: 'pagina', reg: 'registros_por_pagina', list: 'cadastro', tot: 'total_de_paginas' }, 10);
  const byCod = {}, byNome = {};
  arr.forEach(p => { if (p && p.codigo) { byCod[p.codigo] = p.nome || ''; if (p.nome) byNome[String(p.nome).toUpperCase()] = p.codigo; } });
  return _omieCacheSet('projetos', { byCod, byNome });
}
async function omieClientesMap() {
  const c = _omieCacheGet('clientes', 600000); if (c) return c;
  const arr = await _omiePaginar('/api/v1/geral/clientes/', 'ListarClientes', { apenas_importado_api: 'N' },
    { pag: 'pagina', reg: 'registros_por_pagina', list: 'clientes_cadastro', tot: 'total_de_paginas' }, 20);
  const map = {};
  arr.forEach(c2 => { if (c2 && c2.codigo_cliente_omie) map[c2.codigo_cliente_omie] = c2.nome_fantasia || c2.razao_social || ('#' + c2.codigo_cliente_omie); });
  return _omieCacheSet('clientes', map);
}
async function omieContasReceber() {
  const c = _omieCacheGet('cr', 180000); if (c) return c;
  const arr = await _omiePaginar('/api/v1/financas/contareceber/', 'ListarContasReceber', { apenas_importado_api: 'N' },
    { pag: 'pagina', reg: 'registros_por_pagina', list: 'conta_receber_cadastro', tot: 'total_de_paginas' }, 30);
  return _omieCacheSet('cr', arr);
}
async function omieMovimentos() {
  const c = _omieCacheGet('mov', 180000); if (c) return c;
  const arr = await _omiePaginar('/api/v1/financas/mf/', 'ListarMovimentos', {},
    { pag: 'nPagina', reg: 'nRegPorPagina', list: 'movimentos', tot: 'nTotPaginas' }, 80);
  return _omieCacheSet('mov', arr);
}
// Monta a conciliação: por processo ATIVO, os pagamentos de cliente realizados no Omie.
async function montarConciliacaoOmie() {
  const proj = await omieProjetosMap();
  const dados = lerDados();
  const ativos = dados.pilar_processos.filter(p => { const s = (p && p.status) || 'ativo'; return s !== 'finalizado' && s !== 'concluido'; });
  const pilSet = new Set(ativos.map(p => String(p.numero).toUpperCase()));
  const projCodAtivos = new Set();
  Object.keys(proj.byCod).forEach(cod => { if (pilSet.has(String(proj.byCod[cod]).toUpperCase())) projCodAtivos.add(Number(cod)); });

  const [cr, clientes] = await Promise.all([omieContasReceber(), omieClientesMap()]);
  const titMap = {};
  cr.forEach(t => {
    if (t && projCodAtivos.has(Number(t.codigo_projeto))) {
      titMap[t.codigo_lancamento_omie] = {
        pil: proj.byCod[t.codigo_projeto], nCodTitulo: t.codigo_lancamento_omie,
        cliente: clientes[t.codigo_cliente_fornecedor] || ('#' + t.codigo_cliente_fornecedor),
        valorTitulo: t.valor_documento, parcela: t.numero_parcela, status: t.status_titulo, venc: _omieDataISO(t.data_vencimento),
      };
    }
  });
  const titSet = new Set(Object.keys(titMap).map(Number));

  const mov = await omieMovimentos();
  const baixas = [];
  mov.forEach(m => {
    const d = (m && m.detalhes) || {}, r = (m && m.resumo) || {};
    if (d.cNatureza === 'R' && titSet.has(Number(d.nCodTitulo)) && (Number(r.nValPago) || 0) > 0) {
      const t = titMap[d.nCodTitulo];
      baixas.push({ pil: t.pil, nCodTitulo: Number(d.nCodTitulo), cliente: t.cliente,
        parcela: d.cNumParcela || t.parcela, valor_pago: Number(r.nValPago) || 0,
        saldo: Number(r.nValAberto) || 0, data: _omieDataISO(d.dDtPagamento),
        valor_titulo: Number(d.nValorTitulo) || t.valorTitulo,
        omie_ref: `${d.nCodTitulo}|${_omieDataISO(d.dDtPagamento)}|${Number(r.nValPago) || 0}` });
    }
  });

  const por = {};
  Object.keys(titMap).forEach(k => { const t = titMap[k]; (por[t.pil] = por[t.pil] || { titulos: [], baixas: [] }).titulos.push(t); });
  baixas.forEach(b => { (por[b.pil] = por[b.pil] || { titulos: [], baixas: [] }).baixas.push(b); });

  return { gerado_em: new Date().toISOString(), projetos_pil: Object.keys(proj.byNome).length,
    processos_ativos: pilSet.size, titulos: Object.keys(titMap).length, baixas: baixas.length, por_processo: por };
}
// Estado da conciliação em SEGUNDO PLANO: o cálculo (varrer o extrato do Omie) é lento,
// então nunca roda dentro do request (evita 504 do nginx). O endpoint dispara o refresh
// e serve o último resultado pronto; o painel faz polling enquanto estiver 'calculando'.
const _concState = { data: null, ts: 0, computing: false, erro: null };
const CONC_TTL = 180000;  // 3 min
function _concRefresh() {
  if (_concState.computing) return;
  _concState.computing = true;
  montarConciliacaoOmie()
    .then(d => { _concState.data = d; _concState.ts = Date.now(); _concState.erro = null; })
    .catch(e => { _concState.erro = e.message || 'Falha ao consultar o Omie.'; })
    .finally(() => { _concState.computing = false; });
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'OPTIONS') {
    cors(res); res.writeHead(204); res.end(); return;
  }

  // ── Proxy Omie ─────────────────────────────────────────────────────────────
  if (req.method === 'POST' && url === '/omie') {
    readBody(req).then(parsed => {
      const cfg = lerConfig();
      if (!cfg.omie_app_key || !cfg.omie_app_secret)
        return json(res, 500, { erro: 'Credenciais não configuradas em pilar-config.json' });

      const payload = JSON.stringify({
        call:       parsed.call,
        app_key:    cfg.omie_app_key,
        app_secret: cfg.omie_app_secret,
        param:      parsed.params
      });

      const opts = {
        hostname: OMIE_HOST, path: OMIE_PATH, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
      };
      const omieReq = https.request(opts, omieRes => {
        let data = '';
        omieRes.on('data', chunk => data += chunk);
        omieRes.on('end', () => {
          cors(res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(data);
        });
      });
      omieReq.on('error', err => json(res, 502, { erro: err.message }));
      omieReq.write(payload);
      omieReq.end();
    }).catch(() => json(res, 400, { erro: 'Body JSON inválido' }));
    return;
  }

  // ── GET /api/omie/conciliacao ───────────────────────────────────────────────
  // Pagamentos de cliente REALIZADOS no Omie, casados por projeto (PIL-xxx) aos
  // processos ativos. Read-only. ?nocache=1 ignora o cache em memória.
  if (req.method === 'GET' && url === '/api/omie/conciliacao') {
    const cfg = lerConfig();
    if (!cfg.omie_app_key || !cfg.omie_app_secret)
      return json(res, 503, { erro: 'Credenciais Omie não configuradas em pilar-config.json.' });
    if (/[?&]nocache=1/.test(req.url)) { delete _omieCache.cr; delete _omieCache.mov; _concState.ts = 0; }
    const fresco = _concState.data && (Date.now() - _concState.ts < CONC_TTL);
    if (fresco) return json(res, 200, _concState.data);
    // Precisa (re)calcular: dispara em 2º plano e responde já.
    _concRefresh();
    if (_concState.data) return json(res, 200, Object.assign({ stale: true }, _concState.data));
    if (_concState.erro) return json(res, 200, { status: 'erro', erro: _concState.erro });
    return json(res, 200, { status: 'calculando' });
  }

  // ── GET /api/dados ─────────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/dados') {
    json(res, 200, lerJson(DADOS_FILE, {}));
    return;
  }

  // ── POST /api/dados ────────────────────────────────────────────────────────
  // BLINDADO (Fase 5, item 0) — antes sobrescrevia o dados.json INTEIRO, então
  // quem esquecesse uma chave (pilar_simulacoes, pilar_demandas…) a apagava
  // silenciosamente: a causa-raiz do R1. Agora faz MERGE DEFENSIVO:
  //   • parte do dados.json atual (lerDados) e só substitui as chaves PRESENTES
  //     no payload; chave AUSENTE no payload → a do disco é PRESERVADA;
  //   • grava de forma ATÔMICA (.tmp + rename, via salvarDados);
  //   • VALIDA a estrutura e rejeita payload malformado SEM tocar no arquivo.
  // Assim, mesmo um chamador que esqueça uma chave (ex.: a Astrid, antes de ser
  // reapontada para as rotas de merge) nunca mais apaga as demais fatias.
  const DADOS_CHAVES_ACEITAS = new Set(['pilar_processos', 'pilar_config', 'pilar_descricoes_di',
                                        'pilar_demandas', 'pilar_simulacoes']);
  if (req.method === 'POST' && url === '/api/dados') {
    readBody(req).then(data => {
      // Estrutura: precisa ser objeto simples (não array, null ou primitivo).
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return json(res, 400, { erro: 'Esperado objeto com as chaves do dados.json' });
      }
      // SÓ CHAVES CONHECIDAS: chave desconhecida no payload é DESCARTADA (não suja a
      // raiz do dados.json — ex.: um processo solto mandado aqui por engano).
      const ignoradas = Object.keys(data).filter(k => !DADOS_CHAVES_ACEITAS.has(k));
      for (const k of ignoradas) delete data[k];
      if (ignoradas.length) console.warn('[POST /api/dados] chaves desconhecidas ignoradas:', ignoradas.join(', '));
      // Tipos das chaves conhecidas, quando presentes (não corromper o store).
      for (const k of ['pilar_processos', 'pilar_demandas', 'pilar_simulacoes']) {
        if (k in data && !Array.isArray(data[k])) {
          return json(res, 400, { erro: `${k} deve ser um array` });
        }
      }
      for (const k of ['pilar_config', 'pilar_descricoes_di']) {
        if (k in data && (typeof data[k] !== 'object' || data[k] === null || Array.isArray(data[k]))) {
          return json(res, 400, { erro: `${k} deve ser um objeto` });
        }
      }
      // Validação de código dos processos (se presentes): rejeita ANTES de escrever.
      if ('pilar_processos' in data) {
        const erroCod = validarCodigosProcessos(data.pilar_processos);
        if (erroCod) return json(res, 400, { erro: erroCod });
        const erroGen = gerarCodigosFaltantes(data.pilar_processos);  // Fatia 2 (muta data.pilar_processos)
        if (erroGen) return json(res, 400, erroGen);
        completarNcmAliquotas(data.pilar_processos);                  // Fatia 3 (muta, nunca rejeita)
      }
      // Merge defensivo: base = disco; só as chaves enviadas sobrescrevem.
      const disco  = lerDados();
      const antes  = disco.pilar_processos;
      if ('pilar_processos' in data) {
        // Mesma proteção do POST /api/processos: processo já existente recebe merge de
        // chaves de topo (objeto parcial não encolhe). O array segue o payload (replace).
        const porId = new Map(antes.map(p => [String(p.id), p]));
        data.pilar_processos = data.pilar_processos.map(p =>
          (p && porId.has(String(p.id))) ? mesclarProcesso(porId.get(String(p.id)), p).proc : p);
      }
      // pilar_config: merge por SUB-CHAVE (1 nível). Um gravador parcial (ex.: Astrid
      // mandando só { frete_referencia }) não apaga defaults/empresa/omie, e o painel
      // salvando defaults não apaga o frete. Cada sub-chave enviada substitui a do disco
      // inteira (frete_referencia vai completo → Apagar do histórico continua valendo).
      // pilar_descricoes_di NÃO entra aqui: o painel EXCLUI códigos (diDeletar) e o
      // merge os ressuscitaria — segue replace (o painel sempre manda o banco completo).
      if ('pilar_config' in data) {
        const cfgDisco = (disco.pilar_config && typeof disco.pilar_config === 'object' && !Array.isArray(disco.pilar_config))
          ? disco.pilar_config : {};
        const cfgNovo = { ...(data.pilar_config && typeof data.pilar_config === 'object' ? data.pilar_config : {}) };
        // BLINDAGEM do frete de referência: um gravador defasado (Astrid/sync automático com
        // cache antigo) não pode REBAIXAR o 'atual'. Só aceita o frete_referencia recebido se a
        // data do 'atual' for >= à do disco; se for mais antiga (ou sem data válida) e o disco
        // tiver uma data, preserva o do disco inteiro. Atualização legítima (data igual/mais
        // nova) substitui normal → Apagar do histórico e correção same-day continuam valendo.
        if ('frete_referencia' in cfgNovo) {
          const dDisco = _dataFRAtual(cfgDisco.frete_referencia);
          const dNovo  = _dataFRAtual(cfgNovo.frete_referencia);
          if (dDisco && (!dNovo || dNovo < dDisco)) {
            cfgNovo.frete_referencia = cfgDisco.frete_referencia;
            console.warn('[api/dados] frete_referencia recebido (' + (dNovo || 'sem data') +
                         ') mais antigo que o do disco (' + dDisco + ') — preservado o do disco.');
          }
        }
        data.pilar_config = { ...cfgDisco, ...cfgNovo };
      }
      const merged = Object.assign({}, disco, data);
      salvarDados(merged);   // escrita atômica (.tmp + rename)
      if ('pilar_processos' in data)
        logGravacao(req, 'pilar_processos', antes, merged.pilar_processos, { modo: 'dados', n_payload: data.pilar_processos.length });
      json(res, 200, { ok: true });
    }).catch(() => json(res, 400, { erro: 'JSON inválido' }));
    return;
  }

  // ── GET /api/produtos-genericos ────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/produtos-genericos') {
    json(res, 200, lerJson(PROD_GEN_FILE, []));
    return;
  }
  // ── POST /api/produtos-genericos ───────────────────────────────────────────
  // MERGE POR NOME (default): upsert por nome de produto (normalizado), NUNCA
  // remove o que foi omitido. Remoção só pelo DELETE /api/produtos-genericos/:nome.
  // ?modo=substituir = replace total explícito, COM GUARDA: se a operação removeria
  // >=20 produtos e não vier ?confirmar_reducao=true → 409 e arquivo intacto.
  if (req.method === 'POST' && url === '/api/produtos-genericos') {
    const q          = new URLSearchParams(req.url.split('?')[1] || '');
    const substituir = q.get('modo') === 'substituir';
    const confirmarReducao = q.get('confirmar_reducao') === 'true';
    const nomeKey = p => String((p && p.produto) || '').trim().toLowerCase();
    readBody(req).then(data => {
      if (!Array.isArray(data)) return json(res, 400, { erro: 'Esperado array de produtos' });
      const atual = lerJson(PROD_GEN_FILE, []);

      if (substituir) {
        // Replace total explícito — guarda contra encolhimento brusco.
        const novosNomes = new Set(data.map(nomeKey));
        const removeria  = atual.filter(p => !novosNomes.has(nomeKey(p))).length;
        if (removeria >= 20 && !confirmarReducao) {
          return json(res, 409, { erro: `Operação removeria ${removeria} produtos do catálogo. `
            + `Para confirmar a substituição, reenvie com ?confirmar_reducao=true.`, removeria });
        }
        gravarAtomico(PROD_GEN_FILE, data);
        return json(res, 200, { ok: true, modo: 'substituir', total: data.length, removidos: removeria });
      }

      // Merge por nome: cada produto precisa de nome para servir de chave.
      for (const p of data) {
        if (!nomeKey(p)) return json(res, 400, { erro: 'Cada produto precisa do campo "produto" (nome) para o merge' });
      }
      const porNome = new Map(atual.map(p => [nomeKey(p), p]));
      let atualizados = 0, adicionados = 0;
      for (const p of data) {
        const k = nomeKey(p);
        if (porNome.has(k)) atualizados++; else adicionados++;
        porNome.set(k, p);                        // atualiza no lugar ou adiciona
      }
      const merged = [...porNome.values()];        // nenhum nome omitido é removido
      gravarAtomico(PROD_GEN_FILE, merged);
      json(res, 200, { ok: true, modo: 'merge', total: merged.length, atualizados, adicionados });
    }).catch(() => json(res, 400, { erro: 'JSON inválido' }));
    return;
  }
  // ── DELETE /api/produtos-genericos/:nome ──── remoção explícita de 1 produto ──
  // Único caminho que remove produtos. Casa por nome normalizado (trim+lowercase).
  if (req.method === 'DELETE' && url.startsWith('/api/produtos-genericos/')) {
    const nome  = decodeURIComponent(url.slice('/api/produtos-genericos/'.length)).trim().toLowerCase();
    const atual = lerJson(PROD_GEN_FILE, []);
    const antes = atual.length;
    const restante = atual.filter(p => String((p && p.produto) || '').trim().toLowerCase() !== nome);
    gravarAtomico(PROD_GEN_FILE, restante);
    json(res, 200, { ok: true, removidos: antes - restante.length, total: restante.length });
    return;
  }

  // ── GET /api/catalogo-omie ─────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/catalogo-omie') {
    json(res, 200, lerJson(CATALOGO_OMIE_FILE, []));
    return;
  }
  // ── POST /api/catalogo-omie ────────────────────────────────────────────────
  if (req.method === 'POST' && url === '/api/catalogo-omie') {
    readBody(req).then(data => {
      if (!Array.isArray(data)) return json(res, 400, { erro: 'Esperado array de produtos' });
      gravarAtomico(CATALOGO_OMIE_FILE, data);
      json(res, 200, { ok: true, total: data.length });
    }).catch(() => json(res, 400, { erro: 'JSON inválido' }));
    return;
  }

  // ── GET /api/fornecedores ──────────────────────────────────────────────────
  // Cadastro de fornecedores (Fatia 1). Espelha catalogo-omie: arquivo próprio
  // gitignorado, array reenviado inteiro a cada save. Cada item:
  //   { nome, endereco, dados_bancarios, pais_origem }  (endereco/dados = texto livre)
  if (req.method === 'GET' && url === '/api/fornecedores') {
    json(res, 200, lerJson(FORNECEDORES_FILE, []));
    return;
  }
  // ── POST /api/fornecedores ─────────────────────────────────────────────────
  if (req.method === 'POST' && url === '/api/fornecedores') {
    readBody(req).then(data => {
      if (!Array.isArray(data)) return json(res, 400, { erro: 'Esperado array de fornecedores' });
      gravarAtomico(FORNECEDORES_FILE, data);
      json(res, 200, { ok: true, total: data.length });
    }).catch(() => json(res, 400, { erro: 'JSON inválido' }));
    return;
  }

  // ── GET /api/cambios ───────────────────────────────────────────────────────
  // Histórico de memorandos de fechamento de câmbio (Fatia 2B). Arquivo próprio
  // gitignorado. APPEND-ONLY: o POST recebe UM registro e faz push (nunca
  // sobrescreve o histórico) — difere do fornecedores/catalogo de propósito,
  // pra proteger a rastreabilidade. Cada registro é auto-suficiente p/ regenerar
  // o PDF na 2C (processo, parcela_id, exportador, itens_cambio, total, modalidade).
  if (req.method === 'GET' && url === '/api/cambios') {
    json(res, 200, lerJson(CAMBIOS_FILE, []));
    return;
  }
  // ── POST /api/cambios ──── anexa UM registro (append-only) ──────────────────
  if (req.method === 'POST' && url === '/api/cambios') {
    readBody(req).then(data => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return json(res, 400, { erro: 'Esperado um registro (objeto) de memorando de câmbio' });
      }
      const lista = lerJson(CAMBIOS_FILE, []);
      const base  = Array.isArray(lista) ? lista : [];
      // Carimbo de segurança: garante id e criado_em mesmo se o cliente não mandar.
      if (data.id == null) data.id = Date.now();
      if (!data.criado_em) data.criado_em = new Date().toISOString();
      base.push(data);                       // APPEND — nunca sobrescreve
      gravarAtomico(CAMBIOS_FILE, base);
      json(res, 200, { ok: true, total: base.length, id: data.id });
    }).catch(() => json(res, 400, { erro: 'JSON inválido' }));
    return;
  }

  // ── GET /api/produtos ──── alias READ-ONLY do catálogo genérico (compat) ────
  if (req.method === 'GET' && url === '/api/produtos') {
    json(res, 200, lerJson(PROD_GEN_FILE, []));
    return;
  }
  // ── POST /api/produtos ──── descontinuado (use as rotas separadas) ──────────
  if (req.method === 'POST' && url === '/api/produtos') {
    return json(res, 410, { erro: 'Rota descontinuada. Use /api/produtos-genericos ou /api/catalogo-omie.' });
  }

  // ── GET /api/processos ─────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/processos') {
    json(res, 200, lerDados().pilar_processos);
    return;
  }

  // ── POST /api/processos ────────────────────────────────────────────────────
  // MERGE POR ID (default): atualiza/adiciona por id, nunca remove o omitido.
  // Uniformiza com simulações/demandas — protege a criação de processos pela
  // Astrid (payload parcial não apaga mais os demais). Mesmo helper, sem duplicar.
  // ?modo=substituir = substituição total explícita. Deleção: DELETE /api/processos/:id.
  if (req.method === 'POST' && url === '/api/processos') {
    mergeFatiaPorId(req, res, 'pilar_processos', 'processos');
    return;
  }

  // ── GET /api/processos/:id ─────────────────────────────────────────────────
  if (req.method === 'GET' && url.startsWith('/api/processos/')) {
    const id   = decodeURIComponent(url.slice('/api/processos/'.length));
    const proc = lerDados().pilar_processos.find(p => String(p.id) === id);
    if (!proc) return json(res, 404, { erro: 'Processo não encontrado' });
    json(res, 200, proc);
    return;
  }

  // ── DELETE /api/processos/:id ──────────────────────────────────────────────
  if (req.method === 'DELETE' && url.startsWith('/api/processos/')) {
    const id    = decodeURIComponent(url.slice('/api/processos/'.length));
    const dados = lerDados();
    const lista = dados.pilar_processos;
    const antes = lista.length;
    dados.pilar_processos = lista.filter(p => String(p.id) !== id);
    salvarDados(dados);
    logGravacao(req, 'pilar_processos', lista, dados.pilar_processos, { modo: 'delete' });
    json(res, 200, { ok: true, removidos: antes - dados.pilar_processos.length });
    return;
  }

  // ── GET /api/demandas ──────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/demandas') {
    json(res, 200, lerDados().pilar_demandas);
    return;
  }

  // ── POST /api/demandas ─────────────────────────────────────────────────────
  // MERGE POR ID (default): atualiza/adiciona por id, nunca remove o omitido.
  // ?modo=substituir = substituição total explícita. Deleção: DELETE /api/demandas/:id.
  if (req.method === 'POST' && url === '/api/demandas') {
    mergeFatiaPorId(req, res, 'pilar_demandas', 'demandas');
    return;
  }

  // ── DELETE /api/demandas/:id ───────────────────────────────────────────────
  if (req.method === 'DELETE' && url.startsWith('/api/demandas/')) {
    const id    = decodeURIComponent(url.slice('/api/demandas/'.length));
    const dados = lerDados();
    const lista = dados.pilar_demandas;
    const antes = lista.length;
    dados.pilar_demandas = lista.filter(d => String(d.id) !== id);
    salvarDados(dados);
    logGravacao(req, 'pilar_demandas', lista, dados.pilar_demandas, { modo: 'delete' });
    json(res, 200, { ok: true, removidos: antes - dados.pilar_demandas.length });
    return;
  }

  // ── GET /api/simulacoes ────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/simulacoes') {
    json(res, 200, lerDados().pilar_simulacoes);
    return;
  }

  // ── POST /api/simulacoes ───────────────────────────────────────────────────
  // MERGE POR ID (default): atualiza/adiciona por id, nunca remove o omitido.
  // Corrige o overwrite que apagou 20 de 24 simulações ao receber lista parcial.
  // ?modo=substituir = substituição total explícita. Deleção: DELETE /api/simulacoes/:id.
  if (req.method === 'POST' && url === '/api/simulacoes') {
    mergeFatiaPorId(req, res, 'pilar_simulacoes', 'simulações');
    return;
  }

  // ── DELETE /api/simulacoes/:id ─────────────────────────────────────────────
  if (req.method === 'DELETE' && url.startsWith('/api/simulacoes/')) {
    const id    = decodeURIComponent(url.slice('/api/simulacoes/'.length));
    const dados = lerDados();
    const lista = dados.pilar_simulacoes;
    const antes = lista.length;
    dados.pilar_simulacoes = lista.filter(s => String(s.id) !== id);
    salvarDados(dados);
    logGravacao(req, 'pilar_simulacoes', lista, dados.pilar_simulacoes, { modo: 'delete' });
    json(res, 200, { ok: true, removidos: antes - dados.pilar_simulacoes.length });
    return;
  }

  // ── GET /api/banco-di ──────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/banco-di') {
    json(res, 200, lerJson(BANCODI_FILE, []));
    return;
  }

  // ── POST /api/etiquetas ──────────────────────────────────────────────────
  // Recebe { processo: {...}, logoPath } e devolve o .xlsx gerado pelo Python.
  if (req.method === 'POST' && url === '/api/etiquetas') {
    readBody(req).then(data => {
      const py = spawn('python3', [path.join(ROOT, 'gerar_etiquetas.py')]);
      const chunks = [];
      let errBuf = '';
      py.stdout.on('data', c => chunks.push(c));
      py.stderr.on('data', c => { errBuf += c; });
      py.on('error', err =>
        json(res, 500, { erro: 'Falha ao executar python3: ' + err.message }));
      py.on('close', code => {
        if (code !== 0)
          return json(res, 500, { erro: 'gerar_etiquetas.py falhou', detalhe: errBuf.trim() });
        const buf = Buffer.concat(chunks);
        const numero = (data && data.processo && data.processo.numero) || 'PROCESSO';
        cors(res);
        res.writeHead(200, {
          'Content-Type': MIME['.xlsx'],
          'Content-Disposition': `attachment; filename="ETIQUETAS_${numero}.xlsx"`,
          'Content-Length': buf.length
        });
        res.end(buf);
      });
      py.stdin.write(JSON.stringify(data || {}));
      py.stdin.end();
    }).catch(() => json(res, 400, { erro: 'Body JSON inválido' }));
    return;
  }

  // ── POST /api/proposta ─────────────────────────────────────────────────────
  // Recebe os campos da proposta e devolve o .docx gerado por gerar_proposta.py.
  if (req.method === 'POST' && url === '/api/proposta') {
    readBody(req).then(data => {
      const py = spawn('python3', [path.join(ROOT, 'gerar_proposta.py')]);
      const chunks = [];
      let errBuf = '';
      py.stdout.on('data', c => chunks.push(c));
      py.stderr.on('data', c => { errBuf += c; });
      py.on('error', err =>
        json(res, 500, { erro: 'Falha ao executar python3: ' + err.message }));
      py.on('close', code => {
        if (code !== 0)
          return json(res, 500, { erro: 'gerar_proposta.py falhou', detalhe: errBuf.trim() });
        const buf = Buffer.concat(chunks);
        const numero = (data && data.numero_pil) || 'PROPOSTA';
        const cliente = ((data && data.cliente) || '').replace(/[\\/:*?"<>|]/g, '').trim();
        const nomeArq = `Proposta Comercial ${numero}${cliente ? ' - ' + cliente : ''}.docx`;
        cors(res);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(nomeArq)}`,
          'Content-Length': buf.length
        });
        res.end(buf);
      });
      py.stdin.write(JSON.stringify(data || {}));
      py.stdin.end();
    }).catch(() => json(res, 400, { erro: 'Body JSON inválido' }));
    return;
  }

  // ── GET /api/resumo-diario ───────────────────────────────────────────────
  // Read-only. Monta o briefing diário consumido pela Astrid (Telegram).
  // Proteção opcional: se PAINEL_INTERNAL_TOKEN existir, exige header X-Painel-Token.
  if (req.method === 'GET' && url === '/api/resumo-diario') {
    const tokenEsperado = process.env.PAINEL_INTERNAL_TOKEN;
    if (tokenEsperado && req.headers['x-painel-token'] !== tokenEsperado) {
      return json(res, 401, { erro: 'Token inválido ou ausente' });
    }

    const TZ = 'America/Sao_Paulo';
    // "hoje" no fuso de São Paulo, como YYYY-MM-DD (independe do fuso do servidor)
    const hojeStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    const hoje = new Date(hojeStr + 'T00:00:00Z');
    // diferença em dias corridos entre uma data (YYYY-MM-DD) e hoje (SP)
    const diasEntre = (dataStr) => {
      if (!dataStr) return null;
      const d = new Date(String(dataStr).slice(0, 10) + 'T00:00:00Z');
      return Math.round((d - hoje) / 86400000);
    };
    // carimbo ISO com offset de São Paulo (Brasil sem horário de verão desde 2019)
    const relogioSP = new Intl.DateTimeFormat('sv-SE', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(new Date());
    const geradoEm = relogioSP.replace(' ', 'T') + '-03:00';

    const ativos = lerDados().pilar_processos.filter(p => p.status === 'ativo');

    const eventosProximos  = [];
    const eventosAtrasados = [];
    let aReceber = 0, aPagar = 0;

    // ── Eventos financeiros (têm campo `status` indicando conclusão) ──────────
    // grupos: [chave no processo, status que significa "concluído", rótulo, sinal]
    const gruposFin = [
      ['recebimentos_cliente',  'recebido', 'Recebimento', 'entrada'],
      ['pagamentos_fornecedor', 'pago',     'Pagamento',   'saida'],
    ];

    ativos.forEach(proc => {
      const cliente = (proc.dados_gerais || {}).cliente || null;

      gruposFin.forEach(([chave, statusOk, rotulo, sinal]) => {
        (proc[chave] || []).forEach(item => {
          if (!item.data_prevista || item.status === statusOk) return;
          const dias  = diasEntre(item.data_prevista);
          const valor = item.valor_reais || 0;
          const base  = {
            processo: proc.numero,
            cliente,
            tipo: item.descricao ? `${rotulo}: ${item.descricao}` : rotulo,
            data: String(item.data_prevista).slice(0, 10),
            valor,
            moeda: 'BRL',
          };
          if (dias < 0)       eventosAtrasados.push({ ...base, diasAtraso: -dias });
          else if (dias <= 7) eventosProximos.push({ ...base, diasRestantes: dias });
          // pendências financeiras: tudo ainda em aberto com vencimento até 30 dias
          if (dias <= 30) { if (sinal === 'entrada') aReceber += valor; else aPagar += valor; }
        });
      });

      // Numerário ao despachante: consolidado (1 evento por processo = soma dos itens)
      const numItens = proc.numerario_despachante || [];
      const num0 = numItens[0];
      if (num0 && num0.status !== 'pago' && num0.data_prevista) {
        const total = numItens.reduce((s, n) => s + (n.valor_reais || 0), 0);
        const dias  = diasEntre(num0.data_prevista);
        const base  = {
          processo: proc.numero, cliente, tipo: 'Numerário Despachante',
          data: String(num0.data_prevista).slice(0, 10), valor: total, moeda: 'BRL',
        };
        if (dias < 0)       eventosAtrasados.push({ ...base, diasAtraso: -dias });
        else if (dias <= 7) eventosProximos.push({ ...base, diasRestantes: dias });
        if (dias <= 30) aPagar += total;
      }

      // ── Milestones de navio (NÃO têm campo de conclusão no dados.json) ──────
      const g = proc.dados_gerais || {};
      const navio = [
        { tipo: 'Embarque',        data: g.prev_embarque },
        { tipo: 'Chegada Porto',   data: g.prev_chegada_porto },
        { tipo: 'Chegada Cliente', data: g.prev_chegada_cliente },
      ];
      navio.forEach((m, i) => {
        if (!m.data) return;
        const dias = diasEntre(m.data);
        const base = { processo: proc.numero, cliente, tipo: m.tipo, data: String(m.data).slice(0, 10) };
        if (dias >= 0 && dias <= 7) {
          eventosProximos.push({ ...base, diasRestantes: dias });
        } else if (dias < 0) {
          // atrasado só se a etapa seguinte ainda não tem data (processo parado nesta etapa)
          const proxima = navio[i + 1];
          if (!proxima || !proxima.data) eventosAtrasados.push({ ...base, diasAtraso: -dias });
        }
      });
    });

    eventosProximos.sort((a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : 0);
    eventosAtrasados.sort((a, b) => b.diasAtraso - a.diasAtraso);

    json(res, 200, {
      geradoEm,
      processosAtivos: ativos.length,
      eventosProximos,
      eventosAtrasados,
      pendenciasFinanceiras30d: {
        aReceber: Math.round(aReceber * 100) / 100,
        aPagar:   Math.round(aPagar   * 100) / 100,
      },
    });
    return;
  }

  // ── GET /api/impostos-posvenda ───────────────────────────────────────────────
  // Read-only. Impostos pós-venda LÍQUIDOS por processo ATIVO, calculados pela régua
  // única (calc-processo.js — a MESMA da tela). Astrid só lê; nunca recalcula.
  // Proteção opcional: se PAINEL_INTERNAL_TOKEN existir, exige header X-Painel-Token.
  if (req.method === 'GET' && url === '/api/impostos-posvenda') {
    const tokenEsperado = process.env.PAINEL_INTERNAL_TOKEN;
    if (tokenEsperado && req.headers['x-painel-token'] !== tokenEsperado) {
      return json(res, 401, { erro: 'Token inválido ou ausente' });
    }

    const ativos = lerDados().pilar_processos.filter(
      p => p.status !== 'finalizado' && p.status !== 'concluido');

    const saida = ativos.map(proc => {
      const lista = posvenda.impostosPosVenda(proc);  // régua única — só lê (omite ≤0, venc null)
      const res2  = posvenda.npCalcResultado(proc);    // p/ nf_total_brl
      const impostos = {};
      lista.forEach(t => {
        impostos[t.imposto.toLowerCase()] = {
          valor: t.valor,
          vencimento: t.data || null,
          ...(t.estimativa ? { estimativa: true } : {}),
        };
      });
      return {
        processo: proc.numero,
        cliente: proc.dados_gerais?.cliente || '',
        nf_total_brl: res2?.nf_total_brl || 0,
        impostos,
        total_a_recolher: lista.reduce((s, t) => s + (t.valor || 0), 0),  // inclui estimativas (= tela)
      };
    });

    json(res, 200, saida);
    return;
  }

  // ── GET /api/grok/briefing ───────────────────────────────────────────────────
  // Read-only, DEDICADO a agentes externos (ex.: Grok Bot). Expõe só o OPERACIONAL
  // dos processos ativos — SEM custos, FOB, margens, impostos, câmbios ou valores
  // financeiros. Serve para o agente enriquecer com pesquisa externa (fornecedor,
  // mercado, logística), nunca para ler a estrutura de custo da PILAR.
  //
  // Segurança (proposital e mais rígida que os endpoints da Astrid):
  //  - Token OBRIGATÓRIO na variável de ambiente GROK_API_TOKEN (injetada no PM2 como
  //    ANTHROPIC_API_KEY / PAINEL_INTERNAL_TOKEN já são). Sem a variável, o endpoint fica
  //    DESABILITADO (503) — nunca abre por omissão.
  //  - Aceita o token via "Authorization: Bearer <token>" (padrão de plugins) ou
  //    header "X-Grok-Token". Só GET: o agente não escreve nada aqui.
  if (req.method === 'GET' && url === '/api/grok/briefing') {
    const st = grokAuthStatus(req);
    if (st === 'disabled') return json(res, 503, { erro: 'Endpoint Grok desabilitado — defina a variável de ambiente GROK_API_TOKEN no servidor.' });
    if (st === 'bad')      return json(res, 401, { erro: 'Token inválido ou ausente.' });
    json(res, 200, montarBriefingGrok());
    return;
  }

  // ── /api/grok/mcp — servidor MCP (Streamable HTTP, JSON-RPC 2.0) ───────────────
  // Conector "HTTPS remoto" do Grok Bot. Mesma proteção do briefing (GROK_API_TOKEN
  // via Authorization: Bearer ou X-Grok-Token, passado nos "Cabeçalhos HTTP" do Grok).
  // Expõe UMA tool read-only: listar_processos_ativos (= montarBriefingGrok, sem custo).
  // Stateless: sem sessão; responde cada POST JSON-RPC com application/json.
  if (url === '/api/grok/mcp') {
    const st = grokAuthStatus(req);
    if (st === 'disabled') return json(res, 503, { erro: 'MCP Grok desabilitado — defina GROK_API_TOKEN no servidor.' });
    if (st === 'bad')      return json(res, 401, { erro: 'Token inválido ou ausente.' });

    if (req.method === 'GET') {
      // Sem stream iniciado pelo servidor (SSE); este MCP só responde a POST.
      cors(res);
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST (JSON-RPC); SSE não suportado.' } }));
      return;
    }
    if (req.method !== 'POST') { cors(res); res.writeHead(405); res.end(); return; }

    readBody(req).then(msg => {
      const TOOL = {
        name: 'listar_processos_ativos',
        description: 'Lista os processos de importação ATIVOS da PILAR Imports (operacional: número, cliente, fornecedor, país, produtos e datas de embarque / chegada ao porto / chegada ao cliente). NÃO inclui custos, FOB, margens nem impostos.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      };
      const handleOne = (m) => {
        const id     = (m && m.id !== undefined) ? m.id : null;
        const method = m && m.method;
        if (method === 'initialize') {
          const pv = (m.params && m.params.protocolVersion) || '2025-06-18';
          return { jsonrpc: '2.0', id, result: {
            protocolVersion: pv,
            capabilities: { tools: {} },
            serverInfo: { name: 'pilar-painel', version: '1.0.0' },
          } };
        }
        if (method === 'tools/list') {
          return { jsonrpc: '2.0', id, result: { tools: [TOOL] } };
        }
        if (method === 'tools/call') {
          const nome = m.params && m.params.name;
          if (nome === 'listar_processos_ativos') {
            return { jsonrpc: '2.0', id, result: {
              content: [{ type: 'text', text: JSON.stringify(montarBriefingGrok(), null, 2) }],
              isError: false,
            } };
          }
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Ferramenta desconhecida: ' + nome } };
        }
        if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
        // Notificações (sem id), ex.: notifications/initialized → sem resposta.
        if (id === null) return null;
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Método não suportado: ' + method } };
      };

      cors(res);
      if (Array.isArray(msg)) {
        const out = msg.map(handleOne).filter(x => x !== null);
        if (!out.length) { res.writeHead(202); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
        return;
      }
      const r = handleOne(msg);
      if (r === null) { res.writeHead(202); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
    }).catch(() => json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
    return;
  }

  // ── /api/grok/acoes — servidor MCP de ESCRITA (Streamable HTTP, JSON-RPC) ──────
  // Conector SEPARADO do Grok Bot ("ações"), com GROK_WRITE_TOKEN próprio (revogável
  // sem afetar a leitura). Duas tools, ambas append-only e nascendo "pendente":
  //   • anexar_nota_pesquisa(processo, texto)
  //   • abrir_demanda(titulo, descricao?, cliente?)
  //   • registrar_baixa(processo, valor, data?, observacao?)  → baixas_pendentes[]
  // Rate limit + tamanho máx. aplicados. Stateless; responde application/json.
  if (url === '/api/grok/acoes') {
    const st = grokWriteAuthStatus(req);
    if (st === 'disabled') return json(res, 503, { erro: 'Escrita Grok desabilitada — defina GROK_WRITE_TOKEN no servidor.' });
    if (st === 'bad')      return json(res, 401, { erro: 'Token de escrita inválido ou ausente.' });

    if (req.method === 'GET') {
      cors(res);
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST (JSON-RPC); SSE não suportado.' } }));
      return;
    }
    if (req.method !== 'POST') { cors(res); res.writeHead(405); res.end(); return; }

    readBody(req).then(msg => {
      const TOOLS = [
        { name: 'anexar_nota_pesquisa',
          description: 'Anexa uma NOTA DE PESQUISA a um processo da PILAR. A nota entra como PENDENTE e só vale após aprovação humana no painel. Use para registrar o que você apurou (reputação de fornecedor, risco de atraso, achado de mercado). Não altera datas, custos nem itens.',
          inputSchema: { type: 'object', properties: {
            processo: { type: 'string', description: 'Número do processo, ex.: PIL-009-2026' },
            texto:    { type: 'string', description: `Texto da nota (máx. ${GROK_NOTA_MAX} caracteres)` },
          }, required: ['processo', 'texto'], additionalProperties: false } },
        { name: 'abrir_demanda',
          description: 'Abre uma DEMANDA/sugestão nova para revisão humana. Entra como PENDENTE. Use para propor uma ação (ex.: cotar fornecedor alternativo, investigar atraso). Não cria processo nem cotação.',
          inputSchema: { type: 'object', properties: {
            titulo:    { type: 'string', description: 'Título curto da demanda' },
            descricao: { type: 'string', description: `Descrição (máx. ${GROK_DEMANDA_MAX} caracteres)` },
            cliente:   { type: 'string', description: 'Cliente relacionado (opcional)' },
          }, required: ['titulo'], additionalProperties: false } },
        { name: 'registrar_baixa',
          description: 'Registra uma BAIXA (pagamento PARCIAL ou total recebido do cliente) num processo da PILAR. Entra como PENDENTE e só vale após aprovação humana no painel (onde se escolhe a qual recebimento anexar). Use quando souber que o cliente pagou um valor numa data (ex.: "RAMOS pagou R$5.000 hoje no PIL-027-2026"). Não altera custos, datas operacionais nem itens.',
          inputSchema: { type: 'object', properties: {
            processo:   { type: 'string', description: 'Número do processo, ex.: PIL-027-2026' },
            valor:      { type: 'number', description: 'Valor recebido em R$ (ex.: 5000.00)' },
            data:       { type: 'string', description: 'Data do pagamento (aaaa-mm-dd ou dd/mm/aaaa). Vazio = hoje.' },
            observacao: { type: 'string', description: 'Observação opcional (ex.: "2ª parcela", banco)' },
          }, required: ['processo', 'valor'], additionalProperties: false } },
      ];
      const toolResult = (obj) => {
        const isErr = !!(obj && obj.erro);
        return { content: [{ type: 'text', text: isErr ? ('ERRO: ' + obj.erro) : JSON.stringify(obj) }], isError: isErr };
      };
      const handleOne = (m) => {
        const id     = (m && m.id !== undefined) ? m.id : null;
        const method = m && m.method;
        if (method === 'initialize') {
          const pv = (m.params && m.params.protocolVersion) || '2025-06-18';
          return { jsonrpc: '2.0', id, result: { protocolVersion: pv, capabilities: { tools: {} },
            serverInfo: { name: 'pilar-painel-acoes', version: '1.0.0' } } };
        }
        if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
        if (method === 'tools/call') {
          const nome = m.params && m.params.name;
          const args = (m.params && m.params.arguments) || {};
          if (nome !== 'anexar_nota_pesquisa' && nome !== 'abrir_demanda' && nome !== 'registrar_baixa') {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Ferramenta desconhecida: ' + nome } };
          }
          if (!grokRateOk()) return { jsonrpc: '2.0', id, result: toolResult({ erro: `Limite de escrita atingido (${GROK_WRITE_LIMIT}/min). Tente novamente em instantes.` }) };
          const out = (nome === 'anexar_nota_pesquisa') ? grokAppendNota(args.processo, args.texto, req)
                    : (nome === 'registrar_baixa')      ? grokRegistrarBaixa(args, req)
                    :                                     grokAbrirDemanda(args, req);
          return { jsonrpc: '2.0', id, result: toolResult(out) };
        }
        if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
        if (id === null) return null;  // notificações
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Método não suportado: ' + method } };
      };

      cors(res);
      if (Array.isArray(msg)) {
        const out = msg.map(handleOne).filter(x => x !== null);
        if (!out.length) { res.writeHead(202); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
        return;
      }
      const r = handleOne(msg);
      if (r === null) { res.writeHead(202); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
    }).catch(() => json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
    return;
  }

  // ── POST /api/ia/chat ──────────────────────────────────────────────────────
  // Body: { fluxo: "qualificacao"|"proposta", mensagens: [{role, content}, ...] }
  // A API Anthropic é stateless: o frontend envia o histórico completo a cada turno.
  if (req.method === 'POST' && url === '/api/ia/chat') {
    readBody(req).then(async body => {
      const fluxo     = body && body.fluxo;
      const mensagens = body && body.mensagens;

      if (fluxo !== 'qualificacao' && fluxo !== 'proposta' && fluxo !== 'extracao' && fluxo !== 'descricao_di')
        return json(res, 400, { erro: 'fluxo inválido (use "qualificacao", "proposta", "extracao" ou "descricao_di")' });
      if (!Array.isArray(mensagens) || mensagens.length === 0)
        return json(res, 400, { erro: 'mensagens deve ser um array não vazio' });
      for (const m of mensagens) {
        if (!m || (m.role !== 'user' && m.role !== 'assistant'))
          return json(res, 400, { erro: 'cada mensagem precisa de role (user|assistant)' });
        const erroC = validarConteudoMensagem(m.content);
        if (erroC) return json(res, 400, { erro: erroC });
      }
      if (mensagens[0].role !== 'user')
        return json(res, 400, { erro: 'a primeira mensagem deve ser do usuário' });

      // Teto de tamanho: imagens base64 não podem estourar a margem da API (32MB).
      if (tamanhoBase64Total(mensagens) > IA_TETO_BASE64)
        return json(res, 413, { erro: 'Imagem muito grande. Envie uma imagem menor (até ~14MB de arquivo).' });

      if (iaRateLimited())
        return json(res, 429, { erro: 'Limite de requisições atingido (20/min). Aguarde um instante.' });

      const systemPrompt = lerPromptFluxo(fluxo);
      if (!systemPrompt)
        return json(res, 500, { erro: 'System prompt não encontrado para o fluxo "' + fluxo + '"' });

      let resposta;
      try {
        resposta = await chamarAnthropic(systemPrompt, mensagens);
      } catch (e) {
        if (e.code === 'NO_KEY')
          return json(res, 503, { erro: 'IA indisponível: ANTHROPIC_API_KEY não configurada no servidor.' });
        if (e.status === 429)
          return json(res, 429, { erro: 'A API da Anthropic limitou as requisições. Tente em instantes.' });
        return json(res, 502, { erro: 'Falha ao falar com a IA: ' + e.message });
      }

      logIA(fluxo, resposta.usage);

      const texto = (resposta.content || [])
        .filter(b => b && b.type === 'text')
        .map(b => b.text).join('\n').trim();

      // Guardrail determinístico — só no fluxo proposta (documento vai ao cliente final)
      if (fluxo === 'proposta') {
        const termo = verificarGuardrail(texto);
        if (termo)
          return json(res, 200, {
            bloqueado: true,
            aviso: `Rascunho bloqueado: possível dado interno detectado (termo: ${termo}). Revise a entrada.`,
          });
      }

      json(res, 200, { texto });
    }).catch(() => json(res, 400, { erro: 'Body JSON inválido' }));
    return;
  }

  // ── Arquivos estáticos ─────────────────────────────────────────────────────
  let filePath = path.normalize(path.join(ROOT, url === '/' ? 'index.html' : url));
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    res.writeHead(403); res.end(); return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') { res.writeHead(404); res.end('Not found'); }
      else { res.writeHead(500); res.end('Server error'); }
      return;
    }
    const ext  = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    cors(res);
    // HTML/JS do app nunca em cache: deploy novo chega ao navegador (Safari incluso) no
    // próximo load, sem Cmd+Shift+R. Imagens/fontes seguem com o comportamento padrão.
    const headers = { 'Content-Type': mime };
    if (ext === '.html' || ext === '.js') headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
    res.writeHead(200, headers);
    res.end(data);
  });
});

server.listen(PORT, () =>
  console.log(`PILAR → http://localhost:${PORT}`)
);

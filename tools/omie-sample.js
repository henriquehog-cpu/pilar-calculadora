#!/usr/bin/env node
/**
 * omie-sample.js — chama a API do Omie lendo as credenciais do pilar-config.json
 * (mesmo arquivo que o painel-proxy usa). NÃO expõe app_key/app_secret na tela.
 *
 * Uso (no servidor, dentro de /opt/pilar-calculadora):
 *   node tools/omie-sample.js receber         # ListarContasReceber  (financas/contareceber/)
 *   node tools/omie-sample.js movimentos      # ListarMovimentos     (financas/mf/)
 *   node tools/omie-sample.js clientes        # ListarClientes       (geral/clientes/)
 *   node tools/omie-sample.js projetos        # ListarProjetos       (geral/projetos/)
 *   node tools/omie-sample.js detalhe <cod>   # ConsultarContaReceber (detalhe c/ baixas)
 *
 * Imprime os primeiros registros (truncado) só pra inspecionar a ESTRUTURA dos campos.
 */
const https = require('https');
const fs    = require('fs');
const path  = require('path');

const CFG = path.join(__dirname, '..', 'pilar-config.json');
let cfg;
try { cfg = JSON.parse(fs.readFileSync(CFG, 'utf8')); }
catch (e) { console.error('Não consegui ler pilar-config.json:', e.message); process.exit(1); }
if (!cfg.omie_app_key || !cfg.omie_app_secret) {
  console.error('pilar-config.json não tem omie_app_key / omie_app_secret.'); process.exit(1);
}

const RECEITAS = {
  receber:    { path: '/api/v1/financas/contareceber/', call: 'ListarContasReceber',
                param: [{ pagina: 1, registros_por_pagina: 3, apenas_importado_api: 'N' }] },
  movimentos: { path: '/api/v1/financas/mf/',           call: 'ListarMovimentos',
                param: [{ nPagina: 1, nRegPorPagina: 3 }] },
  clientes:   { path: '/api/v1/geral/clientes/',        call: 'ListarClientes',
                param: [{ pagina: 1, registros_por_pagina: 3, apenas_importado_api: 'N' }] },
  projetos:   { path: '/api/v1/geral/projetos/',        call: 'ListarProjetos',
                param: [{ pagina: 1, registros_por_pagina: 5 }] },
  detalhe:    { path: '/api/v1/financas/contareceber/', call: 'ConsultarContaReceber',
                param: [{ codigo_lancamento_omie: Number(process.argv[3] || 0) }] },
};

const which = (process.argv[2] || 'receber').toLowerCase();
const spec  = RECEITAS[which];
if (!spec) { console.error('Opção inválida. Use: receber | movimentos | clientes | projetos | detalhe <cod>'); process.exit(1); }

const body = JSON.stringify({ call: spec.call, app_key: cfg.omie_app_key, app_secret: cfg.omie_app_secret, param: spec.param });
const opts = { hostname: 'app.omie.com.br', path: spec.path, method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } };

const r = https.request(opts, res => {
  let d = '';
  res.on('data', c => d += c);
  res.on('end', () => {
    try { console.log(JSON.stringify(JSON.parse(d), null, 2).slice(0, 6000)); }
    catch { console.log(d.slice(0, 6000)); }
  });
});
r.on('error', e => console.error('Erro na requisição:', e.message));
r.write(body); r.end();

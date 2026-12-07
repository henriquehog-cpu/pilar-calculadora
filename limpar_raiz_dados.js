#!/usr/bin/env node
'use strict';
// Limpeza one-shot da RAIZ do dados.json: remove chaves que não são fatias conhecidas
// (lixo deixado por POSTs malformados no /api/dados antes da whitelist — ex.: processos,
// numero, status, criado_em, dados_gerais, cambios, frete_rodoviario_brl, itens, action,
// frete, custos_defaults). As fatias pilar_* ficam intactas.
//
// Uso (no servidor, na pasta do painel):
//   node limpar_raiz_dados.js            → DRY-RUN: só lista o que seria removido
//   node limpar_raiz_dados.js --aplicar  → faz backup (dados.json.bak-<timestamp>) e grava
// Escrita atômica (.tmp + rename), igual ao proxy.
const fs   = require('fs');
const path = require('path');

const FILE    = process.env.DADOS_FILE || path.join(__dirname, 'dados.json');
const ACEITAS = new Set(['pilar_processos', 'pilar_config', 'pilar_descricoes_di',
                         'pilar_demandas', 'pilar_simulacoes']);
const aplicar = process.argv.includes('--aplicar');

const dados = JSON.parse(fs.readFileSync(FILE, 'utf8'));
if (!dados || typeof dados !== 'object' || Array.isArray(dados)) {
  console.error('dados.json não é um objeto — abortando sem tocar no arquivo.');
  process.exit(1);
}
const espurias = Object.keys(dados).filter(k => !ACEITAS.has(k));
if (!espurias.length) { console.log('Nada a limpar: a raiz só tem fatias conhecidas.'); process.exit(0); }

console.log(`Chaves espúrias na raiz (${espurias.length}):`);
for (const k of espurias) {
  const v = dados[k];
  const resumo = Array.isArray(v) ? `array[${v.length}]` : (v && typeof v === 'object') ? 'objeto' : JSON.stringify(v);
  console.log(`  - ${k}: ${resumo}`);
}
if (!aplicar) { console.log('\nDRY-RUN — nada gravado. Rode com --aplicar para remover.'); process.exit(0); }

const stamp  = new Date().toISOString().replace(/[:.]/g, '-');
const backup = `${FILE}.bak-${stamp}`;
fs.copyFileSync(FILE, backup);
for (const k of espurias) delete dados[k];
const tmp = FILE + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(dados, null, 2));
fs.renameSync(tmp, FILE);
console.log(`\nRemovidas ${espurias.length} chave(s). Backup: ${backup}`);

/**
 * calc.js — Motor de cálculo fiscal PILAR Imports
 * Lucro Real · MG · Venda Interestadual
 *
 * Lógica idêntica à calculadora existente (index.html).
 * Câmbio fiscal usado para TODOS os cálculos de custo e tributos.
 * Câmbio cliente usado para converter PV em USD.
 */
const Calc = (() => {

  function defaultAliq() {
    return {
      ii: 0, ipi: 0,
      pis_importacao: 0.021,
      cofins_importacao: 0.1065,
      pis_venda: 0.0065,      // cumulativo (Lucro Presumido) — harmonizado com a calculadora
      cofins_venda: 0.03,     // (Fase 2); era 1,65%/7,6% não-cumulativo
      icms_intra: 0.14,
      icms_inter: 0.04,
      reg_espec_intra: 0.14,
      reg_espec_inter: 0.015
    };
  }

  // DIFAL — Diferencial de Alíquota (cliente sem inscrição estadual). Réplica exata
  // de difalRateAtual() do index.html (fonte de verdade). interna em % (default 18),
  // interestadual FIXA 4%. Sem IE marcada → 0. Aplicado sobre a venda total, fora do
  // loop, descontado do lucro (não altera PV nem escudo fiscal IR/CSLL).
  function difalRate(clienteSemIE, aliqInternaDestinoPct) {
    if (!clienteSemIE) return 0;
    const interna = (Number(aliqInternaDestinoPct) || 0) / 100;
    const inter   = 0.04;
    if (!(1 - interna > 0)) return 0;            // guarda div/0 (interna ≥ 100%)
    return (interna - inter) / (1 - interna);
  }

  /**
   * Calcula um único item dentro do contexto do processo.
   * Retorna o objeto de resultado ou null se dados insuficientes.
   */
  function calcItem(item, ctx) {
    const {
      fobTotalUSD,    // FOB total do processo (para rateio proporcional)
      freteUSD,       // Frete total em USD (para o processo)
      taxaCalc,       // Câmbio fiscal (base de todos os cálculos)
      taxaCliente,    // Câmbio cliente (PV em USD)
      comissaoPct,    // Comissão de vendas (ex: 0.015)
      custos,         // { siscomex, despachante, agente, armazenagem, capatazia, oplog, frodRodov }
      regime = 'real',// 'real' (default histórico) | 'presumido'
      reforma = false,// false (Atual 2026) | true (Reforma 2027 CBS/IBS). Espelha index.html.
      cbs = 0.105,    // alíquota CBS (fração) quando reforma=true — default 10,5%
      cobreCambio = true,// true = importação normal (FOB é desembolso, entra no custo).
                      // false = remessa gratuita (FOC): FOB sai do custo, mas CONTINUA na
                      // base dos impostos. Espelha index.html.
      fretePrepaid = false // false = frete pago pela PILAR (entra no custo, padrão).
                      // true = frete PREPAID (pago na origem pelo exportador): sai do custo,
                      // mas CONTINUA na base dos impostos (CIF/valor aduaneiro). Espelho do FOC.
    } = ctx;

    // Normalizador: se faltam alíquotas (ou ii=0), usa os campos planos do item
    // (cobre processos antigos e itens de importadores que não montam aliquotas)
    if (!item.aliquotas || !item.aliquotas.ii) {
      item = { ...item, aliquotas: {
        ii:                item.ii                || item.aliquotas?.ii                || 0,
        ipi:               item.ipi               || item.aliquotas?.ipi               || 0,
        pis_importacao:    item.pis_importacao    || item.aliquotas?.pis_importacao    || 0,
        cofins_importacao: item.cofins_importacao || item.aliquotas?.cofins_importacao || 0,
        pis_venda:         item.pis_venda         || item.aliquotas?.pis_venda         || 0.0065,
        cofins_venda:      item.cofins_venda      || item.aliquotas?.cofins_venda      || 0.03,
        icms_intra:        item.icms_intra        || item.aliquotas?.icms_intra        || 0.14,
        icms_inter:        item.icms_inter        || item.aliquotas?.icms_inter        || 0.04,
        reg_espec_intra:   item.reg_espec_intra   || item.aliquotas?.reg_espec_intra   || 0.14,
        reg_espec_inter:   item.reg_espec_inter   || item.aliquotas?.reg_espec_inter   || 0.015
      }};
    }

    const aliq = { ...defaultAliq(), ...(item.aliquotas || {}) };
    // PIS/COFINS de VENDA NÃO vêm mais destes campos: a alíquota efetiva é definida
    // por REGIME em pisVendaEf/cofVendaEf (Real 1,65+7,6 não-cumulativo; Presumido
    // 0,65+3,0 cumulativo) — ver correção abaixo. Mantém-se o carimbo por compat. de
    // leitura externa, mas ele não entra no cálculo da venda. Importação continua do NCM.
    aliq.pis_venda    = (regime === 'presumido') ? 0.0065 : 0.0165;
    aliq.cofins_venda = (regime === 'presumido') ? 0.03   : 0.076;
    const qtd  = Number(item.quantidade)   || 0;
    const fob  = Number(item.fob_unit_usd) || 0;
    const cont = Number(item.containers)   || 1;
    const margem = Number(item.margem_pct) ?? 0.20;

    if (qtd <= 0 || fob <= 0) return null;

    // Rateio proporcional ao FOB
    const fobItem = fob * qtd;
    const prop    = fobTotalUSD > 0 ? fobItem / fobTotalUSD : 0;

    // Frete proporcional ao item: freteUSD × containers do item
    const freteItemUSD = freteUSD * cont;
    const freteItemRS  = freteItemUSD * taxaCalc;

    // CIF do item
    const cifRS = fobItem * taxaCalc + freteItemRS;

    // ── Impostos de importação ────────────────────────────────────────────────
    // Reforma 2027: PIS/COFINS-imp → CBS-imp (base CIF+II); IPI → 0; IBS 0,1% informativo.
    const ii     = cifRS * aliq.ii;
    const ipiEf  = reforma ? 0 : aliq.ipi;                 // IPI zera em 2027 (salvo ZFM, fora de escopo)
    const ipi    = cifRS * ipiEf;
    const pisImp = reforma ? 0 : cifRS * aliq.pis_importacao;
    const cofImp = reforma ? 0 : cifRS * aliq.cofins_importacao;
    const cbsImp = reforma ? (cifRS + ii) * cbs : 0;       // CBS-Importação (base CIF+II)
    const ibsImp = reforma ? (cifRS + ii) * 0.001 : 0;     // IBS 0,1% — informativo, fora do custo

    // Total Valor Aduaneiro (CIF + tributos)
    const totalValAdu = cifRS + ii + ipi + pisImp + cofImp + cbsImp;

    // Siscomex rateado por FOB
    const siscomexRat = custos.siscomex * prop;

    // BC ICMS importação (informativo, Lucro Real não entra no custo)
    const bcIcms = totalValAdu + siscomexRat;
    const icmsImp = bcIcms * aliq.icms_inter; // informativo

    // AFRMM = 8% × frete R$ item + R$20 fixo (igual à planilha)
    const afrmm = freteItemRS * 0.08 + 20;

    // Dif. Frete = 2,5% × frete R$ item
    const difFrete = freteItemRS * 0.025;

    // Custos operacionais rateados/por container
    const despRat  = custos.despachante * prop;
    const agenteC  = custos.agente      * cont;
    const armazC   = custos.armazenagem * cont;
    const capatC   = custos.capatazia   * cont;
    const oplogC   = custos.oplog       * cont;
    const frodC    = (custos.frodRodov || 0) * cont;

    // Custo desembaraço (sem frete rodoviário e oplog)
    const custoDesemb = totalValAdu + siscomexRat + afrmm + despRat
                      + difFrete + agenteC + armazC + capatC;

    // Custo processo (inclui frete rodo e oplog)
    const custoProcesso = custoDesemb + frodC + oplogC;

    // Créditos recuperáveis: só no Lucro Real. No Presumido, PIS/COFINS/IPI de
    // importação NÃO creditam — ficam no custo (credTotal = 0).
    const credIPI    = ipi;
    const credPIS    = pisImp;
    const credCOFINS = cofImp;
    const credCBS    = cbsImp;
    // Reforma: CBS é não-cumulativa → credita SEMPRE (Real e Presumido). Fora da reforma,
    // mantém a regra atual (só o Real credita PIS/COFINS/IPI de importação).
    const credTotal  = reforma
      ? credCBS
      : ((regime === 'presumido') ? 0 : (credIPI + credPIS + credCOFINS));

    // Custo final de importação (col45 da planilha). FOC (cobreCambio=false): o FOB NÃO foi
    // desembolsado → sai do custo (mas continua na base dos impostos, já calculados acima).
    // Frete PREPAID (fretePrepaid=true): o frete internacional foi pago na origem pelo
    // exportador → sai do custo, mas CONTINUA na base dos impostos (idem FOC, só que no frete).
    const fobRS = fobItem * taxaCalc;
    const custoImpTotal = custoProcesso - credTotal
      - (cobreCambio ? 0 : fobRS)
      - (fretePrepaid ? freteItemRS : 0);
    const custoImpUnit  = custoImpTotal / qtd;

    // Alíquota de PIS/COFINS de VENDA segue o REGIME (correção dez/2026):
    //   • Lucro Real      → não-cumulativo: 1,65% + 7,6% = 9,25%
    //   • Lucro Presumido → cumulativo:     0,65% + 3,0% = 3,65%
    // Antes era fixa em 0,65/3,0 para ambos — no Real isso subtributava a saída
    // (creditava a importação como não-cumulativo, mas tributava a venda como cumulativo),
    // inflando artificialmente a diferença para o CBS da reforma. Em reforma=true não é
    // usada (CBS substitui PIS/COFINS na venda).
    const pisVendaEf = (regime === 'presumido') ? 0.0065 : 0.0165;
    const cofVendaEf = (regime === 'presumido') ? 0.03   : 0.076;

    // Custos fixos rateados para exibição
    const cfRat = siscomexRat + afrmm + despRat + difFrete + agenteC + armazC + capatC + oplogC;

    // ── PV — modo iterativo (convergência) ───────────────────────────────────
    let pv;
    if (item.pv_fixo_usd && item.pv_fixo_usd > 0) {
      // Modo manual: PV fixado pelo usuário em USD
      pv = item.pv_fixo_usd * taxaCalc;
    } else {
      pv = custoImpUnit / Math.max(0.001, 1 - margem);
      for (let i = 0; i < 300; i++) {
        const _com    = pv * comissaoPct;
        const _ipiV   = pv * ipiEf / (1 + ipiEf);            // 0 em reforma
        const _icmsEf = pv * aliq.reg_espec_inter;
        const _bcV    = Math.max(0, pv - _ipiV - _icmsEf);
        const _pisV   = reforma ? 0 : _bcV * pisVendaEf;
        const _cofV   = reforma ? 0 : _bcV * cofVendaEf;
        const _cbsV   = reforma ? _bcV * cbs : 0;            // CBS de venda substitui PIS/COFINS
        const _o24    = custoImpUnit + _com + _pisV + _cofV + _cbsV + _icmsEf + _ipiV;
        const _o26    = pv - _o24;
        // Base do IRPJ/CSLL por unidade: REAL = lucro efetivo; PRESUMIDO = 8% do PV.
        const _baseU  = (regime === 'presumido') ? (pv * 0.08) : Math.max(0, _o26);
        const _csll   = _baseU * 0.09;
        const _ir     = _baseU * 0.15;
        // Adicional de IR: por item só no real; no presumido é agregado no processo → 0.
        const _irAd   = (regime === 'presumido') ? 0 : Math.max(0, _baseU * qtd - 60000) * 0.10 / qtd;
        const _cnota  = _o24 + _csll + _ir + _irAd;
        const _pvNovo = _cnota / Math.max(0.001, 1 - margem);
        if (Math.abs(_pvNovo - pv) < 0.0001) { pv = _pvNovo; break; }
        pv = _pvNovo;
      }
    }

    // ── Impostos de venda com PV convergido ──────────────────────────────────
    const com     = pv * comissaoPct;
    const ipiV    = pv * ipiEf / (1 + ipiEf);              // 0 em reforma
    const icmsEf  = pv * aliq.reg_espec_inter;
    const bcVenda = Math.max(0, pv - ipiV - icmsEf);
    const pisV    = reforma ? 0 : bcVenda * pisVendaEf;
    const cofV    = reforma ? 0 : bcVenda * cofVendaEf;
    const cbsV    = reforma ? bcVenda * cbs : 0;           // CBS de venda (débito) — substitui PIS/COFINS

    const o24       = custoImpUnit + com + pisV + cofV + cbsV + icmsEf + ipiV;
    const o26       = pv - o24;
    // Base IRPJ/CSLL: REAL = lucro efetivo (o26×qtd); PRESUMIDO = 8% da receita (pv×qtd),
    // CSLL na mesma base de 8% (fiel à planilha, não 12%).
    const baseTotal = (regime === 'presumido') ? (pv * qtd * 0.08) : Math.max(0, o26 * qtd);

    const csll   = baseTotal * 0.09;
    const ir     = baseTotal * 0.15;
    // Adicional por item SÓ no real; no presumido o adicional é apurado uma vez sobre a
    // base agregada do processo (npCalcResultado) → irAdic do item = 0.
    const irAdic = (regime === 'presumido') ? 0 : Math.max(0, baseTotal - 60000) * 0.10;

    // ── Reforma 2027: créditos de CBS sobre SERVIÇOS nacionais e COMISSÃO (regra Sigrid/
    // LC 214/2025). Premissa: o valor da despesa INCLUI a CBS → crédito = base × cbs/(1+cbs).
    // Serviços creditáveis: dif. frete intl, despachante, agente, armazenagem, capatazia,
    // operador logístico, frete rodoviário. NÃO entram AFRMM nem Siscomex (compõem a base da
    // CBS-importação), nem o frete internacional do CIF (já creditado via CBS-importação).
    // Fora da reforma = 0. Entram como ADIÇÃO ao resultado (não re-precificam o PV).
    const cbsCredFator = reforma ? cbs / (1 + cbs) : 0;
    const servCBSbase  = difFrete + despRat + agenteC + armazC + capatC + oplogC + frodC; // totais por item
    const credCBSserv  = servCBSbase * cbsCredFator;
    const credCBScom   = (com * qtd) * cbsCredFator;      // comissão: com é unitário → × qtd

    const lucroLiqTotal = o26 * qtd - csll - ir - irAdic + credCBSserv + credCBScom;
    const margemReal    = pv > 0 ? (lucroLiqTotal / qtd) / pv : 0;

    return {
      // inputs
      qtd, fob, fobItem, prop, cont, margem,
      // cambios
      freteItemRS, cifRS,
      // importação
      ii, ipi, pisImp, cofImp, icmsImp, cbsImp, ibsImp,
      siscomexRat, afrmm, difFrete, despRat, agenteC, armazC, capatC, oplogC, frodC,
      cfRat, custoDesemb, custoProcesso,
      credIPI, credPIS, credCOFINS, credCBS, credTotal,
      custoImpTotal, custoImpUnit,
      // venda
      pv, pvUSD: pv / taxaCliente, pvTotal: pv * qtd,
      com, ipiV, icmsEf, pisV, cofV, cbsV,
      o24, o26, csll, ir, irAdic,
      credCBSserv, credCBScom,
      lucroLiqTotal, lucroUnit: lucroLiqTotal / qtd, margemReal
    };
  }

  /**
   * Calcula o processo completo — agrega todos os itens.
   * Retorna o objeto resultado completo (seção 5.7 do AGENTS.md).
   */
  function calcProcesso(processo) {
    const { cambios = {}, frete = {}, custos_defaults = {}, itens = [], dados_gerais = {} } = processo;

    const taxaCalc    = Number(cambios.fiscal?.taxa) || Number(cambios.di?.taxa) || 5.80;
    const taxaCliente = Number(cambios.cliente?.taxa) || taxaCalc;
    const comissaoPct = Number(custos_defaults.comissao_pct) || 0.015;
    const regime      = dados_gerais.regime === 'presumido' ? 'presumido' : 'real';

    const freteUSD = Number(frete.valor_usd) || 0;
    const containers = Number(frete.containers) || 1;
    const freteProcUSD = freteUSD * containers;   // frete total = por-container × nº containers (= npCalcResultado)
    const freteRS  = freteProcUSD * taxaCalc;

    const custos = {
      siscomex:   Number(custos_defaults.siscomex)          || 192.79,
      despachante:Number(custos_defaults.despachante)        || 2500,
      agente:     Number(custos_defaults.agente_cargas)      || 1700,
      armazenagem:Number(custos_defaults.armazenagem)        || 2500,
      capatazia:  Number(custos_defaults.capatazia)          || 1010,
      oplog:      Number(custos_defaults.operador_logistico) || 1000,
      frodRodov:  Number(custos_defaults.frete_rodoviario)   || 0
    };

    // FOB total para rateio
    const fobTotalUSD = itens.reduce((s, it) =>
      s + (Number(it.quantidade) || 0) * (Number(it.fob_unit_usd) || 0), 0);
    const fobTotalBRL = fobTotalUSD * taxaCalc;

    const cifTotalUSD = fobTotalUSD + freteProcUSD;
    const cifTotalBRL = cifTotalUSD * taxaCalc;

    // Pré-rateio por item (espelho do npCalcResultado): frete e custos por-container
    // são distribuídos por prop (FOB do item / FOB total), e containers é forçado a 1
    // por item — o rateio já absorve a proporção. Siscomex/despachante vão cheios:
    // calcItem os rateia internamente por prop. Sem isto, cada item receberia o custo
    // por-container INTEIRO e a base inflaria com o nº de itens.
    const agenteT = custos.agente * containers, armazT = custos.armazenagem * containers,
          capatT  = custos.capatazia * containers, oplogT = custos.oplog * containers,
          frodT   = custos.frodRodov * containers;
    const resultadosItens = itens.map(it => {
      const fobItem = (Number(it.quantidade) || 0) * (Number(it.fob_unit_usd) || 0);
      const prop = fobTotalUSD > 0 ? fobItem / fobTotalUSD : 0;
      const ctxItem = {
        fobTotalUSD, taxaCalc, taxaCliente, comissaoPct, regime,
        freteUSD: freteProcUSD * prop,
        custos: {
          siscomex: custos.siscomex, despachante: custos.despachante,  // cheios (rateados por prop no calcItem)
          agente: agenteT * prop, armazenagem: armazT * prop, capatazia: capatT * prop,
          oplog: oplogT * prop, frodRodov: frodT * prop
        }
      };
      return calcItem({ ...it, containers: 1 }, ctxItem);
    });
    const validos = resultadosItens.filter(Boolean);

    // Agregar impostos de importação
    let totalII = 0, totalIPI = 0, totalPIS = 0, totalCOFINS = 0, totalICMSimp = 0;
    let totalCred = 0;
    let custoDesembTotal = 0, custoFinalTotal = 0;
    let totalQtd = 0;
    let totalPVBRL = 0, totalLucro = 0;
    let totalCom = 0, totalIpiV = 0, totalIcmsEf = 0, totalPisV = 0, totalCofV = 0;
    let totalCSLL = 0, totalIR = 0, totalIRAdic = 0;

    validos.forEach(r => {
      totalII       += r.ii;
      totalIPI      += r.ipi;
      totalPIS      += r.pisImp;
      totalCOFINS   += r.cofImp;
      totalICMSimp  += r.icmsImp;
      totalCred     += r.credTotal;
      custoDesembTotal += r.custoProcesso;
      custoFinalTotal  += r.custoImpTotal;
      totalQtd      += r.qtd;
      totalPVBRL    += r.pvTotal;
      totalLucro    += r.lucroLiqTotal;
      totalCom      += r.com * r.qtd;
      totalIpiV     += r.ipiV * r.qtd;
      totalIcmsEf   += r.icmsEf * r.qtd;
      totalPisV     += r.pisV * r.qtd;
      totalCofV     += r.cofV * r.qtd;
      totalCSLL     += r.csll;
      totalIR       += r.ir;
      totalIRAdic   += r.irAdic;
    });

    // Adicional de IR — PRESUMIDO: apurado UMA vez sobre a base presumida agregada do
    // processo (8% da receita total), não somando o teto item a item (evita subestimar).
    // No real, mantém a soma dos irAdic por item já acumulada em totalIRAdic.
    if (regime === 'presumido') {
      const basePresumidaProc = totalPVBRL * 0.08;
      const adicProc = Math.max(0, basePresumidaProc - 60000) * 0.10;
      totalLucro   -= adicProc;   // itens vieram com irAdic=0 → deduz o adicional agregado
      totalIRAdic   = adicProc;
    }

    const custoUnitarioBRL = totalQtd > 0 ? custoFinalTotal / totalQtd : 0;
    const custoUnitarioUSD = taxaCalc > 0 ? custoUnitarioBRL / taxaCalc : 0;
    const pvMedioUSD       = totalQtd > 0 && taxaCliente > 0 ? totalPVBRL / totalQtd / taxaCliente : 0;
    // DIFAL: sobre a venda total, descontado do lucro (Opção B, espelho do index.html).
    const _difalRate       = difalRate(dados_gerais.cliente_sem_ie, dados_gerais.aliq_interna_destino);
    const difalTotal       = totalPVBRL * _difalRate;
    const lucroFinal       = totalLucro - difalTotal;
    const margemMedia      = totalPVBRL > 0 ? lucroFinal / totalPVBRL : 0;

    // AFRMM e DifFrete globais (processo)
    const afrmmTotal   = freteRS * 0.08 + 20;
    const difFreteTotal = freteRS * (Number(frete.dif_frete_pct) || 0.025);

    return {
      fob_total_usd: fobTotalUSD,
      fob_total_brl: fobTotalBRL,
      frete_intl_usd: freteUSD,
      frete_intl_brl: freteRS,
      cif_total_usd: cifTotalUSD,
      cif_total_brl: cifTotalBRL,

      impostos_importacao: {
        ii:       totalII,
        ipi:      totalIPI,
        pis:      totalPIS,
        cofins:   totalCOFINS,
        siscomex: custos.siscomex,
        afrmm:    afrmmTotal,
        dif_frete: difFreteTotal,
        icms_informativo: totalICMSimp
      },

      creditos: { ipi: totalIPI, pis: totalPIS, cofins: totalCOFINS, total: totalCred },

      custo_desembaraco_total: custoDesembTotal,
      custo_final_total:       custoFinalTotal,
      custo_unitario_brl:      custoUnitarioBRL,
      custo_unitario_usd:      custoUnitarioUSD,

      impostos_venda: {
        icms_efetivo: totalIcmsEf,
        ipi:          totalIpiV,
        pis:          totalPisV,
        cofins:       totalCofV,
        comissao:     totalCom,
        csll:         totalCSLL,
        ir:           totalIR,
        ir_adicional: totalIRAdic
      },

      nf_total_brl:          totalPVBRL,
      custo_processo_total:  custoDesembTotal,
      difal:                 difalTotal,
      lucro_brl:             lucroFinal,
      margem_pct:            margemMedia,

      pv_medio_brl: totalQtd > 0 ? totalPVBRL / totalQtd : 0,
      pv_medio_usd: pvMedioUSD,
      total_unidades: totalQtd,

      // espelho AGENTS.md 5.7
      saldo_caixa: lucroFinal
    };
  }

  return { calcProcesso, calcItem, defaultAliq, difalRate };
})();

// Node (backend): expõe o mesmo Calc via require. Browser: ignora (module indefinido)
// e mantém o `const Calc` global. Nenhuma mudança de lógica.
if (typeof module !== 'undefined' && module.exports) module.exports = Calc;

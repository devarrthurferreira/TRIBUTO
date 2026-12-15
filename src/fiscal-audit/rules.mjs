import { createHash } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

export const RULE_VERSION = '2026-12-15.1';
export const MODELS = Object.freeze(['NFE', 'NFCE', 'CTE', 'NFSE']);
export const MAX_XML_BYTES = 2 * 1024 * 1024;
const namespaces = { NFE: 'http://www.portalfiscal.inf.br/nfe', NFCE: 'http://www.portalfiscal.inf.br/nfe',
  CTE: 'http://www.portalfiscal.inf.br/cte', NFSE: 'http://www.sped.fazenda.gov.br/nfse' };
const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, processEntities: false,
  parseTagValue: false, parseAttributeValue: false, trimValues: true, allowBooleanAttributes: false });
const list = value => Array.isArray(value) ? value : value == null ? [] : [value];
const str = value => typeof value === 'string' ? value : '';
const dig = (text, n) => new RegExp('^\\d{' + n + '}$').test(str(text));
const hash = value => createHash('sha256').update(value).digest('hex');
const finding = (code, message, level = 'review') => ({ code, message, level });

export function validPeriod(value, now = new Date()) {
  const current = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(now);
  return typeof value === 'string' && /^20\d{2}-(0[1-9]|1[0-2])$/.test(value) && value <= current;
}
export function periodDates(period, now = new Date()) {
  if (!validPeriod(period, now)) throw new Error('INVALID_PERIOD');
  const [year, month] = period.split('-').map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return { start: period + '-01', end: [period + '-' + last, today].sort()[0] };
}
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}
export function decimalCents(value) {
  if (typeof value !== 'string' || !/^\d{1,13}(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
export function validAccessKey(key) {
  if (!dig(key, 44)) return false;
  let sum = 0, weight = 2;
  for (let i = 42; i >= 0; i--) { sum += Number(key[i]) * weight; weight = weight === 9 ? 2 : weight + 1; }
  const dv = 11 - sum % 11;
  return Number(key[43]) === (dv >= 10 ? 0 : dv);
}
function safeXml(bytes, source) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_XML_BYTES) throw new Error('XML_SIZE');
  let xml;
  try { xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new Error('XML_ENCODING'); }
  if (/<!\s*(?:DOCTYPE|ENTITY)|<\?(?!xml\s)/i.test(xml) || /\u0000/.test(xml)) throw new Error('XML_UNSAFE');
  // Bound the nesting and number of markup tokens even before parsing.
  let depth = 0, number = 0;
  for (const match of xml.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]*>/g)) {
    if (++number > 100000) throw new Error('XML_COMPLEXITY');
    const tag = match[0];
    if (tag.startsWith('</')) depth--;
    else if (!/^<[!?]/.test(tag) && !tag.endsWith('/>')) depth++;
    if (depth < 0 || depth > 70) throw new Error('XML_COMPLEXITY');
  }
  const root = xml.replace(/^\s*<\?xml[^?]*\?>/i, '').replace(/^(?:\s*<!--[\s\S]*?-->)*\s*/, '').match(/^<([\w:-]+)(\s[^>]*?)?>/);
  const prefix = root?.[1]?.includes(':') ? root[1].split(':')[0] : '';
  const namespaceAttribute = prefix ? 'xmlns:' + prefix : 'xmlns';
  const declarations = root?.[2] || '';
  const ns = [...declarations.matchAll(/(?:^|\s)(xmlns(?::[\w.-]+)?)\s*=\s*(['"])(.*?)\2/g)]
    .find(match => match[1] === namespaceAttribute)?.[3];
  if (ns !== namespaces[source] || XMLValidator.validate(xml) !== true) throw new Error('XML_INVALID');
  const result = parser.parse(xml);
  if (!result || typeof result !== 'object' || Object.keys(result).filter(key=>key!=='?xml').length!==1)
    throw new Error('XML_INVALID');
  return result;
}
function identity(key, source, cnpj, period, issued, parties, issues) {
  const normalized = str(key);
  const model = { NFE: '55', NFCE: '65', CTE: '57' }[source];
  if (source === 'NFSE' ? !dig(normalized, 50) : !validAccessKey(normalized) ||
    (model && normalized.slice(20, 22) !== model)) throw new Error('XML_KEY');
  if (!parties.includes(cnpj)) throw new Error('XML_COMPANY_SCOPE');
  const date = str(issued).slice(0, 10);
  if (!validDate(date) || date.slice(0, 7) !== period) throw new Error('XML_PERIOD_SCOPE');
  return { source, key: normalized, issued: date, issues };
}
function taxes(item, crt, index, issues) {
  const prod = item?.prod;
  const cfop = str(prod?.CFOP), ncm = str(prod?.NCM);
  if (!/^[123567]\d{3}$/.test(cfop)) issues.push(finding('CFOP_FORMAT', 'CFOP inválido ou ausente no item ' + index));
  if (!/^\d{8}$/.test(ncm) || ncm === '00000000') issues.push(finding('NCM_FORMAT', 'NCM requer conferência no item ' + index));
  const group = item?.imposto?.ICMS;
  const variants = group && typeof group === 'object' ? Object.values(group).filter(v => v && typeof v === 'object') : [];
  if (variants.length !== 1) issues.push(finding('ICMS_GROUP', 'Grupo ICMS ausente ou ambíguo no item ' + index));
  else {
    const { CST, CSOSN } = variants[0];
    if (['1','4'].includes(crt) && (!/^\d{3}$/.test(str(CSOSN)) || CST != null))
      issues.push(finding('ICMS_CRT', 'Conferir CSOSN do ICMS no item ' + index));
    if (['2','3'].includes(crt) && (!/^\d{2}$/.test(str(CST)) || CSOSN != null))
      issues.push(finding('ICMS_CRT', 'Conferir CST do ICMS no item ' + index));
  }
  // The layout and tax applicability depend on the date, operation, regime and rules.
  // Presence checks are not a determination of the correct rate or legal treatment.
  const ibs = item?.imposto?.IBSCBS;
  if (ibs && (!/^\d{3}$/.test(str(ibs.CST)) || !/^\d{6}$/.test(str(ibs.cClassTrib))))
    issues.push(finding('RTC_CLASS', 'Revisar CST e classificação IBS/CBS no item ' + index));
  return { prod, cfop };
}
function nfe(doc, source, cnpj, period) {
  const wrapper = doc.nfeProc, envelope = wrapper?.NFe || doc.NFe;
  const inf = envelope?.infNFe, ide = inf?.ide, emit = inf?.emit, dest = inf?.dest;
  if (!inf || Array.isArray(inf)) throw new Error('XML_LAYOUT');
  const key = str(inf['@_Id']).replace(/^NFe/, '');
  const issues = [];
  const result = identity(key, source, cnpj, period, ide?.dhEmi || ide?.dEmi, [emit?.CNPJ, dest?.CNPJ], issues);
  if (key.slice(6, 20) !== emit?.CNPJ || key.slice(2, 6) !== result.issued.slice(2, 4) + result.issued.slice(5, 7) ||
      str(ide?.mod) !== (source === 'NFE' ? '55' : '65')) throw new Error('XML_KEY_SCOPE');
  const protocol = wrapper?.protNFe?.infProt;
  let status = 'unknown';
  if (protocol?.chNFe !== key || !['100','150','101','151','110','301','302'].includes(str(protocol?.cStat)))
    issues.push(finding('PROTOCOL_UNVERIFIED', 'Protocolo de autorização não confirmado'));
  else if (['100','150'].includes(protocol.cStat)) status = 'active';
  else if (['101','151'].includes(protocol.cStat)) status = 'cancelled';
  else issues.push(finding('PROTOCOL_DENIED', 'Documento não autorizado'));
  if (ide?.tpAmb !== '1') issues.push(finding('ENVIRONMENT', 'Ambiente de produção não confirmado'));
  if (!envelope?.Signature?.SignedInfo || !envelope?.Signature?.SignatureValue)
    issues.push(finding('SIGNATURE_MISSING', 'Assinatura digital ausente'));
  const items = list(inf.det);
  if (!items.length) issues.push(finding('NO_ITEMS', 'XML sem itens fiscais'));
  if (!['1','2','3','4'].includes(str(emit?.CRT))) issues.push(finding('CRT_UNKNOWN', 'CRT requer conferência'));
  let sum = 0n, valid = true;
  const seen = new Set();
  for (const [i, item] of items.entries()) {
    if (i >= 1500) throw new Error('XML_ITEM_LIMIT');
    const index = String(i + 1);
    if (!/^\d{1,4}$/.test(str(item?.['@_nItem'])) || seen.has(item['@_nItem'])) issues.push(finding('ITEM_ID', 'Numeração de item inválida'));
    seen.add(item?.['@_nItem']);
    const { prod, cfop } = taxes(item, str(emit?.CRT), index, issues);
    const direction = str(ide?.tpNF), destType = str(ide?.idDest);
    if (!['0','1'].includes(direction) || (direction === '0' && !/^[123]/.test(cfop)) || (direction === '1' && !/^[567]/.test(cfop)))
      issues.push(finding('CFOP_DIRECTION', 'Conferir natureza de entrada/saída no item ' + index));
    if ((destType === '1' && /^[26]/.test(cfop)) || (destType === '2' && /^[15]/.test(cfop)))
      issues.push(finding('CFOP_DESTINATION', 'Conferir destino da operação no item ' + index));
    const amount = decimalCents(prod?.vProd);
    if (amount === null || !['0','1'].includes(str(prod?.indTot))) { valid = false; issues.push(finding('ITEM_VALUE', 'Valor ou inclusão no total inválido no item ' + index)); }
    else if (prod.indTot === '1') sum += amount;
  }
  const totals = inf.total?.ICMSTot;
  const product = decimalCents(totals?.vProd), total = decimalCents(totals?.vNF);
  if (!valid || product === null || total === null) issues.push(finding('TOTAL_INVALID', 'Totais monetários inválidos ou ausentes'));
  else if (sum !== product) issues.push(finding('PRODUCT_TOTAL', 'Total dos produtos difere dos itens que compõem o total'));
  // Compare the legacy vNF composition only when all standard components exist.
  const plus = ['vProd','vST','vFCPST','vFrete','vSeg','vOutro','vII','vIPI','vIPIDevol'];
  const minus = ['vDesc','vICMSDeson'];
  if (totals && total !== null && [...plus,...minus].every(k => decimalCents(totals[k]) !== null)) {
    const expected = plus.reduce((s,k) => s+decimalCents(totals[k]),0n) - minus.reduce((s,k) => s+decimalCents(totals[k]),0n);
    // Exceptions to composition exist (e.g. desoneração). Alert, do not declare tax violation.
    if (expected !== total) issues.push(finding('NOTE_TOTAL_REVIEW', 'Conferir composição do valor total da nota'));
  } else issues.push(finding('NOTE_TOTAL_UNVERIFIED', 'Composição completa do valor total não confirmada'));
  const series = str(ide?.serie), number = str(ide?.nNF);
  if (!/^\d{1,3}$/.test(series) || !/^\d{1,9}$/.test(number) ||
      String(Number(key.slice(22,25))) !== String(Number(series)) || String(Number(key.slice(25,34))) !== String(Number(number)))
    issues.push(finding('NUMBER_KEY', 'Série ou número diverge da chave'));
  return { ...result, status, amountCents: total?.toString() ?? null, series: /^\d{1,3}$/.test(series) ? Number(series) : null,
    number: /^\d{1,9}$/.test(number) ? Number(number) : null, own: emit?.CNPJ === cnpj,
    filterRoles: [...(emit?.CNPJ===cnpj?['CnpjEmit']:[]),...(dest?.CNPJ===cnpj?['CnpjDest']:[])] };
}
function cte(doc, cnpj, period) {
  const envelope = doc.cteProc?.CTe || doc.CTe, inf = envelope?.infCte;
  if (!inf || Array.isArray(inf)) throw new Error('XML_LAYOUT');
  const issues = [finding('CTE_TAX_REVIEW', 'CT-e requer conferência das regras de tributação e tomador', 'info')];
  const key = str(inf['@_Id']).replace(/^CTe/, '');
  const result = identity(key, 'CTE', cnpj, period, inf.ide?.dhEmi,
    [inf.emit?.CNPJ, inf.rem?.CNPJ, inf.dest?.CNPJ, inf.exped?.CNPJ, inf.receb?.CNPJ, inf.ide?.toma4?.CNPJ], issues);
  if (key.slice(6,20) !== inf.emit?.CNPJ || inf.ide?.mod !== '57') throw new Error('XML_KEY_SCOPE');
  const protocol = doc.cteProc?.protCTe?.infProt;
  const status = protocol?.chCTe === key && ['100','150'].includes(str(protocol?.cStat)) ? 'active' : 'unknown';
  if (status === 'unknown') issues.push(finding('PROTOCOL_UNVERIFIED', 'Protocolo CT-e não confirmado'));
  if (inf.ide?.tpAmb !== '1' || !envelope?.Signature?.SignatureValue) issues.push(finding('CTE_INTEGRITY', 'Ambiente ou assinatura CT-e não confirmados'));
  const total = decimalCents(inf.vPrest?.vTPrest);
  if (total === null) issues.push(finding('TOTAL_INVALID', 'Valor total do CT-e inválido'));
  const toma = inf.ide?.toma4?.CNPJ || ({'0':inf.rem?.CNPJ,'1':inf.exped?.CNPJ,'2':inf.receb?.CNPJ,'3':inf.dest?.CNPJ})[inf.ide?.toma3?.toma];
  return { ...result, status, amountCents: total?.toString() ?? null, own: inf.emit?.CNPJ === cnpj,
    filterRoles: [['CnpjEmit',inf.emit?.CNPJ],['CnpjDest',inf.dest?.CNPJ],['CnpjRem',inf.rem?.CNPJ],['CnpjTom',toma]].filter(([,v])=>v===cnpj).map(([k])=>k) };
}
function nfse(doc, cnpj, period) {
  const inf = doc.NFSe?.infNFSe, dps = inf?.DPS?.infDPS;
  if (!inf || !dps || Array.isArray(inf)) throw new Error('XML_NFSE_LAYOUT');
  const issues = [finding('NFSE_TAX_REVIEW', 'NFS-e nacional requer conferência de ISS, retenções e competência', 'info')];
  const key = str(inf['@_Id']).replace(/^NFS(?:e|E)/, '');
  const result = identity(key, 'NFSE', cnpj, period, dps.dhEmi, [inf.emit?.CNPJ, dps.prest?.CNPJ, dps.toma?.CNPJ, dps.interm?.CNPJ], issues);
  if (dps.dCompet?.slice(0,7) !== period) issues.push(finding('NFSE_COMPETENCE', 'Competência de serviço difere do mês de emissão'));
  const total = decimalCents(inf.valores?.vLiq);
  if (total === null) issues.push(finding('TOTAL_INVALID', 'Valor líquido NFS-e inválido'));
  return { ...result, status: 'unknown', amountCents: total?.toString() ?? null, own: inf.emit?.CNPJ === cnpj,
    filterRoles: [['CnpjEmit',inf.emit?.CNPJ || dps.prest?.CNPJ],['CnpjDest',dps.toma?.CNPJ]].filter(([,v])=>v===cnpj).map(([k])=>k) };
}
function event(doc, source, cnpj) {
  const proc = doc.procEventoNFe || doc.procEventoCTe;
  if (!proc) return null;
  const e = (proc.evento || proc.eventoCTe)?.infEvento, r = (proc.retEvento || proc.retEventoCTe)?.infEvento;
  const key = str(e?.chNFe || e?.chCTe), type = str(e?.tpEvento);
  if (!validAccessKey(key) || r?.tpEvento !== type || (r?.chNFe || r?.chCTe) !== key ||
    !/^\d{6}$/.test(type) || !['135','155'].includes(str(r?.cStat)) || e?.tpAmb !== '1')
    throw new Error('EVENT_UNVERIFIED');
  // Do not use event parties alone as proof of authorization. It is joined only
  // to an already verified emission within this exact job, source and company.
  return { event: true, source, key, cancel: type === '110111' || (source === 'NFCE' && type === '110112'), type };
}
export function analyzeFiscalXml(bytes, { source, cnpj, period }) {
  if (!MODELS.includes(source) || !dig(cnpj,14) || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(period)) throw new Error('INVALID_SCOPE');
  const doc = safeXml(bytes, source);
  const evt = event(doc, source, cnpj);
  if (evt) return evt;
  const result = source === 'CTE' ? cte(doc, cnpj, period) : source === 'NFSE' ? nfse(doc, cnpj, period) : nfe(doc, source, cnpj, period);
  return { ...result, hash: hash(bytes), issues: result.issues.slice(0, 50),
    issueCount: result.issues.length, signatureVerified: false, schemaVerified: false };
}

import { inflateRawSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_XML_BYTES } from './rules.mjs';

const ORIGIN = 'https://api.sieg.com';
const MAX_ARCHIVE = 24 * 1024 * 1024;
const MAX_RESPONSE = 34 * 1024 * 1024;
const MAX_EXPANDED = 50 * 1024 * 1024;
const MAX_ENTRIES = 500;
const types = { NFE: 1, CTE: 2, NFSE: 3, NFCE: 4 };
const counts = { NFE: 'NFe', CTE: 'CTe', NFSE: 'NFSe', NFCE: 'NFCe' };
const filters = ['CnpjEmit','CnpjDest','CnpjRem','CnpjTom'];
const jwtPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const fail = code => { throw new Error(code); };

async function responseBytes(response, max) {
  const length = Number(response.headers.get('content-length'));
  if (length > max || !response.body) fail('SIEG_RESPONSE_SIZE');
  const chunks = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) fail('SIEG_RESPONSE_SIZE');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function b64(value) {
  if (typeof value !== 'string' || !value.length || value.length > Math.ceil(MAX_ARCHIVE/3)*4 ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) fail('SIEG_ARCHIVE_FORMAT');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || bytes.length > MAX_ARCHIVE) fail('SIEG_ARCHIVE_FORMAT');
  return bytes;
}
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let j=0;j<8;j++) i = i & 1 ? 0xedb88320 ^ (i >>> 1) : i >>> 1;
  return i >>> 0;
});
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/** Strict, bounded ZIP reader. No archive name is ever used as a filesystem path. */
export function unpackSiegXmls(zip) {
  if (!Buffer.isBuffer(zip) || zip.length < 22 || zip.length > MAX_ARCHIVE) fail('SIEG_ARCHIVE_FORMAT');
  let end = -1;
  for (let i=zip.length-22;i>=Math.max(0,zip.length-65557);i--) {
    if (zip.readUInt32LE(i)===0x06054b50 && i+22+zip.readUInt16LE(i+20)===zip.length) { end=i; break; }
  }
  if (end<0 || zip.readUInt16LE(end+4) || zip.readUInt16LE(end+6)) fail('SIEG_ARCHIVE_FORMAT');
  const count=zip.readUInt16LE(end+10), size=zip.readUInt32LE(end+12), offset=zip.readUInt32LE(end+16);
  if (count!==zip.readUInt16LE(end+8) || count>MAX_ENTRIES || offset+size!==end) fail('SIEG_ARCHIVE_FORMAT');
  const result=[], names=new Set(), ranges=[];
  let cursor=offset, expanded=0;
  for (let i=0;i<count;i++) {
    if (cursor+46>end || zip.readUInt32LE(cursor)!==0x02014b50) fail('SIEG_ARCHIVE_FORMAT');
    const flags=zip.readUInt16LE(cursor+8), method=zip.readUInt16LE(cursor+10), crc=zip.readUInt32LE(cursor+16);
    const compressed=zip.readUInt32LE(cursor+20), uncompressed=zip.readUInt32LE(cursor+24);
    const nameLen=zip.readUInt16LE(cursor+28), extra=zip.readUInt16LE(cursor+30), comment=zip.readUInt16LE(cursor+32);
    const disk=zip.readUInt16LE(cursor+34), unixMode=zip.readUInt32LE(cursor+38)>>>16, local=zip.readUInt32LE(cursor+42);
    const next=cursor+46+nameLen+extra+comment;
    if (next>end || disk || (flags & ~0x080e) || ![0,8].includes(method) || !nameLen || nameLen>512 ||
      uncompressed>MAX_XML_BYTES || expanded+uncompressed>MAX_EXPANDED || local+30>offset ||
      zip.readUInt32LE(local)!==0x04034b50 || (unixMode & 0xf000)===0xa000) fail('SIEG_ARCHIVE_UNSAFE');
    const nameBytes=zip.subarray(cursor+46,cursor+46+nameLen);
    const name=nameBytes.toString('utf8');
    if (/^[\\/]|[:\\\u0000-\u001f]/.test(name) || name.split('/').some(part=>part==='..'||part==='.') || names.has(name))
      fail('SIEG_ARCHIVE_UNSAFE');
    names.add(name);
    const localNameLen=zip.readUInt16LE(local+26), localExtra=zip.readUInt16LE(local+28);
    const start=local+30+localNameLen+localExtra, finish=start+compressed;
    if (zip.readUInt16LE(local+6)!==flags || zip.readUInt16LE(local+8)!==method ||
        !zip.subarray(local+30,local+30+localNameLen).equals(nameBytes) || start>offset || finish>offset ||
        ranges.some(([a,b])=>local<b&&finish>a)) fail('SIEG_ARCHIVE_FORMAT');
    ranges.push([local,finish]); expanded+=uncompressed; cursor=next;
    if (name.endsWith('/') && uncompressed===0) continue;
    if (!/\.xml$/i.test(name) || uncompressed===0) fail('SIEG_ARCHIVE_CONTENT');
    const entry=method===0 ? zip.subarray(start,finish) : inflateRawSync(zip.subarray(start,finish), { maxOutputLength: MAX_XML_BYTES });
    if (entry.length!==uncompressed || crc32(entry)!==crc) fail('SIEG_ARCHIVE_CORRUPT');
    result.push(entry);
  }
  if (cursor!==end) fail('SIEG_ARCHIVE_FORMAT');
  return result;
}

function json(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
  catch { return fail('SIEG_RESPONSE_SCHEMA'); }
}
export function decodeSiegDownload(bytes) {
  // Official response: a ZIP encoded in Base64. Accept JSON string or
  // unquoted Base64; reject unrecognized objects instead of treating them as zero.
  const raw=bytes.toString('utf8').trim();
  const encoded=raw.startsWith('"') ? json(bytes) : raw;
  return unpackSiegXmls(b64(encoded));
}

export class SiegClient {
  #key; #token; #expires=0; #lastRequest=new Map();
  constructor({ apiKey = process.env.SIEG_API_KEY, fetcher = globalThis.fetch, wait = sleep, clock = Date.now } = {}) {
    this.#key=typeof apiKey==='string' ? apiKey.trim() : '';
    this.fetcher=fetcher; this.wait=wait; this.clock=clock;
  }
  get configured() { return !!this.#key; }
  async call(path, payload, signal, auth=true) {
    if (!this.configured) fail('SIEG_NOT_CONFIGURED');
    if (auth && (!this.#token || this.#expires<=this.clock())) {
      const bytes=await this.call('create-jwt', undefined, signal, false);
      const body=json(bytes), token=typeof body==='string' ? body : body?.token ?? body?.jwt ?? body?.Token;
      if (typeof token!=='string' || token.length>8192 || !jwtPattern.test(token)) fail('SIEG_AUTH_SCHEMA');
      this.#token=token;
      this.#expires=this.clock()+23*60*60*1000;
    }
    // Conservative shared cadence for both documented endpoint limits.
    const cadence=path==='contar-xmls'?12500:31000;
    const previous=this.#lastRequest.get(path);
    const delay=previous==null?0:Math.max(0,cadence-(this.clock()-previous));
    if (delay) await this.wait(delay, undefined, {signal});
    for (let attempt=0;attempt<3;attempt++) {
      if(this.beforeRequest)await this.beforeRequest(path,signal);
      this.#lastRequest.set(path,this.clock());
      let response;
      try {
        response=await this.fetcher(ORIGIN+'/api/v1/'+path, {
          method:'POST', redirect:'error', signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(60000)]),
          headers:{Accept:'application/json','Content-Type':'application/json',
            ...(auth?{Authorization:'Bearer '+this.#token,'X-API-Key':this.#key}:{'X-Access-Mode':'direct'})},
          ...(payload===undefined?{}:{body:JSON.stringify(payload)})
        });
      } catch { fail('SIEG_NETWORK'); }
      if (response.status===429) {
        await response.body?.cancel().catch(()=>{});
        const retry=Number(response.headers.get('retry-after'));
        if (retry>300) fail('SIEG_RATE_LIMIT');
        if (attempt===2) fail('SIEG_RATE_LIMIT');
        await this.wait(Math.max(31000*2**attempt,Number.isFinite(retry)?retry*1000:0),undefined,{signal});
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(()=>{});
        if (response.status===401 || response.status===403) { this.#token=null; fail('SIEG_AUTH'); }
        fail('SIEG_HTTP');
      }
      return responseBytes(response,path==='baixar-xmls'?MAX_RESPONSE:65536);
    }
    fail('SIEG_RATE_LIMIT');
  }
  payload({cnpj,filter,start,end}) {
    if (!/^\d{14}$/.test(cnpj)||!filters.includes(filter)||!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||start>end)
      fail('SIEG_SCOPE');
    return {[filter]:cnpj,DataEmissaoInicio:start+'T00:00:00.000',DataEmissaoFim:end+'T23:59:59.999'};
  }
  async countAll(scope,signal) {
    const value=json(await this.call('contar-xmls',this.payload(scope),signal));
    const output={};
    for (const [model, name] of Object.entries(counts)) {
      const n=value?.[name];
      if (!Number.isSafeInteger(n)||n<0||n>1000000) fail('SIEG_COUNT_SCHEMA');
      output[model]=n;
    }
    return output;
  }
  async download(scope,skip,signal) {
    if (!Object.hasOwn(types,scope.source)||!Number.isSafeInteger(skip)||skip<0||skip>1000000) fail('SIEG_SCOPE');
    return decodeSiegDownload(await this.call('baixar-xmls',{...this.payload(scope),TipoXml:types[scope.source],Take:50,Skip:skip,
      BaixarEventos:true},signal));
  }
}

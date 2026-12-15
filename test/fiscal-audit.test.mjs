import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFiscalXml, validAccessKey, decimalCents, periodDates } from '../src/fiscal-audit/rules.mjs';
import { decodeSiegDownload, unpackSiegXmls, SiegClient } from '../src/fiscal-audit/sieg.mjs';
import { FiscalAuditService, allowedAuditCompany, fiscalAuditUser, mergeEvidence } from '../src/fiscal-audit/service.mjs';
import { createFiscalAuditRouter } from '../src/fiscal-audit/routes.mjs';
import { canPerform, companyScope } from '../src/platform/policy.mjs';
import { deflateRawSync } from 'node:zlib';
function crc32(bytes) {
  let crc=0xffffffff;
  for(const byte of bytes){crc^=byte;for(let i=0;i<8;i++)crc=crc&1?0xedb88320^(crc>>>1):crc>>>1;}
  return (crc^0xffffffff)>>>0;
}
const cnpj='11222333000181', other='12345678000195', third='33444555000166';
const id='11111111-1111-4111-8111-111111111111', otherId='22222222-2222-4222-8222-222222222222';
const runId='33333333-3333-4333-8333-333333333333';
const period='2026-11', ns='http://www.portalfiscal.inf.br/nfe';
function key(model='55',emit=cnpj,month='2611',number='000000001'){
  const text='31'+month+emit+model+'001'+number+'1'+'12345678';
  let sum=0,w=2;for(let i=text.length-1;i>=0;i--){sum+=Number(text[i])*w;w=w===9?2:w+1;}
  const digit=11-sum%11;
  return text+(digit>=10?0:digit);
}
const amountFields='<vST>0.00</vST><vFCPST>0.00</vFCPST><vFrete>0.00</vFrete><vSeg>0.00</vSeg><vOutro>0.00</vOutro><vII>0.00</vII><vIPI>0.00</vIPI><vIPIDevol>0.00</vIPIDevol><vDesc>0.00</vDesc><vICMSDeson>0.00</vICMSDeson>';
function note({emit=cnpj,dest=other,status='100',vprod='100.00',vnf='100.00',item=true,ind='1',crt='3',
  tax='<ICMS><ICMS00><CST>00</CST></ICMS00></ICMS>',cfop='5102',date='2026-11-20',k=key('55',emit),includeSig=true}={}){
  return Buffer.from(`<nfeProc xmlns="${ns}"><NFe><infNFe Id="NFe${k}"><ide><mod>55</mod><serie>1</serie><nNF>1</nNF><dhEmi>${date}T12:00:00-03:00</dhEmi><tpNF>1</tpNF><idDest>1</idDest><tpAmb>1</tpAmb></ide><emit><CNPJ>${emit}</CNPJ><CRT>${crt}</CRT></emit><dest><CNPJ>${dest}</CNPJ></dest>${item?`<det nItem="1"><prod><CFOP>${cfop}</CFOP><NCM>12345678</NCM><vProd>100.00</vProd><indTot>${ind}</indTot></prod><imposto>${tax}<PIS><PISAliq><CST>01</CST></PISAliq></PIS></imposto></det>`:''}<total><ICMSTot><vProd>${vprod}</vProd><vNF>${vnf}</vNF>${amountFields}</ICMSTot></total></infNFe>${includeSig?'<Signature><SignedInfo><Reference>test</Reference></SignedInfo><SignatureValue>test</SignatureValue></Signature>':''}</NFe><protNFe><infProt><chNFe>${k}</chNFe><cStat>${status}</cStat></infProt></protNFe></nfeProc>`);
}
const analyze=(bytes,scope={})=>analyzeFiscalXml(bytes,{source:'NFE',cnpj,period,...scope});
test('valida chave e competência, valores em centavos, sem afirmar assinatura ou conformidade',()=>{
  assert.equal(validAccessKey(key()),true);assert.equal(validAccessKey(key().slice(0,-1)+'x'),false);
  assert.equal(decimalCents('123.45'),12345n);for(const v of ['', 'NaN','1e5','-1','1.999','1,20'])assert.equal(decimalCents(v),null);
  const doc=analyze(note());assert.equal(doc.status,'active');assert.equal(doc.amountCents,'10000');
  assert.equal(doc.signatureVerified,false);assert.equal(doc.schemaVerified,false);assert.deepEqual(doc.filterRoles,['CnpjEmit']);
  assert.deepEqual(periodDates('2026-12',new Date('2026-12-15T12:00:00Z')),{start:'2026-12-01',end:'2026-12-15'});
});
test('bloqueia documento de outro CNPJ, mês, modelo e chave inválida',()=>{
  assert.throws(()=>analyze(note({emit:other,dest:third})),/XML_COMPANY_SCOPE/);
  assert.throws(()=>analyze(note({date:'2026-10-20'})),/XML_PERIOD_SCOPE/);
  assert.throws(()=>analyze(note({k:'123'})),/XML_KEY/);
  assert.throws(()=>analyze(note(),{source:'NFCE'}),/XML_KEY/);
});
test('não confunde PIS com ICMS, respeita indTot e sinaliza valores e itens ausentes',()=>{
  const valid=analyze(note({crt:'1',tax:'<ICMS><ICMSSN102><CSOSN>102</CSOSN></ICMSSN102></ICMS>'}));
  assert.ok(!valid.issues.some(i=>i.code==='ICMS_CRT'));
  const bad=analyze(note({item:false,vprod:'x',vnf:'x',includeSig:false}));
  assert.ok(['NO_ITEMS','TOTAL_INVALID','SIGNATURE_MISSING'].every(code=>bad.issues.some(i=>i.code===code)));
  assert.ok(!analyze(note({ind:'0',vprod:'0.00',vnf:'0.00'})).issues.some(i=>i.code==='PRODUCT_TOTAL'));
  assert.ok(analyze(note({vnf:'999.99',cfop:'5'})).issues.some(i=>i.code==='NOTE_TOTAL_REVIEW'));
  assert.ok(analyze(note({cfop:'5'})).issues.some(i=>i.code==='CFOP_FORMAT'));
});
test('aceita autorização 150 e distingue evento 135 pela natureza do evento',()=>{
  assert.equal(analyze(note({status:'150'})).status,'active');
  const makeEvent=type=>Buffer.from(`<procEventoNFe xmlns="${ns}"><evento><infEvento><chNFe>${key()}</chNFe><tpEvento>${type}</tpEvento><tpAmb>1</tpAmb></infEvento></evento><retEvento><infEvento><chNFe>${key()}</chNFe><tpEvento>${type}</tpEvento><cStat>135</cStat></infEvento></retEvento></procEventoNFe>`);
  assert.equal(analyze(makeEvent('110110')).cancel,false);
  assert.equal(analyze(makeEvent('110111')).cancel,true);
});
test('rejeita XML malformado, namespace enganoso, entidade externa e limite de bytes',()=>{
  assert.throws(()=>analyze(Buffer.from('<')),/XML_INVALID/);
  assert.throws(()=>analyze(Buffer.from(note().toString().replace(ns,'urn:fake')+'<!--'+ns+'-->')),/XML_INVALID/);
  assert.throws(()=>analyze(Buffer.from('<!DOCTYPE a [<!ENTITY e SYSTEM "file:///tmp/example">]>'+note())),/XML_UNSAFE/);
  assert.throws(()=>analyze(Buffer.alloc(2*1024*1024+1)),/XML_SIZE/);
});
function zip(name,data,{method=0,corrupt=false,oversize=false}={}){
  const n=Buffer.from(name),z=method===8?deflateRawSync(data):data,crc=crc32(data)^(corrupt?1:0);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(method,8);local.writeUInt32LE(crc>>>0,14);local.writeUInt32LE(z.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(n.length,26);
  const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(method,10);central.writeUInt32LE(crc>>>0,16);central.writeUInt32LE(z.length,20);central.writeUInt32LE(oversize?3*1024*1024:data.length,24);central.writeUInt16LE(n.length,28);
  const end=Buffer.alloc(22),offset=local.length+n.length+z.length;end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length+n.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([local,n,z,central,n,end]);
}
test('ZIP em memória: valida tamanho, CRC e rejeita caminhos ou objetos inesperados',()=>{
  const data=note();
  for(const method of [0,8])assert.deepEqual(decodeSiegDownload(Buffer.from(JSON.stringify(zip('doc.xml',data,{method}).toString('base64')))),[data]);
  for(const filename of ['../doc.xml','/doc.xml','folder/../../doc.xml','C:\\doc.xml','doc.exe'])
    assert.throws(()=>unpackSiegXmls(zip(filename,data)),/SIEG_ARCHIVE/);
  assert.throws(()=>unpackSiegXmls(zip('doc.xml',data,{corrupt:true})),/SIEG_ARCHIVE_CORRUPT/);
  assert.throws(()=>unpackSiegXmls(zip('doc.xml',data,{oversize:true})),/SIEG_ARCHIVE_UNSAFE/);
  assert.throws(()=>decodeSiegDownload(Buffer.from('{"unexpected":[]}')),/SIEG_ARCHIVE_FORMAT/);
});
test('SIEG usa endpoint, filtros, token, eventos, paginação e espera sem rede real',async()=>{
  const requests=[],waits=[];let now=100000;
  const s=new SiegClient({apiKey:'fake-test',clock:()=>now,wait:async ms=>{waits.push(ms);now+=ms;},fetcher:async (url,opts)=>{
    requests.push([url,opts]);if(url.endsWith('/create-jwt'))return Response.json({token:'aaa.bbb.ccc'});
    if(url.endsWith('/contar-xmls'))return Response.json({NFe:1,NFCe:0,CTe:0,NFSe:0});
    return Response.json(zip('nfe.xml',note()).toString('base64'));
  }});
  const scope={source:'NFE',cnpj,filter:'CnpjEmit',start:'2026-11-01',end:'2026-11-30'};
  assert.equal((await s.countAll(scope)).NFE,1);
  assert.equal((await s.download(scope,0)).length,1);
  await s.download(scope,50);
  assert.equal(requests.filter(([url])=>url.endsWith('/create-jwt')).length,1);
  const [,opts]=requests.at(-1);assert.equal(opts.redirect,'error');assert.equal(opts.headers['X-API-Key'],'fake-test');
  assert.deepEqual(JSON.parse(opts.body),{CnpjEmit:cnpj,DataEmissaoInicio:'2026-11-01T00:00:00.000',DataEmissaoFim:'2026-11-30T23:59:59.999',TipoXml:1,Take:50,Skip:50,BaixarEventos:true});
  assert.ok(waits.includes(31000));await assert.rejects(s.download({...scope,filter:'any'},0),/SIEG_SCOPE/);
});
const member={_id:id,active:true,role:'member',companyAccessMode:'all',companyCnpjs:[cnpj],visibleCompanyCnpjs:[cnpj,other],moduleGrants:{fiscal:'manage'}};
const a={id,cnpj,active:true,modules:['documentos']},b={id:otherId,cnpj:other,active:true,modules:['documentos']};
test('modo geral de usuário não administrador não amplia a carteira fiscal e restrição prevalece',()=>{
  assert.deepEqual(companyScope(fiscalAuditUser(member)),[cnpj]);
  assert.equal(allowedAuditCompany(member,a),true);assert.equal(allowedAuditCompany(member,b),false);
  assert.equal(allowedAuditCompany({...member,role:'admin'},b),true);
  assert.equal(allowedAuditCompany({...member,role:'admin',hiddenCompanyIds:[otherId]},b),false);
  assert.equal(allowedAuditCompany({...member,active:false},a),false);
});
test('separação de permissões de consulta, execução e aprovação',()=>{
  for(const [level,run,approve] of [['view',false,false],['edit',true,false],['manage',true,true]]){
    const u={...member,moduleGrants:{fiscal:level}};assert.equal(canPerform(u,'fiscal','fiscalAuditRead'),true);
    assert.equal(canPerform(u,'fiscal','fiscalAuditRun'),run);assert.equal(canPerform(u,'fiscal','fiscalAuditApprove'),approve);
  }
  assert.equal(canPerform({...member,moduleGrants:{fiscal:{level:'manage',blockedActions:['fiscalAuditRead']}}},'fiscal','fiscalAuditApprove'),false);
});
test('conciliação distingue ausência em origem de ausência de documento e não declara conformidade',()=>{
  const local={amount_cents:'10000',status:'active',questor:1,issue_count:0,issues_json:[]};
  const incomplete=mergeEvidence(local,null,false);
  assert.deepEqual(incomplete.issues.map(i=>i.code),['XML_UNAVAILABLE']);
  assert.ok(!incomplete.issues.some(i=>i.code==='NOT_SIEG'));
  const compared=mergeEvidence(local,{amount_cents:'12000',status:'cancelled',issue_count:0,issues_json:[]},true);
  assert.deepEqual(compared.issues.map(i=>i.code),['VALUE_MISMATCH','STATUS_MISMATCH']);
});
test('rotas e lote rejeitam empresa de outra carteira antes de enfileirar',async()=>{
  const service=new FiscalAuditService({platformStore:{pool:{}},clients:{get:async v=>v===id?a:b},sieg:{configured:false}});
  let ran=0;service.start=async()=>{ran++;return{id};};
  const router=createFiscalAuditRouter(service),call=(route,method,body={})=>router({req:{url:route+'?period='+period,method},route,user:member,send:(_res,status,value)=>({status,value}),readBody:async()=>body});
  await assert.rejects(call('/fiscal/audit/companies/'+otherId+'/run','POST'),e=>e.status===404);
  await assert.rejects(call('/fiscal/audit/batch','POST',{companyIds:[id,otherId]}),e=>e.status===404);
  assert.equal(ran,0);
  const response=await call('/fiscal/audit/companies/'+id+'/run','POST');assert.equal(response.status,202);assert.equal(ran,1);
});
test('cobrança exige confirmação e revisão de pendência; criação e vínculo usam mesma transação',async()=>{
  const logs=[],updates=[];let existing=null,review='reviewed';
  const db={execute:async(sql,args)=>{
    if(sql.includes('FROM platform_users'))return [[{id,role:'member',active:1,company_cnpjs:[cnpj],module_grants:{fiscal:'manage'}}]];
    if(sql.includes('FROM platform_client_restrictions'))return [[]];
    if(sql.includes('SELECT r.*,s.request_id'))return [[{id:runId,state:'partial',request_id:existing,review_json:{outcome:review}}]];
    updates.push([sql,args]);return [[]];
  }};
  const service=new FiscalAuditService({platformStore:{pool:{},insertAudit:async(...args)=>logs.push(args)},clients:{find:async()=>a},sieg:{configured:false},
    documentRequests:{create:async(clientId,input,actorId,verify,after)=>{await verify(db);assert.equal(clientId,id);assert.equal(input.department,'fiscal');await after(db,'request-1');return{id:'request-1'};}}});
  const body={runId,description:'Documento confirmado em revisão externa.',confirmed:true,dueDate:null};
  await assert.rejects(service.requestDocuments(member,a,period,{...body,confirmed:false}),e=>e.status===400);
  await assert.rejects(service.requestDocuments(member,a,period,body),e=>e.code==='FISCAL_AUDIT_REVIEW_REQUIRED');
  review='missing_confirmed';
  const request=await service.requestDocuments(member,a,period,body);assert.equal(request.id,'request-1');assert.equal(logs.length,1);
  assert.equal(updates.at(-1)[1][0],'request-1');existing='request-1';
  await assert.rejects(service.requestDocuments(member,a,period,body),e=>e.code==='FISCAL_AUDIT_REQUEST_EXISTS');
});

test('roteador da plataforma exige sessão e CSRF; carteira geral não vaza para outras rotas fiscais',async()=>{
  const {createPlatformRouter}=await import('../src/platform/routes.mjs');
  const {Readable}=await import('node:stream');
  const seen=[];
  const store={findSession:async()=>({userId:member._id,csrfToken:'valid-test'}),findUserById:async()=>member,scopeUser:async u=>u};
  const router=createPlatformRouter({store,fiscalAudit:async ctx=>{seen.push(ctx.user);return ctx.send(ctx.res,200,{ok:true});},
    fiscalReader:async ctx=>{seen.push(ctx.user);return ctx.send(ctx.res,200,{ok:true});}});
  async function call(route,method='GET',cookie=true,csrf='valid-test'){
    const req=Readable.from(method==='GET'?[]:[Buffer.from('{}')]);req.url='/v1/platform'+route;req.method=method;
    req.headers={'content-type':'application/json','x-csrf-token':csrf,...(cookie?{cookie:'tributo_session='+'a'.repeat(64)}:{})};
    const result={};await router(req,{writeHead(code){result.status=code;},end(value){result.body=JSON.parse(value);}},req.url);return result;
  }
  assert.equal((await call('/fiscal/audit','GET',false)).status,401);
  assert.equal((await call('/fiscal/audit/companies/'+id+'/run','POST',true,'wrong')).status,403);
  assert.equal(seen.length,0);
  assert.equal((await call('/fiscal/audit')).status,200);
  assert.equal((await call('/fiscal/portfolio')).status,200);
  assert.ok(seen.every(u=>u.companyAccessMode==='selected'&&companyScope(u).length===1));
});

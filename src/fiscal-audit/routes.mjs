import { ApiError } from '../api/validation.mjs';
import { validPeriod } from './rules.mjs';
import { fiscalAuditUser } from './service.mjs';

const companyRoute=/^\/fiscal\/audit\/companies\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:\/(run|review|request))?$/i;
const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const bad=()=>{throw new ApiError(400,'FISCAL_AUDIT_INPUT','Revise os filtros ou campos da auditoria.');};
function query(req,allowed) {
  const params=new URL(req.url,'http://localhost').searchParams;
  if([...params.keys()].some(k=>!allowed.includes(k)||params.getAll(k).length!==1))bad();
  const period=params.get('period');
  if(!validPeriod(period))bad();
  const out={period};
  for(const [name,def,max] of [['page',1,100000],['limit',25,100]]) {
    const v=params.get(name)??String(def);
    if(!/^[1-9]\d*$/.test(v)||Number(v)>max)bad();
    out[name]=Number(v);
  }
  out.q=(params.get('q')||'').trim();if(out.q.length>120||/[\u0000-\u001f]/.test(out.q))bad();
  out.filter=params.get('filter')||'all';if(!['all','alerts','missing'].includes(out.filter))bad();
  return out;
}
export function createFiscalAuditRouter(service) {
  return async({req,res,route,user,send,readBody})=>{
    user=fiscalAuditUser(user);
    if(route==='/fiscal/audit'&&req.method==='GET') {
      const filters=query(req,['period','page','limit','q']);
      return send(res,200,await service.portfolio(user,filters.period,filters));
    }
    if(route==='/fiscal/audit/batch'&&req.method==='POST') {
      const {period}=query(req,['period']),input=await readBody(req,4096);
      if(!input||Object.keys(input).length!==1||!Array.isArray(input.companyIds)||!input.companyIds.length||
        input.companyIds.length>25||input.companyIds.some(id=>typeof id!=='string'||!uuid.test(id))||
        new Set(input.companyIds.map(id=>id.toLowerCase())).size!==input.companyIds.length)bad();
      // All identities must be authorized before enqueuing any company.
      const companies=[];
      for(const id of input.companyIds)companies.push(await service.company(user,id,'fiscalAuditRun'));
      const runs=[];
      for(const client of companies) {
        try{runs.push({companyId:client.id,run:await service.start(user,client,period)});}
        catch(e){if(e.status!==429)throw e;runs.push({companyId:client.id,error:e.code});}
      }
      return send(res,202,{runs});
    }
    const match=companyRoute.exec(route);
    if(!match)throw new ApiError(404,'FISCAL_AUDIT_NOT_FOUND','Auditoria não encontrada.');
    const [,id,action]=match;
    if(!action&&req.method==='GET'){
      const filters=query(req,['period','page','limit','filter']);
      const client=await service.company(user,id);
      return send(res,200,await service.detail(user,client,filters.period,filters));
    }
    if(req.method!=='POST'||!action)throw new ApiError(405,'METHOD_NOT_ALLOWED','Método não permitido.');
    const {period}=query(req,['period']);
    const client=await service.company(user,id,action==='run'?'fiscalAuditRun':'fiscalAuditApprove');
    const input=await readBody(req,4096);
    if(action==='run'){
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length)bad();
      return send(res,202,{run:await service.start(user,client,period)});
    }
    if(action==='review')return send(res,200,await service.review(user,client,period,input));
    return send(res,201,{request:await service.requestDocuments(user,client,period,input)});
  };
}

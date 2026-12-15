import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError } from '../api/validation.mjs';
import { canPerform } from '../platform/policy.mjs';
import { visibleIdentity, assertVisibilityMember } from '../clients/visibility.mjs';
import { MODELS, RULE_VERSION, validPeriod, periodDates, validAccessKey, analyzeFiscalXml } from './rules.mjs';

const activeStates = ['queued','running'];
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const numeric = /^\d{14}$/;
const safeCodes = /^[A-Z][A-Z0-9_]{2,70}$/;
const hash = s => createHash('sha256').update(s).digest('hex');
const fail = (status, code, message) => { throw new ApiError(status,code,message); };
const parse = (v, fallback) => { try { return typeof v==='string' ? JSON.parse(v) : v??fallback; } catch { return fallback; } };
const flag = (code,message,level='review') => ({code,message,level});
const asMoney = v => v==null ? null : /^\d{1,17}$/.test(String(v)) ? String(BigInt(v)) : null;
const iso = v => v instanceof Date ? v.toISOString() : v ?? null;
const schemas = [
  `CREATE TABLE IF NOT EXISTS platform_fiscal_audit_rate (
    endpoint VARCHAR(32) PRIMARY KEY, next_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS platform_fiscal_audit_runs (
    id CHAR(36) PRIMARY KEY, client_id CHAR(36) NOT NULL, company_cnpj CHAR(14) NOT NULL,
    competence CHAR(7) NOT NULL, actor_id CHAR(36) NOT NULL, state VARCHAR(24) NOT NULL,
    rule_version VARCHAR(32) NOT NULL, progress_json JSON NULL, result_json JSON NULL,
    review_json JSON NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    finished_at DATETIME(3) NULL, KEY idx_audit_queue(state,created_at),
    KEY idx_audit_scope(client_id,competence,created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS platform_fiscal_audit_scopes (
    client_id CHAR(36) NOT NULL, company_cnpj CHAR(14) NOT NULL, competence CHAR(7) NOT NULL, current_run CHAR(36) NULL,
    request_id CHAR(36) NULL, PRIMARY KEY(client_id,company_cnpj,competence)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS platform_fiscal_audit_observations (
    run_id CHAR(36) NOT NULL, source VARCHAR(4) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    document_key VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    origin VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, status VARCHAR(24) NOT NULL,
    amount_cents VARCHAR(20) NULL, own TINYINT(1) NOT NULL DEFAULT 0, series SMALLINT UNSIGNED NULL,
    note_number INT UNSIGNED NULL, questor TINYINT(1) NOT NULL DEFAULT 0,
    content_hash CHAR(64) NULL, issues_json JSON NOT NULL, issue_count INT UNSIGNED NOT NULL,
    PRIMARY KEY(run_id,source,document_key,origin), KEY idx_audit_sequence(run_id,origin,own,source,series,note_number)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS platform_fiscal_audit_events (
    run_id CHAR(36) NOT NULL, source VARCHAR(4) NOT NULL, key_hash CHAR(64) NOT NULL,
    PRIMARY KEY(run_id,source,key_hash)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS platform_fiscal_audit_findings (
    run_id CHAR(36) NOT NULL, source VARCHAR(4) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    document_key VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    local_present TINYINT(1) NOT NULL, sieg_present TINYINT(1) NOT NULL, questor_present TINYINT(1) NOT NULL,
    local_amount VARCHAR(20) NULL, sieg_amount VARCHAR(20) NULL, local_status VARCHAR(24) NULL,
    sieg_status VARCHAR(24) NULL, sieg_hash CHAR(64) NULL, issues_json JSON NOT NULL, issue_count INT UNSIGNED NOT NULL,
    PRIMARY KEY(run_id,source,document_key), KEY idx_audit_alerts(run_id,issue_count)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

export function fiscalAuditUser(user) {
  // An administrative all-mode flag in another module must not broaden the fiscal portfolio.
  return user?.role==='admin' ? user : { ...user, companyAccessMode:'selected',
    companyCnpjs:Array.isArray(user?.companyCnpjs)?user.companyCnpjs:[] };
}
export function allowedAuditCompany(user,client) {
  return Boolean(user?.active && client?.active && numeric.test(client.cnpj||'') &&
    visibleIdentity(user,client.id) && visibleIdentity(user,client.cnpj) &&
    !user.hiddenCompanyCnpjs?.includes(client.cnpj) &&
    (user.role==='admin' || user.companyCnpjs?.includes(client.cnpj)));
}
function permission(user,action) {
  if (!canPerform(user,'fiscal','fiscalDocumentsRead') || !canPerform(user,'fiscal',action))
    fail(403,'FISCAL_AUDIT_FORBIDDEN','Sem permissão para esta operação de auditoria fiscal.');
}
function verifyPeriod(period, clock) {
  if (!validPeriod(period,clock())) fail(400,'FISCAL_AUDIT_PERIOD','Selecione uma competência válida, não futura.');
}
function exactObject(value, allowed) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).some(k=>!allowed.includes(k)))
    fail(400,'FISCAL_AUDIT_INPUT','Revise os campos da solicitação.');
}
function cleanNote(v) {
  if (typeof v!=='string' || v.trim().length<10 || v.trim().length>500 || /[\u0000-\u001f\u007f]/.test(v))
    fail(400,'FISCAL_AUDIT_NOTE','Informe uma justificativa de 10 a 500 caracteres.');
  return v.trim();
}
function view(row) {
  if (!row?.id) return null;
  return { id:row.id,state:row.state,ruleVersion:row.rule_version,createdAt:iso(row.created_at),
    updatedAt:iso(row.updated_at),finishedAt:iso(row.finished_at),
    progress:parse(row.progress_json,{}),result:parse(row.result_json,null),review:parse(row.review_json,null) };
}
function localEvidence(row, cnpj, period) {
  const issues=[];
  const key=String(row.document_key||'');
  const source=row.source;
  // Keep unsafe identities out of the audit listing altogether. The caller counts rejects.
  if (!MODELS.includes(source) || !([row.provider_cnpj,row.recipient_cnpj,row.intermediary_cnpj,
    row.freight_payer_cnpj,row.sender_cnpj,row.dispatcher_cnpj,row.receiver_cnpj].includes(cnpj)) ||
    (source==='NFSE' ? !/^(?:\d{50}|QNFSE_[a-f\d]{64})$/.test(key) : !/^\d{44}$/.test(key))) return null;
  const amount=asMoney(row.amount_cents);
  if (source!=='NFSE' && !validAccessKey(key)) issues.push(flag('LOCAL_KEY','Chave fiscal local requer conferência'));
  if (row.competence!==period || !row.issued_at) issues.push(flag('LOCAL_ISSUANCE','Emissão ou competência não confirmada'));
  if (amount===null) issues.push(flag('LOCAL_TOTAL','Valor não confirmado no registro local'));
  if (!['active','cancelled','substituted'].includes(row.status)) issues.push(flag('LOCAL_STATUS','Situação do documento não confirmada'));
  if (source==='NFSE' && key.startsWith('QNFSE_')) issues.push(flag('MUNICIPAL_REFERENCE','Identidade municipal: conciliação por chave nacional não disponível','info'));
  return {source,key,origin:'local',status:['active','cancelled','substituted'].includes(row.status)?row.status:'unknown',
    amountCents:amount,questor:Boolean(Number(row.questor)),issues,issueCount:issues.length};
}
export function mergeEvidence(local,sieg,siegComplete) {
  const issues=[...parse(local?.issues_json,[]),...parse(sieg?.issues_json,[])];
  let count=Number(local?.issue_count||0)+Number(sieg?.issue_count||0);
  const add=(code,message,level='review')=>{issues.push(flag(code,message,level));count++;};
  if (sieg && !local) add('NOT_LOCAL','XML identificado na SIEG sem registro local correspondente; verificar coleta/importação.');
  if (sieg && !local?.questor) add('QUESTOR_SOURCE_NOT_FOUND','Origem Questor não identificada; conferir escrituração no sistema contábil.');
  if (local && !sieg && siegComplete) add('NOT_SIEG','Registro local sem correspondência na coleta SIEG; investigar a cobertura da origem.');
  if (local && !sieg && !siegComplete) add('XML_UNAVAILABLE','XML ou coleta SIEG ainda não confirmados.','info');
  if (local && sieg) {
    if (local.amount_cents!=null && sieg.amount_cents!=null && local.amount_cents!==sieg.amount_cents)
      add('VALUE_MISMATCH','Valor do documento difere entre as origens.');
    if (['active','cancelled','substituted'].includes(local.status) && ['active','cancelled','substituted'].includes(sieg.status) && local.status!==sieg.status)
      add('STATUS_MISMATCH','Situação do documento difere entre as origens.');
  }
  return {issues:issues.slice(0,60),count};
}

export class FiscalAuditService {
  constructor({platformStore,clients,questor,gobCollection,documentRequests,sieg,clock=()=>new Date()}) {
    this.platform=platformStore;this.pool=platformStore.pool;this.clients=clients;this.questor=questor;
    this.gob=gobCollection;this.documentRequests=documentRequests;this.sieg=sieg;this.clock=clock;
    this.sieg.beforeRequest=(path,signal)=>this.reserveRate(path,signal);
  }
  async initialize() { for (const schema of schemas) await this.pool.query(schema); }
  async reserveRate(path,signal) {
    // Shared across restarts/processes on this database, under the worker's advisory lock.
    const delays={'create-jwt':31000,'contar-xmls':12500,'baixar-xmls':31000};
    if(!Object.hasOwn(delays,path)||!this.workerDb)throw new Error('SIEG_RATE_SCOPE');
    const [[row]]=await this.workerDb.execute(`SELECT GREATEST(0,TIMESTAMPDIFF(MICROSECOND,UTC_TIMESTAMP(3),next_at)/1000) AS wait_ms
      FROM platform_fiscal_audit_rate WHERE endpoint=?`,[path]);
    const delay=Number(row?.wait_ms||0);
    if(delay)await sleep(Math.ceil(delay),undefined,{signal});
    signal?.throwIfAborted();
    await this.workerDb.execute(`INSERT INTO platform_fiscal_audit_rate(endpoint,next_at) VALUES(?,TIMESTAMPADD(MICROSECOND,?,UTC_TIMESTAMP(3)))
      ON DUPLICATE KEY UPDATE next_at=VALUES(next_at)`,[path,delays[path]*1000]);
  }
  async company(user,id,action='fiscalAuditRead') {
    permission(user,action);
    if (!uuid.test(id)) fail(404,'FISCAL_AUDIT_COMPANY','Empresa não encontrada.');
    const client=await this.clients.get(id);
    if (!allowedAuditCompany(user,client)) fail(404,'FISCAL_AUDIT_COMPANY','Empresa não encontrada.');
    return client;
  }
  async lockedCompany(connection,user,client,action) {
    const current=await this.clients.find(connection,client.id,true,true);
    const [[row]]=await connection.execute('SELECT id,role,active,company_cnpjs,module_grants FROM platform_users WHERE id=? FOR UPDATE',[user._id]);
    if (!row) fail(403,'FISCAL_AUDIT_FORBIDDEN','Acesso revogado.');
    const live={_id:row.id,role:row.role,active:Boolean(Number(row.active)),companyCnpjs:parse(row.company_cnpjs,[]),moduleGrants:parse(row.module_grants,{})};
    permission(live,action);
    if (!allowedAuditCompany(live,current) || current.cnpj!==client.cnpj)
      fail(404,'FISCAL_AUDIT_COMPANY','Empresa não encontrada.');
    await assertVisibilityMember(connection,current.id,user._id);
    return current;
  }
  async portfolio(user,period,{page=1,limit=25,q=''}={}) {
    permission(user,'fiscalAuditRead');verifyPeriod(period,this.clock);
    const assigned=user.role==='admin'?null:(user.companyCnpjs||[]).filter(c=>numeric.test(c)&&!user.hiddenCompanyCnpjs?.includes(c));
    if (assigned && !assigned.length) return {companies:[],total:0,page,hasMore:false,siegConfigured:this.sieg.configured};
    const predicate=`c.active=1 AND NOT EXISTS (SELECT 1 FROM platform_client_restrictions v
      WHERE v.client_id=c.id AND NOT EXISTS (SELECT 1 FROM platform_client_visibility_members m WHERE m.client_id=c.id AND m.user_id=?))`
      +(assigned?' AND c.cnpj IN ('+assigned.map(()=>'?').join(',')+')':'')
      +(q?' AND (LOCATE(?,c.name)>0 OR LOCATE(?,c.cnpj)>0)':'');
    const args=[user._id,...(assigned||[]),...(q?[q,q.replace(/[.\\/-]/g,'')]:[])];
    const total=await this.platform.count('SELECT COUNT(*) AS n FROM platform_companies c WHERE '+predicate,args);
    const rows=await this.platform.rows(`SELECT c.id,c.cnpj,c.name,r.id AS run_id,r.state,r.updated_at,r.result_json,
      s.request_id FROM platform_companies c LEFT JOIN platform_fiscal_audit_scopes s ON s.client_id=c.id AND s.company_cnpj=c.cnpj AND s.competence=?
      LEFT JOIN platform_fiscal_audit_runs r ON r.id=s.current_run AND r.client_id=c.id AND r.company_cnpj=c.cnpj AND r.competence=s.competence
      WHERE ${predicate} ORDER BY c.name,c.id LIMIT ? OFFSET ?`,[period,...args,String(limit),String((page-1)*limit)]);
    return {companies:rows.filter(row=>allowedAuditCompany(user,{...row,active:true})).map(r=>({id:r.id,cnpj:r.cnpj,name:r.name,
      state:r.state||'not_run',updatedAt:iso(r.updated_at),result:parse(r.result_json,null),requestId:r.request_id||null})),
      total,page,hasMore:page*limit<total,siegConfigured:this.sieg.configured};
  }
  async start(user,client,period) {
    verifyPeriod(period,this.clock);
    return this.platform.transaction(async db=>{
      await this.lockedCompany(db,user,client,'fiscalAuditRun');
      await db.execute(`INSERT INTO platform_fiscal_audit_scopes(client_id,company_cnpj,competence) VALUES(?,?,?)
        ON DUPLICATE KEY UPDATE client_id=VALUES(client_id)`,[client.id,client.cnpj,period]);
      const [[scope]]=await db.execute('SELECT current_run FROM platform_fiscal_audit_scopes WHERE client_id=? AND company_cnpj=? AND competence=? FOR UPDATE',[client.id,client.cnpj,period]);
      if (scope.current_run) {
        const [[prior]]=await db.execute('SELECT * FROM platform_fiscal_audit_runs WHERE id=? AND client_id=? AND competence=? AND company_cnpj=? FOR UPDATE',[scope.current_run,client.id,period,client.cnpj]);
        if (prior&&activeStates.includes(prior.state)) return view(prior);
        if (prior&&this.clock().getTime()-new Date(prior.created_at).getTime()<60000)
          fail(429,'FISCAL_AUDIT_COOLDOWN','Aguarde um minuto entre auditorias da mesma competência.');
      }
      // Bound queued work per actor, independently of browser-side controls.
      const [[pending]]=await db.execute("SELECT COUNT(*) AS n FROM platform_fiscal_audit_runs WHERE actor_id=? AND state IN ('queued','running')",[user._id]);
      if (Number(pending.n)>=100) fail(429,'FISCAL_AUDIT_QUEUE_LIMIT','Aguarde a fila atual de auditorias.');
      const id=randomUUID(), now=this.clock();
      await db.execute(`INSERT INTO platform_fiscal_audit_runs(id,client_id,company_cnpj,competence,actor_id,state,rule_version,created_at,updated_at)
        VALUES(?,?,?,?,?,'queued',?,?,?)`,[id,client.id,client.cnpj,period,user._id,RULE_VERSION,now,now]);
      await db.execute('UPDATE platform_fiscal_audit_scopes SET current_run=? WHERE client_id=? AND company_cnpj=? AND competence=?',[id,client.id,client.cnpj,period]);
      await this.platform.insertAudit(db,'fiscal.audit.enqueue',user._id,client.id,{runId:id,competence:period,ruleVersion:RULE_VERSION});
      return {id,state:'queued',ruleVersion:RULE_VERSION,createdAt:now.toISOString()};
    });
  }
  async current(client,period) {
    return this.platform.one(`SELECT r.*,s.request_id FROM platform_fiscal_audit_scopes s JOIN platform_fiscal_audit_runs r
      ON r.id=s.current_run AND r.client_id=s.client_id AND r.company_cnpj=s.company_cnpj AND r.competence=s.competence
      WHERE s.client_id=? AND s.competence=? AND s.company_cnpj=?`,[client.id,period,client.cnpj]);
  }
  async detail(user,client,period,{page=1,limit=25,filter='all'}={}) {
    verifyPeriod(period,this.clock);
    const row=await this.current(client,period);
    if (!row) return {run:null,notes:[],total:0,page,hasMore:false,siegConfigured:this.sieg.configured};
    const where='run_id=?'+({all:'',alerts:' AND issue_count>0',missing:' AND (local_present=0 OR questor_present=0 OR sieg_present=0)'}[filter]);
    const total=await this.platform.count('SELECT COUNT(*) AS n FROM platform_fiscal_audit_findings WHERE '+where,[row.id]);
    const notes=await this.platform.rows(`SELECT source,document_key,local_present,sieg_present,questor_present,local_amount,sieg_amount,
      local_status,sieg_status,sieg_hash,issues_json,issue_count FROM platform_fiscal_audit_findings WHERE ${where}
      ORDER BY source,document_key LIMIT ? OFFSET ?`,[row.id,String(limit),String((page-1)*limit)]);
    const history=await this.platform.rows(`SELECT id,state,rule_version,created_at,finished_at,review_json FROM platform_fiscal_audit_runs
      WHERE client_id=? AND competence=? AND company_cnpj=? ORDER BY created_at DESC LIMIT 20`,[client.id,period,client.cnpj]);
    let request=null;
    if (row.request_id) {
      try { request=(await this.documentRequests.detail(client.id,row.request_id,'fiscal')).item; }
      catch(e) { if (e?.status!==404) throw e; }
    }
    return {run:view(row),notes:notes.map(n=>({source:n.source,key:n.document_key,local:!!Number(n.local_present),sieg:!!Number(n.sieg_present),
      questor:!!Number(n.questor_present),localAmount:n.local_amount,siegAmount:n.sieg_amount,localStatus:n.local_status,siegStatus:n.sieg_status,
      hash:n.sieg_hash||null,issues:parse(n.issues_json,[]),issueCount:Number(n.issue_count)})),total,page,hasMore:page*limit<total,
      history:history.map(h=>({id:h.id,state:h.state,ruleVersion:h.rule_version,createdAt:iso(h.created_at),finishedAt:iso(h.finished_at),review:parse(h.review_json,null)})),
      request,siegConfigured:this.sieg.configured};
  }
  async lockRun(db,client,period,runId) {
    const [[row]]=await db.execute(`SELECT r.*,s.request_id FROM platform_fiscal_audit_scopes s JOIN platform_fiscal_audit_runs r
      ON r.id=s.current_run AND r.client_id=s.client_id AND r.company_cnpj=s.company_cnpj AND r.competence=s.competence
      WHERE s.client_id=? AND s.competence=? AND s.company_cnpj=? FOR UPDATE`,[client.id,period,client.cnpj]);
    if (!row||row.id!==runId||!['review','partial'].includes(row.state))
      fail(409,'FISCAL_AUDIT_STALE','A auditoria mudou ou ainda não terminou. Atualize o painel.');
    return row;
  }
  async review(user,client,period,input) {
    exactObject(input,['runId','outcome','note']);verifyPeriod(period,this.clock);
    if (!uuid.test(input.runId||'')||!['reviewed','no_movement','missing_confirmed'].includes(input.outcome))
      fail(400,'FISCAL_AUDIT_INPUT','Selecione o resultado da revisão.');
    const note=cleanNote(input.note);
    return this.platform.transaction(async db=>{
      await this.lockedCompany(db,user,client,'fiscalAuditApprove');
      const run=await this.lockRun(db,client,period,input.runId);
      const result=parse(run.result_json,{});
      if (input.outcome==='no_movement' && (run.state!=='review'||result?.totals?.documents!==0))
        fail(409,'FISCAL_AUDIT_MOVEMENT','Não é possível confirmar ausência de movimento sem cobertura e contagem compatíveis.');
      if (input.outcome==='reviewed' && run.state!=='review')
        fail(409,'FISCAL_AUDIT_INCOMPLETE','A auditoria está incompleta. Registre apenas pendência confirmada manualmente.');
      const review={outcome:input.outcome,note,actorId:user._id,at:this.clock().toISOString()};
      await db.execute('UPDATE platform_fiscal_audit_runs SET review_json=?,updated_at=? WHERE id=?',[JSON.stringify(review),this.clock(),run.id]);
      await this.platform.insertAudit(db,'fiscal.audit.review',user._id,client.id,{runId:run.id,competence:period,outcome:input.outcome});
      return {review};
    });
  }
  async requestDocuments(user,client,period,input) {
    exactObject(input,['runId','description','dueDate','confirmed']);verifyPeriod(period,this.clock);
    if (!uuid.test(input.runId||'')||input.confirmed!==true) fail(400,'FISCAL_AUDIT_CONFIRM','Confirme a cobrança manualmente.');
    const description=cleanNote(input.description);
    if (input.dueDate!=null && typeof input.dueDate!=='string') fail(400,'FISCAL_AUDIT_INPUT','Prazo inválido.');
    let runId;
    return this.documentRequests.create(client.id,{department:'fiscal',purpose:'regularizacao',
      title:'Documentos fiscais pendentes · '+period,description,dueDate:input.dueDate??null},user._id,async db=>{
      const current=await this.lockedCompany(db,user,client,'fiscalAuditApprove');
      if (!current.modules?.includes('documentos')) fail(409,'CLIENT_MODULE_DISABLED','O módulo Documentos do App Cliente deve estar ativo.');
      const run=await this.lockRun(db,client,period,input.runId);
      if (run.request_id) fail(409,'FISCAL_AUDIT_REQUEST_EXISTS','Já existe uma cobrança para esta empresa e competência.');
      if (parse(run.review_json,{}).outcome!=='missing_confirmed') fail(409,'FISCAL_AUDIT_REVIEW_REQUIRED','Confirme a ausência do documento na revisão antes de cobrar.');
      runId=run.id;
    },async(db,id)=>{
      await db.execute('UPDATE platform_fiscal_audit_scopes SET request_id=? WHERE client_id=? AND company_cnpj=? AND competence=?',[id,client.id,client.cnpj,period]);
      await this.platform.insertAudit(db,'fiscal.audit.request',user._id,client.id,{runId,competence:period,requestId:id});
    });
  }
  async authorized(run) {
    const user=await this.platform.findUserById(run.actor_id);
    if (!user?.active) throw new Error('AUDIT_ACCESS_REVOKED');
    const scoped=fiscalAuditUser(await this.platform.scopeUser(user));
    const client=await this.clients.get(run.client_id);
    if (!canPerform(scoped,'fiscal','fiscalDocumentsRead') || !canPerform(scoped,'fiscal','fiscalAuditRun') ||
      !allowedAuditCompany(scoped,client) || client.cnpj!==run.company_cnpj) throw new Error('AUDIT_ACCESS_REVOKED');
    return client;
  }
  async progress(run,state) {
    await this.workerDb.execute("UPDATE platform_fiscal_audit_runs SET progress_json=?,updated_at=? WHERE id=? AND state='running'",[JSON.stringify(state),this.clock(),run.id]);
  }
  async observations(run,notes) {
    if (!notes.length) return;
    // Origin is server determined; no XML bytes or provider file names are persisted.
    const fields=notes.map(n=>[run.id,n.source,n.key,n.origin||'sieg',n.status,n.amountCents??null,Number(!!n.own),
      n.series??null,n.number??null,Number(!!n.questor),n.hash??null,JSON.stringify(n.issues),n.issueCount]);
    await this.workerDb.execute(`INSERT INTO platform_fiscal_audit_observations(run_id,source,document_key,origin,status,amount_cents,own,series,note_number,questor,content_hash,issues_json,issue_count)
      VALUES ${fields.map(()=>'(?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}
      ON DUPLICATE KEY UPDATE
      issues_json=IF(content_hash<>VALUES(content_hash) AND JSON_SEARCH(issues_json,'one','DUPLICATE_CONTENT') IS NULL,
        JSON_ARRAY_APPEND(issues_json,'$',JSON_OBJECT('code','DUPLICATE_CONTENT','message','Conteúdo XML diferente para a mesma chave','level','review')),issues_json),
      issue_count=GREATEST(issue_count,JSON_LENGTH(issues_json))`,fields.flat());
  }
  async local(run,state,signal) {
    let after='';
    for (;;) {
      signal.throwIfAborted();await this.authorized(run);
      const rows=await this.platform.rows(`SELECT d.id,d.source,d.document_key,d.issued_at,d.competence,d.provider_cnpj,d.recipient_cnpj,
        d.intermediary_cnpj,d.freight_payer_cnpj,d.sender_cnpj,d.dispatcher_cnpj,d.receiver_cnpj,d.amount_cents,d.status,
        EXISTS(SELECT 1 FROM platform_questor_documents q WHERE q.company_cnpj=d.company_cnpj AND q.client_id=?
          AND q.source=d.source AND q.document_key=d.document_key) AS questor
        FROM documents d WHERE d.company_cnpj=? AND d.competence=? AND d.id>? AND d.issued_at IS NOT NULL
        ORDER BY d.id LIMIT 250`,[run.client_id,run.company_cnpj,run.competence,after]);
      if (!rows.length) break;
      const notes=rows.map(row=>localEvidence(row,run.company_cnpj,run.competence)).filter(Boolean);
      state.localCount+=notes.length;state.rejected+=rows.length-notes.length;
      await this.observations(run,notes);after=rows.at(-1).id;
      await this.progress(run,state);
    }
  }
  async collectSieg(run,state,signal) {
    if (!this.sieg.configured) {state.siegStatus='not_configured';return false;}
    const {start,end}=periodDates(run.competence,this.clock());
    const filterModels={CnpjEmit:MODELS,CnpjDest:MODELS,CnpjRem:['CTE'],CnpjTom:['CTE']};
    let complete=true;
    for (const [filter,models] of Object.entries(filterModels)) {
      signal.throwIfAborted();await this.authorized(run);
      const scope={cnpj:run.company_cnpj,filter,start,end};
      const before=await this.sieg.countAll(scope,signal);
      for (const source of models) {
        const expected=before[source];
        state.expected+=expected;
        if (expected>100000) {state.errors.push('SIEG_VOLUME_LIMIT');complete=false;continue;}
        const seen=new Set();
        for(let skip=0;skip<expected;skip+=50) {
          signal.throwIfAborted();await this.authorized(run);
          const xmls=await this.sieg.download({...scope,source},skip,signal);
          const notes=[];let emissions=0;
          for(const bytes of xmls) {
            try {
              const n=analyzeFiscalXml(bytes,{source,cnpj:run.company_cnpj,period:run.competence});
              if(n.event) {
                if(n.cancel) await this.workerDb.execute('INSERT IGNORE INTO platform_fiscal_audit_events(run_id,source,key_hash) VALUES(?,?,?)',[run.id,source,hash(n.key)]);
                continue;
              }
              emissions++;
              if (!n.filterRoles?.includes(filter)||n.issued<start||n.issued>end||seen.has(n.key)) throw new Error('XML_FILTER_SCOPE');
              seen.add(n.key);notes.push(n);
            } catch(e) {
              state.rejected++;complete=false;
              const code=safeCodes.test(e.message||'')?e.message:'XML_REJECTED';
              if(!state.errors.includes(code)&&state.errors.length<30)state.errors.push(code);
            }
          }
          await this.observations(run,notes);
          state.processed+=notes.length;
          if(emissions!==Math.min(50,expected-skip)||notes.length!==emissions)complete=false;
          await this.progress(run,state);
        }
        if(seen.size!==expected) complete=false;
      }
      const after=await this.sieg.countAll(scope,signal);
      if(models.some(model=>after[model]!==before[model])) {complete=false;state.errors.push('SIEG_COUNT_CHANGED');}
    }
    await this.workerDb.execute(`UPDATE platform_fiscal_audit_observations n JOIN platform_fiscal_audit_events e
      ON e.run_id=n.run_id AND e.source=n.source AND e.key_hash=SHA2(n.document_key,256)
      SET n.status='cancelled' WHERE n.run_id=? AND n.origin='sieg'`,[run.id]);
    state.siegStatus=complete?'collected':'partial';
    return complete;
  }
  async sequence(run) {
    let previous, after=['',0,0,''];
    for(;;) {
      const rows=await this.platform.rows(`SELECT source,series,note_number,document_key FROM platform_fiscal_audit_observations
        WHERE run_id=? AND origin='sieg' AND own=1 AND source IN ('NFE','NFCE') AND series IS NOT NULL AND note_number IS NOT NULL
        AND (source,series,note_number,document_key) > (?,?,?,?)
        ORDER BY source,series,note_number,document_key LIMIT 500`,[run.id,...after]);
      if(!rows.length)break;
      for(const row of rows) {
      if(previous&&row.source===previous.source&&row.series===previous.series&&Number(row.note_number)>Number(previous.note_number)+1) {
        const message='Possível salto de numeração: '+(Number(previous.note_number)+1)+' a '+(Number(row.note_number)-1)+'. Conferir inutilização e período.';
        await this.workerDb.execute(`UPDATE platform_fiscal_audit_observations SET issues_json=JSON_ARRAY_APPEND(issues_json,'$',JSON_OBJECT('code','SEQUENCE_GAP','message',?,'level','review')),
          issue_count=issue_count+1 WHERE run_id=? AND source=? AND document_key=? AND origin='sieg'`,[message,run.id,row.source,row.document_key]);
      }
      previous=row;
      }
      const last=rows.at(-1);after=[last.source,last.series,last.note_number,last.document_key];
    }
  }
  async reconcile(run,complete,signal) {
    let source='',key='';
    const totals={documents:0,alerts:0,local:0,sieg:0,questor:0,missingLocal:0,missingSieg:0,noQuestorEvidence:0};
    const models=Object.fromEntries(MODELS.map(s=>[s,{local:0,sieg:0,questor:0,alerts:0}]));
    for(;;) {
      signal.throwIfAborted();await this.authorized(run);
      const keys=await this.platform.rows(`SELECT source,document_key FROM platform_fiscal_audit_observations
        WHERE run_id=? AND (source>? OR (source=? AND document_key>?)) GROUP BY source,document_key ORDER BY source,document_key LIMIT 250`,[run.id,source,source,key]);
      if(!keys.length)break;
      const rows=await this.platform.rows(`SELECT * FROM platform_fiscal_audit_observations WHERE run_id=? AND (source,document_key) IN (${keys.map(()=>'(?,?)').join(',')})`,
        [run.id,...keys.flatMap(k=>[k.source,k.document_key])]);
      const groups=new Map();
      for(const n of rows){const id=n.source+':'+n.document_key;const g=groups.get(id)||{};g[n.origin]=n;groups.set(id,g);}
      const vals=[];
      for(const k of keys) {
        const {local,sieg}=groups.get(k.source+':'+k.document_key)||{};
        const {issues,count}=mergeEvidence(local,sieg,complete);
        const questor=Number(local?.questor||0);
        vals.push([run.id,k.source,k.document_key,Number(!!local),Number(!!sieg),questor,local?.amount_cents??null,sieg?.amount_cents??null,
          local?.status??null,sieg?.status??null,sieg?.content_hash??null,JSON.stringify(issues),count]);
        totals.documents++;totals.alerts+=Number(count>0);totals.local+=Number(!!local);totals.sieg+=Number(!!sieg);totals.questor+=questor;
        totals.missingLocal+=Number(!!sieg&&!local);totals.missingSieg+=Number(!!local&&!sieg&&complete);
        totals.noQuestorEvidence+=Number(!questor);const m=models[k.source];m.local+=Number(!!local);m.sieg+=Number(!!sieg);m.questor+=questor;m.alerts+=Number(count>0);
      }
      await this.workerDb.execute(`INSERT INTO platform_fiscal_audit_findings(run_id,source,document_key,local_present,sieg_present,questor_present,local_amount,sieg_amount,local_status,sieg_status,sieg_hash,issues_json,issue_count)
        VALUES ${vals.map(()=>'(?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}`,vals.flat());
      source=keys.at(-1).source;key=keys.at(-1).document_key;
    }
    return {totals,models};
  }
  async context(client) {
    const [questor,gob]=await Promise.allSettled([this.questor?.status(client),this.gob?.status(client)]);
    const q=questor.status==='fulfilled'?questor.value:null,g=gob.status==='fulfilled'?gob.value:null;
    return {registeredRegime:client.taxRegime||null,questor:{status:q?'available':'unavailable',streams:(q?.streams||[]).map(s=>({source:s.source,provider:s.provider,
        lastReceivedAt:s.lastReceivedAt,complete:!!s.complete})),bookkeepingVerified:false},
      gob:{status:g?.status||'unavailable',verified:!!g?.link?.verified,lastCompletedAt:g?.lastCompletedAt||null}};
  }
  async execute(run,signal,connection) {
    this.workerDb=connection;
    const state={phase:'sieg',localCount:0,processed:0,expected:0,rejected:0,errors:[],siegStatus:'pending'};
    // Restart an interrupted run cleanly. Only the single database-lock owner may write its staging data.
    for(const table of ['observations','events','findings'])
      await this.workerDb.execute('DELETE FROM platform_fiscal_audit_'+table+' WHERE run_id=?',[run.id]);
    await this.workerDb.execute("UPDATE platform_fiscal_audit_runs SET state='running',progress_json=?,updated_at=? WHERE id=?",
      [JSON.stringify(state),this.clock(),run.id]);
    let complete=false,result;
    try {
      const client=await this.authorized(run);
      try {complete=await this.collectSieg(run,state,signal);} catch(e) {
        signal.throwIfAborted();
        if(e.message==='AUDIT_ACCESS_REVOKED')throw e;
        state.siegStatus='failed';state.errors.push(safeCodes.test(e.message||'')?e.message:'SIEG_FAILURE');
      }
      state.phase='local';await this.progress(run,state);await this.local(run,state,signal);
      const dates=periodDates(run.competence,this.clock());
      state.eventsWithoutEmission=await this.platform.count(`SELECT COUNT(*) AS n FROM documents
        WHERE company_cnpj=? AND issued_at IS NULL AND received_at>=? AND received_at<=?`,
        [run.company_cnpj,dates.start+' 00:00:00',dates.end+' 23:59:59.999']);
      if(state.eventsWithoutEmission)state.errors.push('EVENTS_WITHOUT_EMISSION');
      // Reconcile any verified emissions even if an integration was partial;
      // no absence conclusion is allowed on incomplete source coverage.
      await this.workerDb.execute(`UPDATE platform_fiscal_audit_observations n JOIN platform_fiscal_audit_events e
        ON e.run_id=n.run_id AND e.source=n.source AND e.key_hash=SHA2(n.document_key,256)
        SET n.status='cancelled' WHERE n.run_id=? AND n.origin='sieg'`,[run.id]);
      if(complete)await this.sequence(run);
      state.phase='reconciling';await this.progress(run,state);
      const data=await this.reconcile(run,complete,signal);
      result={...data,...await this.context(client),coverage:complete&&state.rejected===0&&!state.eventsWithoutEmission?'collected':'incomplete',
        checks:{schemaVerified:false,signatureVerified:false,taxCalculationVerified:false,bookkeepingVerified:false},
        rejected:state.rejected,ruleVersion:RULE_VERSION};
      await this.authorized(run);
      await this.finish(run,complete&&state.rejected===0&&!state.eventsWithoutEmission?'review':'partial',state,result);
    } catch(e) {
      if(signal.aborted) {await this.workerDb.execute("UPDATE platform_fiscal_audit_runs SET state='queued',updated_at=? WHERE id=?",[this.clock(),run.id]);return;}
      state.errors.push(safeCodes.test(e.message||'')?e.message:'AUDIT_FAILED');
      await this.finish(run,'failed',state,null);
    }
  }
  async finish(run,status,state,result) {
    const db=this.workerDb;
    await db.beginTransaction();
    try {
      await db.execute('UPDATE platform_fiscal_audit_runs SET state=?,progress_json=?,result_json=?,updated_at=?,finished_at=? WHERE id=?',
        [status,JSON.stringify(state),result?JSON.stringify(result):null,this.clock(),this.clock(),run.id]);
      await this.platform.insertAudit(db,'fiscal.audit.finish',run.actor_id,run.client_id,{runId:run.id,competence:run.competence,state:status,rejected:state.rejected});
      for (const table of ['observations','events'])await db.execute('DELETE FROM platform_fiscal_audit_'+table+' WHERE run_id=?',[run.id]);
      if(status==='failed')await db.execute('DELETE FROM platform_fiscal_audit_findings WHERE run_id=?',[run.id]);
      await db.commit();
    } catch(e) { await db.rollback().catch(()=>{}); throw e; }
  }
}

export function startFiscalAuditWorker(service,{interval=5000,logger=console}={}) {
  const controller=new AbortController();
  let timer=null,pending=null;
  const tick=async()=>{
    if(controller.signal.aborted)return;
    let db,locked=false;
    try{
      db=await service.pool.getConnection();
      const [[lock]]=await db.execute("SELECT GET_LOCK('tributo.fiscal-audit.v1',0) AS acquired");
      locked=Number(lock.acquired)===1;
      if(locked){
        const [[run]]=await db.execute("SELECT * FROM platform_fiscal_audit_runs WHERE state IN ('queued','running') ORDER BY created_at,id LIMIT 1");
        if(run)await service.execute(run,controller.signal,db);
      }
    } catch{ logger.error('Falha na fila de auditoria fiscal'); }
    finally{
      if(db){if(locked)await db.execute("SELECT RELEASE_LOCK('tributo.fiscal-audit.v1')").catch(()=>{});db.release();}
      if(!controller.signal.aborted)timer=setTimeout(()=>{pending=tick();},interval);
    }
  };
  timer=setTimeout(()=>{pending=tick();},0);
  return async()=>{controller.abort();clearTimeout(timer);await pending;};
}

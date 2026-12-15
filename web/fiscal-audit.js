import { fiscalCompanyUrl } from './fiscal-navigation.js';
const labels={not_run:'Não auditada',queued:'Na fila',running:'Processando',review:'Aguardando conferência',partial:'Coleta incompleta',failed:'Falha de auditoria'};
const phases={local:'Conferindo registros do TRIBUTO',sieg:'Coletando XMLs e eventos da SIEG',reconciling:'Cruzando as origens'};
const sourceLabels={NFE:'NF-e',NFCE:'NFC-e',CTE:'CT-e',NFSE:'NFS-e'};
const panels={NFE:'notas-nfe',NFCE:'notas-nfce',CTE:'notas-cte',NFSE:'notas-nfse'};
const reviewLabels={reviewed:'Conferência humana registrada',no_movement:'Ausência de movimento confirmada',missing_confirmed:'Documento pendente confirmado'};
const currentMonth=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit'}).format(new Date());
const money=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
const number=new Intl.NumberFormat('pt-BR');
const num=value=>value==null?'—':number.format(value);
const fmtMoney=value=>value==null?'—':money.format(Number(value)/100);
const date=value=>value?new Date(value).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo'}):'—';
function el(tag,style,text){const node=document.createElement(tag);if(style)node.className=style;if(text!=null)node.textContent=text;return node;}
function button(text,action,primary=false){const b=el('button','button '+(primary?'button-primary':'button-quiet'),text);b.type='button';b.addEventListener('click',action);return b;}
function pill(text,state){const b=el('span','fa-pill',text);b.dataset.state=state;return b;}
function field(label,input){const wrap=el('label','fa-field');wrap.append(el('span','',label),input);return wrap;}
function stats(values){const grid=el('div','fa-stats');for(const [label,value,sub] of values){const c=el('div','fa-stat');c.append(el('span','',label),el('strong','',num(value)));if(sub)c.append(el('small','',sub));grid.append(c);}return grid;}
function table(headers){const wrap=el('div','fa-scroll'),t=el('table','fa-table'),head=el('thead'),row=el('tr');for(const title of headers){const th=el('th','',title);th.scope='col';row.append(th);}head.append(row);const body=el('tbody');t.append(head,body);wrap.append(t);return {wrap,body};}
function cell(row,value){const td=el('td','',typeof value==='string'?value:undefined);if(value instanceof Node)td.append(value);row.append(td);return td;}
function pager(page,hasMore,callback){const nav=el('nav','fa-pager');nav.setAttribute('aria-label','Páginas da auditoria');const prev=button('Anterior',()=>callback(page-1)),next=button('Próxima',()=>callback(page+1));prev.disabled=page<=1;next.disabled=!hasMore;nav.append(prev,el('span','',`Página ${page}`),next);return nav;}
function statusText(company){return company.state==='review'&&company.result?.totals?.alerts? 'Divergências para conferir':labels[company.state]||'Não auditada';}
function warning(text){return el('div','fa-warning',text);}
export function mountFiscalAudit(root,{request,canRead,canRun,canApprove,onUnauthorized,initialKey}){
  let closed=false,controller,refreshTimer,searchTimer,page=1,notePage=1,company=null,filter='all',rows=[],busy=false,mutating=false;
  const heading=el('header','page-heading'),intro=el('div');
  intro.append(el('p','eyebrow','Fiscal / Workspace'),el('h1','','Cobrança de Documentos'),
    el('p','','Auditoria por empresa e competência, conciliação das origens e solicitações ao cliente.'));
  heading.append(intro);
  const surface=el('section','surface fa-panel');
  root.replaceChildren(heading,surface);
  if(!canRead){surface.append(warning('Seu perfil não possui permissão para consultar a auditoria fiscal.'));return()=>{root.replaceChildren();};}
  const toolbar=el('div','fa-toolbar'),month=el('input');month.type='month';month.value=currentMonth();month.max=currentMonth();month.min='2000-01';
  const search=el('input');search.type='search';search.placeholder='Nome ou CNPJ';search.maxLength=120;
  toolbar.append(field('Competência',month),field('Buscar empresa',search));
  const reload=button('Atualizar',()=>load());toolbar.append(reload);
  const bulk=button('Auditar página',async()=>{
    if(!rows.length||busy)return;
    if(!window.confirm('Enfileirar a auditoria das empresas desta página? Não será enviada nenhuma cobrança automaticamente.'))return;
    await act(()=>request('/fiscal/audit/batch?'+new URLSearchParams({period:month.value}),{method:'POST',body:{companyIds:rows.map(c=>c.id)}}),false);
  },true);if(canRun)toolbar.append(bulk);
  const message=el('p','fa-message');message.setAttribute('role','status');message.setAttribute('aria-live','polite');
  const content=el('div','fa-content');surface.append(toolbar,message,content);
  const validMonth=()=>/^20\d{2}-(0[1-9]|1[0-2])$/.test(month.value)&&month.value<=currentMonth();
  const path=(action='')=>'/fiscal/audit/companies/'+encodeURIComponent(company.id)+action+'?'+new URLSearchParams({period:month.value});
  function cancel(){clearTimeout(refreshTimer);controller?.abort();}
  function setBusy(value){busy=value;reload.disabled=value;bulk.disabled=value||!!company||!rows.length;month.disabled=value;search.disabled=value||!!company;}
  function report(error){if(closed)return;if(error.status===401){onUnauthorized(error);return;}
    message.textContent=error.message||'Não foi possível concluir a operação.';
    if(error.status===403||error.status===404){content.replaceChildren();company=null;}}
  async function act(fn,detail=true){
    if(mutating||busy||closed||!validMonth())return;
    cancel();mutating=true;setBusy(true);
    try{await fn();if(closed)return;message.textContent='Operação registrada.';mutating=false;setBusy(false);await load();}
    catch(error){report(error);}
    finally{mutating=false;if(!closed)setBusy(false);}
  }
  function renderList(data){
    rows=data.companies;
    const next=el('div','fa-content');
    const waiting=rows.filter(c=>['queued','running'].includes(c.state)).length;
    next.append(stats([['Empresas na carteira',data.total,'Empresas ativas autorizadas'],['Em processamento',waiting,'Na página atual'],
      ['Com divergências',rows.filter(c=>c.result?.totals?.alerts>0).length,'Na página atual'],['Com cobrança registrada',rows.filter(c=>c.requestId).length,'Na página atual']]));
    if(!data.siegConfigured)next.append(warning('SIEG ainda não configurada no servidor. A auditoria utiliza os dados existentes e permanece com cobertura incompleta.'));
    const {wrap,body}=table(['Empresa','TRIBUTO','SIEG','Origem Questor','Situação','Ações']);
    for(const c of rows){
      const row=el('tr'),name=el('div','fa-company');
      name.append(el('strong','',c.name),el('small','',c.cnpj));
      cell(row,name);cell(row,num(c.result?.totals?.local));cell(row,num(c.result?.totals?.sieg));cell(row,num(c.result?.totals?.questor));
      cell(row,pill(statusText(c),c.state));
      const actions=el('div','fa-actions');actions.append(button('Abrir',()=>{company=c;notePage=1;filter='all';load();}));
      if(canRun&&!['queued','running'].includes(c.state))actions.append(button(c.state==='not_run'?'Auditar':'Reauditar',()=>{
        act(()=>request('/fiscal/audit/companies/'+encodeURIComponent(c.id)+'/run?'+new URLSearchParams({period:month.value}),{method:'POST',body:{}}),false);
      }));cell(row,actions);body.append(row);
    }
    if(!rows.length)next.append(el('p','fa-empty','Nenhuma empresa ativa corresponde à sua carteira e busca.'));
    else next.append(wrap,pager(page,data.hasMore,p=>{page=p;load();}));
    content.replaceChildren(next);
    if(waiting)refreshTimer=setTimeout(load,7000);
  }
  function renderDetail(data){
    const next=el('div','fa-content'),top=el('div','fa-detail-head'),info=el('div','fa-company');
    if(initialKey){const link=el('a','button button-quiet','← Voltar à carteira');link.href='/setor/fiscal?painel=cobranca-documentos';top.append(link);}
    else top.append(button('← Voltar à carteira',()=>{company=null;notePage=1;filter='all';load();}));
    info.append(el('h2','',company.name),el('small','',company.cnpj));top.append(info);
    const run=data.run,active=run&&['queued','running'].includes(run.state);
    top.append(pill(run?labels[run.state]||run.state:'Não auditada',run?.state||'not_run'));
    if(canRun&&!active)top.append(button(run?'Reauditar':'Iniciar auditoria',()=>act(()=>request(path('/run'),{method:'POST',body:{}})),true));
    next.append(top);
    if(!run){next.append(el('p','fa-empty','Ainda não há uma auditoria desta competência. Inicie para conferir os registros disponíveis.'));content.replaceChildren(next);return;}
    const p=run.progress||{},r=run.result;
    next.append(el('small','fa-caption',`Atualizado em ${date(run.updatedAt)} · Regras ${run.ruleVersion || '—'}`));
    if(active){
      const progress=el('div','fa-run');
      progress.append(el('strong','',run.state==='queued'?'Aguardando processamento':phases[p.phase]||'Processando auditoria'),
        el('p','',`Registros locais: ${num(p.localCount||0)} · Ocorrências SIEG verificadas: ${num(p.processed||0)} de ${num(p.expected||0)} encontradas até agora.`));
      const bar=el('progress');bar.max=Math.max(1,p.expected||1);bar.value=Math.min(bar.max,p.processed||0);bar.setAttribute('aria-label','Progresso das ocorrências consultadas');progress.append(bar);next.append(progress);
      content.replaceChildren(next);refreshTimer=setTimeout(load,4000);return;
    }
    if(!r){next.append(warning('A auditoria não foi concluída. Nenhuma ausência de documento pode ser inferida. Reexecute após verificar o motivo da falha.'));
      if(p.errors?.length)next.append(el('small','fa-caption',p.errors.join(' · ')));content.replaceChildren(next);return;}
    if(r.coverage!=='collected')next.append(warning('Cobertura incompleta: ausência de XML não significa documento faltante. Corrija as integrações ou confirme a pendência por outra evidência.'));
    next.append(stats([['Documentos cruzados',r.totals.documents],['Alertas para revisar',r.totals.alerts],['XMLs SIEG verificados',r.totals.sieg],['Origem Questor identificada',r.totals.questor]]));
    const context=el('div','fa-context');
    const sourceCard=(name,value,sub)=>{const item=el('div','fa-source');item.append(el('strong','',name),el('span','',value),el('small','',sub));return item;};
    context.append(sourceCard('SIEG',p.siegStatus==='collected'?'Coleta concluída':p.siegStatus==='not_configured'?'Não configurada':'Coleta parcial ou falha',
      `Arquivos/referências rejeitados: ${num(p.rejected||0)}`),sourceCard('Questor',r.questor?.status==='available'?'Origem consultada':'Sem confirmação',
      'A presença no Q-Drive não comprova escrituração.'),sourceCard('GOB',r.gob?.verified?'Vínculo verificado':'Vínculo não confirmado',
      `Última coleta: ${date(r.gob?.lastCompletedAt)}`));next.append(context);
    if(r.registeredRegime)next.append(el('small','fa-caption','Regime cadastrado atualmente: '+r.registeredRegime+' (não comprova o regime histórico da competência).'));
    if(p.errors?.length)next.append(el('small','fa-caption','Códigos de revisão da coleta: '+p.errors.join(' · ')));
    next.append(warning('Esta conferência é preliminar. A validação integral de XSD, assinatura criptográfica, apuração tributária e escrituração ainda exige evidência e revisão fiscal.'));
    const models=table(['Modelo','Registros locais','SIEG','Questor','Alertas']);
    for(const [source,values] of Object.entries(r.models||{})){const tr=el('tr');for(const value of [sourceLabels[source],num(values.local),num(values.sieg),num(values.questor),num(values.alerts)])cell(tr,value);models.body.append(tr);}next.append(models.wrap);
    const noteHead=el('div','fa-toolbar');noteHead.append(el('h3','','Documentos e divergências'));
    const select=el('select');
    for(const [value,label] of [['all','Todos os documentos'],['alerts','Com alertas'],['missing','Sem correspondência nas origens']]){const option=el('option','',label);option.value=value;select.append(option);}
    select.value=filter;select.addEventListener('change',()=>{filter=select.value;notePage=1;load();});noteHead.append(field('Filtrar',select));next.append(noteHead);
    const notes=table(['Documento','TRIBUTO','SIEG','Questor','Alertas']);
    for(const n of data.notes){
      const tr=el('tr'),id=el('div','fa-doc-id');
      id.append(el('strong','',sourceLabels[n.source]||n.source),el('small','fa-key',n.key));
      if(n.local&&panels[n.source]){const href=fiscalCompanyUrl(company.cnpj,panels[n.source],n.key);if(href){const a=el('a','text-button','Abrir registro');a.href=href;id.append(a);}}
      cell(tr,id);cell(tr,n.local?fmtMoney(n.localAmount)+' · '+(n.localStatus||'—'):'Não localizado');
      cell(tr,n.sieg?fmtMoney(n.siegAmount)+' · '+(n.siegStatus||'—'):'Não confirmado');cell(tr,n.questor?'Origem identificada':'Não confirmada');
      const issue=el('div','fa-issues');
      if(n.issues.length){const detail=el('details');detail.append(el('summary','',`${n.issueCount} alerta(s)`));const ul=el('ul');for(const i of n.issues)ul.append(el('li','',i.message));detail.append(ul);issue.append(detail);}
      else issue.append(pill('Sem alerta preliminar','review'));cell(tr,issue);notes.body.append(tr);
    }
    if(!data.notes.length)next.append(el('p','fa-empty','Nenhum documento corresponde a este filtro.'));
    else next.append(notes.wrap,pager(notePage,data.hasMore,n=>{notePage=n;load();}));
    const review=el('section','fa-review');review.append(el('h3','','Revisão e cobrança'));
    if(run.review)review.append(pill(reviewLabels[run.review.outcome]||'Revisão registrada','review'),el('p','',run.review.note),el('small','fa-caption',date(run.review.at)));
    if(canApprove){
      const form=el('form','fa-form'),outcome=el('select'),note=el('textarea');note.maxLength=500;note.minLength=10;note.required=true;note.rows=3;
      const options=[['missing_confirmed','Documento pendente confirmado manualmente']];
      if(run.state==='review')options.unshift(['reviewed','Registrar conferência humana']);
      if(run.state==='review'&&r.totals.documents===0)options.push(['no_movement','Confirmar ausência de movimento']);
      for(const [value,label] of options){const opt=el('option','',label);opt.value=value;outcome.append(opt);}
      const save=el('button','button button-primary','Registrar revisão');save.type='submit';
      form.append(field('Resultado da revisão',outcome),field('Justificativa e evidência conferida',note),save);
      form.addEventListener('submit',event=>{event.preventDefault();act(()=>request(path('/review'),{method:'POST',body:{runId:run.id,outcome:outcome.value,note:note.value}}));});
      review.append(form);
    }
    if(data.request){
      review.append(pill('Solicitação registrada · '+data.request.status,'review'),el('strong','',data.request.title),
        el('p','',data.request.description),el('small','fa-caption','Prazo: '+(data.request.dueDate||'Sem prazo')));
    }else if(canApprove&&run.review?.outcome==='missing_confirmed'){
      const form=el('form','fa-form'),description=el('textarea'),due=el('input'),confirm=el('input');
      description.required=true;description.minLength=10;description.maxLength=500;description.rows=3;
      due.type='date';confirm.type='checkbox';confirm.required=true;
      const submit=el('button','button button-primary','Criar solicitação no App Cliente');submit.type='submit';
      form.append(field('Documentos que o cliente deve enviar',description),field('Prazo (opcional)',due),
        field('Confirmei que é uma pendência do cliente, e não uma falha interna de integração.',confirm),submit);
      form.addEventListener('submit',event=>{event.preventDefault();act(()=>request(path('/request'),{method:'POST',body:{
        runId:run.id,description:description.value,dueDate:due.value||null,confirmed:confirm.checked}}));});review.append(form);
    }else review.append(el('small','fa-caption','Somente uma pendência confirmada pelo responsável fiscal pode gerar cobrança. Não haverá disparo automático.'));
    next.append(review);
    if(data.history?.length){const history=el('details','fa-history');history.append(el('summary','','Histórico da competência'));
      for(const h of data.history){const item=el('div','fa-history-row');item.append(el('span','',date(h.createdAt)),pill(labels[h.state]||h.state,h.state),el('small','',h.review?reviewLabels[h.review.outcome]:'Sem revisão'));history.append(item);}next.append(history);}
    content.replaceChildren(next);
  }
  async function load(){
    if(closed||mutating)return;cancel();
    if(!validMonth()){message.textContent='Selecione uma competência válida.';content.replaceChildren();return;}
    const active=controller=new AbortController();
    const selected=company?.id;setBusy(true);message.textContent='Carregando auditoria…';
    try{
      const query=new URLSearchParams({period:month.value,page:selected?notePage:page,limit:25});
      if(selected)query.set('filter',filter);else if(search.value.trim())query.set('q',search.value.trim());
      const url=selected?'/fiscal/audit/companies/'+encodeURIComponent(selected):'/fiscal/audit';
      const data=await request(url+'?'+query,{signal:active.signal});
      if(closed||active.signal.aborted||selected!==company?.id)return;
      message.textContent=selected?'':'Empresas disponíveis conforme a carteira autorizada.';
      if(selected)renderDetail(data);else renderList(data);
    }catch(error){if(!active.signal.aborted)report(error);}
    finally{if(!closed&&!active.signal.aborted)setBusy(false);}
  }
  month.addEventListener('change',()=>{page=1;notePage=1;load();});
  search.addEventListener('input',()=>{clearTimeout(searchTimer);page=1;searchTimer=setTimeout(load,250);});
  if(initialKey){
    const active=controller=new AbortController();setBusy(true);message.textContent='Consultando a empresa autorizada…';
    request('/fiscal/companies/'+encodeURIComponent(initialKey)+'/summary',{signal:active.signal}).then(data=>{
      if(closed||active.signal.aborted)return;
      if(!data.company?.id||!/^\d{14}$/.test(data.company.cnpj||'')) {message.textContent='A auditoria requer cadastro fiscal com CNPJ numérico.';return;}
      company={id:data.company.id,cnpj:data.company.cnpj,name:data.company.name};
      setBusy(false);load();
    }).catch(error=>{if(!active.signal.aborted)report(error);}).finally(()=>{if(!closed&&!active.signal.aborted)setBusy(false);});
  }else load();
  return()=>{closed=true;clearTimeout(searchTimer);cancel();root.replaceChildren();};
}

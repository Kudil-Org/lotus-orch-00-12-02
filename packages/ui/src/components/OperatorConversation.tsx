// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useEffect, useRef, useState } from 'react';
import type { OrchApiClient, UiCustomerRecord } from '../lib/orch-client';
import { operatorIntent, type OfficeAction } from '../lib/operator-intent';
import { useTimeline } from '../lib/conversation-timeline';

type Invitation = {name:string;email:string;workflow:string};
type Invite = Invitation & {kind:'invite';workflows:string[]};
type Card =
 | {kind:'list'; rows:UiCustomerRecord[]}
 | {kind:'templates'; rows:Record<string,unknown>[]}
 | {kind:'register'}
 | Invite
 | {kind:'choose'; action:OfficeAction; candidates:UiCustomerRecord[]}
 | {kind:'confirm'; action:'check'|'update'|'restart'; customer:UiCustomerRecord}
 | {kind:'result'; title:string; data:Record<string,unknown>}
 | {kind:'job'; title:string; customer:UiCustomerRecord; data:Record<string,unknown>}
 | {kind:'error'; message:string};
type Job=Extract<Card,{kind:'job'}>;
function validInvitation(p:Invitation):boolean {
  return !!p.name.trim()&&p.name.trim().length<=80&&/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(p.email.trim())&&p.email.trim().length<=254&&p.workflow.trim().length<=63&&/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(p.workflow.trim());
}
function validDraft(p:Invite){return validInvitation(p)&&p.workflows.includes(p.workflow);}
function inviteQuestion(p:Invite){
  return !p.name?"What is the customer's name?":p.name.trim().length>80?'Please enter a shorter customer name.':!p.email?"What is the customer's email address?":!/^\S+@\S+\.\S{2,}$/.test(p.email)||p.email.length>254?'Please enter a valid email address.':!p.workflows.includes(p.workflow)?"Choose a registered workflow.":"Review the invitation, then click Send invite or type Send invite.";
}

export function useOperatorConversation(client:OrchApiClient, customers:UiCustomerRecord[], refresh:()=>Promise<void>, demo:boolean) {
  const {records,append,update}=useTimeline<Card>('operator');
  const [activeId,setActiveId]=useState<string|null>(null);
  const activeRef=useRef<string|null>(null);
  const card=records.find(record=>record.id===activeId)?.value;
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const lastJob=useRef<{id:string;card:Job}|null>(null);
  const pollErrors=useRef(new Set<string>());
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;}},[]);
  function activate(value:Card,text?:string){
    if(!alive.current)return '';
    const id=append(value,text);activeRef.current=id;setActiveId(id);return id;
  }
  function cancel(){activeRef.current=null;setActiveId(null);}
  function error(message:string){if(alive.current)append({kind:'error',message});}
  async function perform(fn:()=>Promise<void>) {
    if(lock.current)return false;
    lock.current=true;setBusy(true);
    try {await fn();return true;}
    catch(e){error(e instanceof Error?e.message:'The operation could not finish. Try again.');return false;}
    finally {lock.current=false;if(alive.current)setBusy(false);}
  }
  async function loadInvite(draft:Invitation,announce:boolean){
    let response='';
    const ok=await perform(async()=>{
      const {templates}=await client.listTemplates();
      const workflows=[...new Set(templates.filter(t=>t.kind==='workflow'&&typeof t.id==='string').map(t=>String(t.id)))];
      const workflow=workflows.includes(draft.workflow)?draft.workflow:'';
      const next:Invite={kind:'invite',...draft,workflow,workflows};
      response=inviteQuestion(next);
      activate(next,announce?response:undefined);
    });
    return ok?response:'I could not load the registered workflows. Please try again.';
  }
  async function startInvite(){await loadInvite({name:'',email:'',workflow:'cloud-office'},true);}
  function updateDraft(next:Invite,fromChat=false){
    if(!activeId||activeRef.current!==activeId)return;
    if(fromChat&&card?.kind==='invite'&&!validDraft(card)&&validDraft(next))activate(next);
    else update(activeId,next);
  }
  async function list(){
    return perform(async()=>{const {customers:rows}=await client.listCustomers();activate({kind:'list',rows});await refresh().catch(()=>{});});
  }
  async function select(action:OfficeAction,customer:UiCustomerRecord) {
    if(lock.current)return false;
    if(action==='report'||action==='status'){
      return perform(async()=>{
        const data=action==='report'?await client.getReport(customer.customer_guid):await client.getCustomer(customer.customer_guid);
        activate({kind:'result',title:(action==='report'?'Office report - ':'Customer status - ')+customer.name,data});
      });
    }
    if(customer.office.state!=='ready'){error('This office is not ready for maintenance.');return false;}
    activate({kind:'confirm',action,customer});return true;
  }
  async function invite(id:string,payload:Invite){
    if(activeRef.current!==id||!validDraft(payload)){error('Enter a valid customer name, email and registered workflow.');return false;}
    return perform(async()=>{
      const created=await client.createCustomer({name:payload.name.trim(),email:payload.email.trim(),workflow:payload.workflow.trim()});
      activate({kind:'result',title:'Invitation created',data:{status:created.status,customer:created.name,workflow:created.workflow.id}});
      await refresh().catch(()=>{});
    });
  }
  async function confirm(id:string,c:Extract<Card,{kind:'confirm'}>){
    if(activeRef.current!==id)return;
    await perform(async()=>{
      const data=await client.startJob(c.customer.customer_guid,c.action);
      const next:Job={kind:'job',title:c.action+' - '+c.customer.name,customer:c.customer,data};
      lastJob.current={id:activate(next),card:next};
    });
  }
  async function handle(input:string):Promise<string> {
    if(lock.current)return 'An operation is in progress. Please wait for its result.';
    const plain=input.trim();
    if(/^(?:send (?:the |this )?invite|confirm (?:the |this )?invite|send invitation)[.!]?$/i.test(plain)){
      if(card?.kind!=='invite'||!activeId)return 'There is no pending invitation. Tell me who you want to invite.';
      if(!validDraft(card))return inviteQuestion(card);
      const ok=await invite(activeId,card);
      return ok?(demo?'Demo invitation created. No email was sent.':'Invitation created. Cognito handles delivery using the configured invitation settings.'):'I could not confirm that the invitation was created. Review the error before retrying.';
    }
    const intent=operatorIntent(input,customers);
    if(card?.kind==='invite'&&intent.kind==='help'){
      if(/^(?:cancel(?: invitation| invite)?|stop|never mind)[.!]?$/i.test(plain)){cancel();return 'Invitation cancelled. No customer was invited.';}
      if(/\?|^(?:what|why|how|help|which|where)\b/i.test(plain))return inviteQuestion(card);
      const emails=input.match(/[^\s<>@,;]+@[^\s<>@,;]+\.[a-z]{2,}/gi)??[];
      if(emails.length>1)return 'Please provide one email address for this customer.';
      const email=emails[0];
      if(email){const next={...card,email};updateDraft(next,true);return inviteQuestion(next);}
      const workflow=plain.replace(/^workflow\s+/i,'');
      if(card.workflows.includes(workflow)){const next={...card,workflow};updateDraft(next,true);return inviteQuestion(next);}
      if((!card.name||card.name.trim().length>80)&&plain&&!/^(?:yes|no|ok|okay|sure|thanks)[.!]?$/i.test(plain)){
        if(plain.length>80)return 'Please enter a name of 80 characters or fewer.';
        const next={...card,name:plain};updateDraft(next,true);return inviteQuestion(next);
      }
      return inviteQuestion(card);
    }
    if(intent.kind==='list')return await list()?'Here are your customers and their current progress.':'I could not refresh the customer list.';
    if(intent.kind==='templates'){
      const ok=await perform(async()=>{activate({kind:'templates',rows:(await client.listTemplates()).templates});});
      return ok?'Here are the registered templates.':'I could not list the templates.';
    }
    if(intent.kind==='register'){activate({kind:'register'});return 'Review the template JSON and confirm registration. Never include a secret.';}
    if(intent.kind==='job-status'){
      const job=lastJob.current;
      if(!job)return 'No job has been started in this session. Ask for a customer report or status instead.';
      const ok=await perform(async()=>{
        const data=await client.getJob(job.card.customer.customer_guid,String(job.card.data.job_guid));
        const next={...job.card,data};
        update(job.id,next);
        lastJob.current={id:activate(next),card:next};
      });
      return ok?'Here is the latest status of the last job started in this session, for '+job.card.customer.name+'.':'Could not retrieve the last job status.';
    }
    if(intent.kind==='invite')return loadInvite(intent,false);
    if(intent.kind==='office'){
      if(intent.candidates.length===1){
        const ok=await select(intent.action,intent.candidates[0]!);
        return ok?'Review the '+intent.action+' details in the card below.':'I could not prepare that request. Check that the customer and office are available.';
      }
      activate({kind:'choose',action:intent.action,candidates:intent.candidates.length?intent.candidates:customers});
      return intent.candidates.length?'Several customers match. Choose the intended customer.':'Choose the customer you want to work with.';
    }
    return 'I can list customers, invite a customer, look up a report or status, prepare a check, update or restart, show the last job status, or list and register templates. Tell me which customer. An invitation requires your explicit confirmation.';
  }
  // Every outstanding job remains attached to its original message, even
  // when you ask for an unrelated report or start a new conversation turn.
  useEffect(()=>{
    const jobs=records.filter((r):r is typeof r & {value:Job}=>r.value.kind==='job'&&r.value.data.status==='working'&&!!r.value.data.job_guid);
    if(!jobs.length)return;
    let cancelled=false;
    const timer=setTimeout(async()=>{
      const ids=new Set(jobs.map(j=>String(j.value.data.job_guid)));
      for(const jobId of ids){
        const matching=jobs.filter(j=>String(j.value.data.job_guid)===jobId);
        const first=matching[0]!;
        try{
          const data=await client.getJob(first.value.customer.customer_guid,jobId);
          if(cancelled||!alive.current)return;
          pollErrors.current.delete(jobId);
          for(const record of matching){
            const next={...record.value,data};update(record.id,next);
            if(lastJob.current?.id===record.id)lastJob.current={id:record.id,card:next};
          }
        }catch{
          if(!cancelled&&alive.current&&!pollErrors.current.has(jobId)){
            pollErrors.current.add(jobId);
            error('Could not refresh job status. Ask for the last job status again.');
          }
        }
      }
    },demo?900:10000);
    return()=>{cancelled=true;clearTimeout(timer);};
  },[records,client,demo,update]);
  function render(id:string){
    const card=records.find(record=>record.id===id)?.value;
    if(!card)return null;
    const active=activeId===id;
    const locked=busy||!active;
    if(!active&&['invite','register','confirm','choose'].includes(card.kind)){
      return <div className="archived-card"><b>{card.kind==='invite'?'Customer invitation':card.kind==='confirm'?'Maintenance confirmation':card.kind==='register'?'Template registration':'Customer selection'}</b><span>Previous request</span></div>;
    }
    return <div className="orch-card operator-chat-card" data-testid={active?'operator-panel':undefined}>
      {card.kind==='error'&&<p className="orch-error" role="alert">{card.message}</p>}
      {card.kind==='templates'&&<><h2>Registered templates</h2><div className="table-wrap"><table className="orch-table"><thead><tr><th>Kind</th><th>ID</th><th>Version</th><th>Action</th></tr></thead><tbody>{card.rows.map(row=><tr key={String(row.template_guid)}><td data-label="Kind">{String(row.kind)}</td><td data-label="ID">{String(row.id)}</td><td data-label="Version">{String(row.version)}</td><td data-label="Action"><button className="orch-btn" disabled={busy} onClick={()=>void perform(async()=>{activate({kind:'result',title:'Template record',data:await client.getTemplate(String(row.template_guid))});})}>View version</button></td></tr>)}</tbody></table></div><button className="orch-btn" disabled={locked} onClick={()=>activate({kind:'register'})}>Register template</button></>}
      {card.kind==='register'&&<TemplateRegistration busy={locked} cancel={cancel} submit={(kind,template)=>perform(async()=>{if(activeRef.current!==id)throw new Error('This request is no longer active.');activate({kind:'result',title:'Template registered',data:await client.registerTemplate(kind,template)});})}/>}
      {card.kind==='invite'&&<InviteCard initial={card} busy={locked} onChange={values=>updateDraft({...card,...values})} onInvite={()=>invite(id,card)} onCancel={cancel}/>}
      {(card.kind==='list'||card.kind==='choose')&&<>
        <div className="orch-header-row"><h2 className="orch-card-title">{card.kind==='list'?'Customers':'Choose a customer'}</h2><button className="orch-btn" disabled={busy} onClick={()=>void list()}>Refresh</button></div>
        <div className="table-wrap"><table className="orch-table" data-testid={active?'operator-customers-table':'historical-customers-table'}><thead><tr><th>Customer</th><th>Status</th><th>Step</th><th>Office</th><th>Actions</th></tr></thead>
        <tbody>{(card.kind==='choose'?card.candidates:card.rows).map(c=><tr key={c.customer_guid}><td data-label="Customer"><span>{c.name}</span><div className="orch-help">{c.email}</div></td><td data-label="Status">{c.status}</td><td data-label="Step">{c.step??'-'}</td><td data-label="Office">{c.office.state}</td><td className="orch-action-cell" data-label="Actions">
          {(card.kind==='choose'?[card.action]:['status','report','check','update','restart'] as OfficeAction[]).map(a=><button key={a} className="orch-btn orch-btn-small" disabled={busy||(['check','update','restart'].includes(a)&&(!active||c.office.state!=='ready'))} onClick={()=>void select(a,c)}>{a[0]!.toUpperCase()+a.slice(1)}</button>)}
        </td></tr>)}</tbody></table></div>
      </>}
      {card.kind==='confirm'&&<div data-testid="operator-confirm-card"><h2>Confirm {card.action}</h2><p>{card.customer.name} - {card.customer.email}</p><p>{card.action==='restart'?'Restarting interrupts the desktop session temporarily.':card.action==='update'?'This will install available updates on the office.':'This read-only check inspects the office.'} No action runs until you confirm.</p><div className="orch-action-row"><button className="orch-btn orch-btn-primary" disabled={locked} data-testid="operator-confirm-btn" onClick={()=>void confirm(id,card)}>Confirm {card.action}</button><button className="orch-btn" disabled={locked} onClick={cancel}>Cancel</button></div></div>}
      {(card.kind==='result'||card.kind==='job')&&<><h2 className="orch-card-title">{card.title}</h2><p>Status: <strong>{String(card.data.status??'Received')}</strong></p>{card.kind==='job'&&card.data.status==='working'&&<div className="activity" role="status"><span className="dots"><i/><i/><i/></span>Waiting for the office job</div>}<details open={card.kind==='job'}><summary>View details</summary><pre className="orch-json-box" data-testid={active?'operator-output':'historical-operator-output'}>{JSON.stringify(card.data,null,2)}</pre></details></>}
    </div>;
  }
  return {handle,render,entries:records,startInvite,busy,suggestions:card?.kind==='invite'?(validDraft(card)?['Confirm invite','Cancel invitation']:['Cancel invitation']):undefined};
}
function InviteCard({initial,busy,onChange,onInvite,onCancel}:{initial:Invite;busy:boolean;onChange:(p:Invitation)=>void;onInvite:()=>Promise<boolean>;onCancel:()=>void}) {
  const {name,email,workflow,workflows}=initial;
  const ready=validDraft(initial);
  const [manual,setManual]=useState(false);
  return <form data-testid="operator-invite-form" onSubmit={e=>{e.preventDefault();void onInvite();}}>
    <h2 className="orch-card-title">{ready?'Review invitation':'Customer invitation'}</h2>
    {!ready&&!manual?<button type="button" className="link" onClick={()=>setManual(true)}>Enter details manually</button>:<>
      <p>Check the details before sending the invitation.</p>
      <label className="orch-label">Customer name<input className="orch-input" required maxLength={80} data-testid="invite-name-input" value={name} onChange={e=>onChange({...initial,name:e.target.value})}/></label>
      <label className="orch-label">Customer email<input className="orch-input" type="email" required maxLength={254} data-testid="invite-email-input" value={email} onChange={e=>onChange({...initial,email:e.target.value})}/></label>
      <label className="orch-label">Workflow<select className="orch-input" required data-testid="invite-workflow-input" value={workflow} onChange={e=>onChange({...initial,workflow:e.target.value})}><option value="">Choose a workflow</option>{workflows.map(id=><option key={id} value={id}>{id}</option>)}</select></label>
      {!workflows.length&&<p className="orch-error">No workflows are registered. Register a workflow before inviting customers.</p>}
    </>}
    <div className="orch-action-row">{(ready||manual)&&<button className="orch-btn orch-btn-primary" disabled={busy||!ready} data-testid="invite-submit-btn">Send invite</button>}<button type="button" className="orch-btn" disabled={busy} onClick={onCancel}>Cancel</button></div>
  </form>;
}

function TemplateRegistration({busy,cancel,submit}:{busy:boolean;cancel:()=>void;submit:(kind:'workflow'|'form'|'script',template:unknown)=>Promise<boolean>}) {
  const [kind,setKind]=useState<'workflow'|'form'|'script'>('form');const [json,setJson]=useState('');const [error,setError]=useState('');
  return <form onSubmit={e=>{e.preventDefault();try{const parsed=JSON.parse(json);setError('');void submit(kind,parsed);}catch{setError('Enter valid template JSON.');}}}>
    <h2>Confirm template registration</h2><p>Paste the template JSON. The Service validates the schema and rejects secrets.</p>
    <label className="orch-label">Kind<select className="orch-input" value={kind} onChange={e=>setKind(e.target.value as typeof kind)}><option>form</option><option>workflow</option><option>script</option></select></label>
    <label className="orch-label">Template JSON<textarea className="orch-input" required rows={8} value={json} onChange={e=>setJson(e.target.value)}/></label>
    {error&&<p role="alert" className="orch-error">{error}</p>}<div className="orch-action-row"><button className="orch-btn orch-btn-primary" disabled={busy}>Confirm registration</button><button type="button" className="orch-btn" onClick={cancel} disabled={busy}>Cancel</button></div>
  </form>;
}


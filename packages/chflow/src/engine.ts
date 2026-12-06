import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { approveKey, classifyBlock, detectAgyBackgroundTasks, detectCodexWorking, detectQuotaBanner, isNonBlockingNotice, keyArg, signature, type QuotaBanner } from './approval.js';
import { compactCommand, isCodexCompactMenu, isCompactCompleted, parseContextUsage } from './context.js';
import { channelMatrix, channels, compliance, defaultWorkspaceMode, effectivePermMode, fallbackSpecs, kindOf, native, permission, readonlyCodexMcpArgs, resumeArgs, workspaceMode } from './harnesses.js';
import { headless, processStamp, stopGroup, transportFor } from './headless.js';
import { closePane, controlDelays, focusAgent, get, hasDraft, herdr, idle, keys, literal, missing, prompt, renameAgent, route, same, screen, startPane, transient } from './herdr.js';
import { readConfig } from './ipc.js';
import { diagnostic, fileText, mailbox, mailboxDirectory, readMailboxFile, writeMailboxFile } from './mailbox.js';
import { dispatch, note } from './protocol.js';
import { canonicalRoot, globalRole, isEphemeralProject, isManagedProjectConfig, paneCwd, projectId, readGlobalRoles, removeGlobalRole, roleActive, roleDefaults, roleMaxSessions, roleName, roleSessionActive, roleSessions, samePane, saveGlobalRole } from './projects.js';
import { DeliveryQueue, sessionsEqual } from './queue.js';
import { backoff, classify, recovery, schedule } from './retry.js';
import { clean, input, redact } from './sensitive.js';
import type { Store } from './store.js';
import { briefRole, compactTask, received, SnapshotViews, type ProjectViewOpts } from './snapshots.js';
import { FlowError, VERSION, alive, invalid, routeKey, seconds, str, success, terminal, type Agent, type Context, type Delivery, type Invocation, type Launch, type ManagedPane, type Opts, type ProgressProbe, type Project, type Recipient, type Reply, type Role, type RoleSession, type Route, type Task } from './types.js';
import { executionPolicy, formatPaneRef, launchWithPolicy, matches, paneKey, paneView, safeTarget, sameRecipient, sameRecipientAgent, sameSession, Workspaces, type LiveTopology, type SessionSnapshot } from './workspaces.js';

const ms=(name:string,def:number,min=0,max=86400000)=>seconds(process.env[name],def,min,max);
const idRx=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const taskId=(s?:string)=>s&&idRx.test(s)?clean(s):invalid('Provide a valid task ID.');
const attempt=()=>randomUUID().replaceAll('-','');
const active=(t:Task)=>!terminal(t.state)&&t.state!=='closing'&&t.state!=='close_unknown';
const retrying=(t:Task)=>t.state==='retrying'||t.state==='scheduled_retry';
const errcode=(e:unknown)=>e instanceof FlowError?e.code:'internal_error';
const localCwd=(base:string,path?:string)=>path?resolve(base,path):base;
const explicitFailure=(a:Agent)=>a.failure??a.error??a.failure_reason??a.stop_reason;
const quotaFailure=(a:Agent)=>{
  const error=explicitFailure(a),code=typeof error==='string'?error:error?.code;
  return ['quota_exhausted','rate_limited'].includes(classify(code))||
    /\bquota[ _-](?:limit[ _-])?reached\b/i.test(code??'');
};
function rejectQuota(){
  throw new FlowError('quota_blocked','Quota-blocked task does not accept approval keys; wait for reset or switch channels.',2);
}
interface StatusSample {at:number;raw?:string;terminal:string;seq:number}
async function bounded<T>(work:Promise<T>,timeout:number):Promise<T|undefined>{
  const timer=new AbortController();
  try{return await Promise.race([work.catch(()=>undefined),sleep(timeout,undefined,{ref:false,signal:timer.signal})]);}
  finally{timer.abort();}
}
interface UiRoute {
  route:Route;
  clients:number;
  current?:LiveTopology;
  fingerprint?:string;
  sampledAt?:number;
  pending?:Promise<LiveTopology>;
}
export class Engine {
  private work:Workspaces;
  private views:SnapshotViews;
  private queue:DeliveryQueue;
  private locks=new Map<string,Promise<void>>();
  private rrCursor=new Map<string,number>();
  private contextSampling=new Map<string,Promise<void>>();
  private contextReaders=new Set<Promise<void>>();
  private running=new Map<string,{controller:AbortController;done:Promise<void>}>();
  private pending=new Set<Promise<unknown>>();
  private stopping=false;
  private settle=ms('CHFLOW_SETTLE_MS',1800);
  private sampleInterval=ms('CHFLOW_STATUS_SAMPLE_MS',this.settle<1000?Math.max(80,this.settle/2):5000);
  private agyGrace=ms('CHFLOW_AGY_SETTLE_GRACE_MS',this.settle<1800?this.settle*2:60000);
  private agyBackgroundMax=ms('CHFLOW_AGY_BG_WAIT_MS',1800000);
  private quotaSync=ms('CHFLOW_QUOTA_SYNC_MS',process.env.CHFLOW_SETTLE_MS===undefined?2000:Math.min(2000,this.settle));
  private quotaAsync=ms('CHFLOW_QUOTA_ASYNC_MS',this.settle<1000?Math.max(200,this.settle):5000);
  private statusSamples=new Map<string,StatusSample>();
  private quotaChecked=new Set<string>();
  private noticeReprobe=new Map<string,number>();
  private stall=ms('CHFLOW_STALL_MS',300000);
  private stallConfirm=ms('CHFLOW_STALL_CONFIRM_MS',20000,100,300000);
  private stallProbes=new Map<string,{screenHash:string;fileStamp:string;checkedAt:number}>();
  private unblock=ms('CHFLOW_AUTO_APPROVAL_MS',2500);
  private uiRoutes=new Map<string,UiRoute>();
  private paneGuardState=new Map<string,{terminal:string;lastSeq:number;signature?:string;count:number}>();
  private paneGuardPending=new Set<string>();
  private pendingRestartInFlight=new Set<string>();
  constructor(private db:Store,private root:string,private onLiveChange:()=>void){
    this.work=new Workspaces(db);
    this.views=new SnapshotViews(db,this.work,r=>this.uiRoutes.get(routeKey(r))?.current);
    this.queue=new DeliveryQueue(db,root,ms('CHFLOW_DEBOUNCE_MS',2000),ms('CHFLOW_TYPING_QUIET_MS',2500),e=>this.revalidateResume(e));
  }
  recover(){
    this.queue.recover();
    for(const t of this.db.tasks()){
      if(t.state==='dispatching') {t.state=t.recoveryMode&&t.mode==='interactive'&&t.rebuild?'retrying':'delivery_unknown';t.nextAt=Date.now();this.db.save(t);}
      if(t.launch.kind==='agy'&&retrying(t)){this.rejectAgyPlan(t);continue;}
      if(t.mode==='headless'&&['submitted','delivery_unknown'].includes(t.state)){
        this.track(this.lock(t.task,async()=>{
          if(t.process){
            const actual=processStamp(t.process.pid);
            if(t.process.stamp && (actual===undefined||actual===t.process.stamp)) await stopGroup(t.process.pid);
          }
          t.process=undefined;
          this.failure(t,'interrupted');
        }));
      }
    }
  }
  isBusy(){return this.work.hasRestarts()||!!this.running.size||!!this.pending.size||this.db.tasks().some(active)||!!this.db.events().length||!!this.db.plans().length;}
  activeTaskCount(){return this.db.tasks().filter(active).length;}
  hasLiveSessions(){
    for(const state of this.uiRoutes.values()){
      if(state.current?.herdr==='reachable'&&state.current.agents.length>0)return true;
    }
    return false;
  }
  async stop(){
    this.stopping=true;
    for(const proc of this.running.values()) proc.controller.abort();
    await Promise.allSettled([...this.running.values()].map(p=>p.done).concat([...this.pending].map(p=>p.then(()=>{}))));
  }
  private track(p:Promise<unknown>){
    this.pending.add(p);
    void p.catch(e=>{if(!this.stopping)this.db.audit(null,'background_error',errcode(e));}).finally(()=>this.pending.delete(p));
  }
  private async lock<T>(id:string,fn:()=>Promise<T>):Promise<T>{
    const behind=this.locks.get(id);
    const result=Promise.resolve(behind).then(fn);
    const tail=result.then(()=>{},()=>{});
    this.locks.set(id,tail);
    try{return await result;}finally{if(this.locks.get(id)===tail)this.locks.delete(id);}
  }
  private task(id:string|undefined){
    const t=this.db.task(taskId(id));
    if(!t) throw new FlowError('task_not_found','Task not found.');
    return t;
  }
  private save(t:Task){
    const existing=this.db.task(t.task);
    if(existing){
      t.caller=existing.caller;t.controller=existing.controller;t.return_route=existing.return_route;
      t.project_id=existing.project_id??t.project_id;t.ancestor_controllers=existing.ancestor_controllers;
    }
    this.db.save(t);
  }
  private checkAttempt(t:Task,v?:string,requireMultiple=true){
    if(!v&&requireMultiple&&t.turn>1) throw new FlowError('attempt_required','Pass the active --attempt for later turns.');
    if(v&&(!/^(?:[a-f0-9]{12}|[a-f0-9]{32})$/.test(v)||!t.attempt.startsWith(v)))
      throw new FlowError('attempt_mismatch','The attempt does not match the current task.');
    if(v?.length===12&&this.db.tasks().some(a=>a.task!==t.task&&a.attempt.startsWith(v))) throw new FlowError('attempt_mismatch','Attempt prefix is ambiguous; use the full ID.');
  }
  private *ancestors(t:Task):Generator<Task>{
    const visited=new Set([t.task]);
    for(let id=t.parent_task;id&&!visited.has(id);){
      visited.add(id);
      const parent=this.db.task(id);
      if(!parent)return;
      yield parent;
      id=parent.parent_task;
    }
  }
  private matchesWorker(t:Task,caller?:Recipient){
    return !!caller&&t.mode==='interactive'&&t.pane===caller.pane&&same(t.route,caller.route)&&
      t.terminal===caller.terminal&&t.launch.kind===caller.kind&&sessionsEqual(t.session,caller.session);
  }
  private matchesController(t:Task,caller?:Recipient){
    if(!caller)return false;
    if(t.controller&&sameRecipient(t.controller,caller))return true;
    for(const parent of this.ancestors(t))
      if(parent.controller&&sameRecipient(parent.controller,caller))return true;
    return false;
  }
  private async owner(t:Task,ctx:Context,caller?:Recipient,requireController=false){
    if(ctx.operator===true)return;
    caller??=await this.work.caller(ctx);
    t=this.db.task(t.task)??t;
    if(this.matchesController(t,caller))return;
    if(requireController)throw new FlowError('task_owned_by_other','Caller is not authorized to attach a child task to this parent task.');
    try{await this.work.owns(t.controller,caller);}
    catch(e){
      if(!t.pane&&errcode(e)==='pane_owned_by_other')
        throw new FlowError('task_owned_by_other','The task is controlled by another live session.',1,{controller:t.controller});
      throw e;
    }
  }
  private async resolveParentTask(inv:Invocation,id:string,caller?:Recipient):Promise<Pick<Task,'parent_task'|'ancestor_controllers'>>{
    const explicit=str(inv.opts,'parent_task');
    const parent=explicit!==undefined?this.task(explicit):caller?this.db.tasks().find(t=>active(t)&&this.matchesWorker(t,caller)):undefined;
    if(!parent)return {};
    if(!active(parent))throw new FlowError('task_terminal','Cannot attach a child task to a terminal parent task.');
    if(explicit!==undefined&&!this.matchesWorker(parent,caller))await this.owner(parent,inv.ctx,caller,true);
    const latest=this.task(parent.task);
    if(!active(latest)||latest.turn!==parent.turn)
      throw new FlowError('task_terminal','Cannot attach a child task to a terminal parent task.');
    if(explicit!==undefined&&inv.ctx.operator!==true&&!this.matchesWorker(latest,caller)&&!this.matchesController(latest,caller))
      throw new FlowError('task_owned_by_other','Caller is not authorized to attach a child task to this parent task.');
    const chain=[latest,...this.ancestors(latest)];
    if(chain.some(row=>row.task===id))return invalid('A task cannot be its own ancestor.');
    const ancestors:Recipient[]=[];
    for(const {controller:owner} of chain){
      if(owner&&!(caller&&sameRecipient(owner,caller))&&!ancestors.some(a=>sameRecipient(a,owner)))ancestors.push(owner);
    }
    return {parent_task:parent.task,ancestor_controllers:ancestors.length?ancestors:undefined};
  }
  private async verify(t:Task){
    if(!t.pane) throw new FlowError('no_pane','This task has no interactive pane.');
    const a=await get(t.route,t.pane);
    if(a.pane_id!==t.pane||!matches(t,a)) throw new FlowError('identity_changed','Worker pane identity changed.');
    return a;
  }
  private dispatchMatrix(o:Invocation['opts']){
    const config=readConfig(this.root),path=str(o,'matrix')??config.matrix;
    const matrix=channelMatrix(path);
    const explicit=str(o,'fallback')??config.fallback_chain;
    return {path,channels:matrix.channels,fallback:explicit??matrix.fallback_chain,inherited:explicit===undefined};
  }
  private initial(inv:Invocation,id:string,prev:Task|undefined,r:Route,l:Launch,cwd:string|undefined,c:Recipient|undefined,mode:Task['mode'],matrix:ReturnType<Engine['dispatchMatrix']>):Task {
    const o=inv.opts;
    const fallback=matrix.inherited&&l.channel&&Array.isArray(matrix.fallback)?
      matrix.fallback.filter(item=>item.trim()!==l.channel):matrix.fallback;
    const fall=l.kind==='agy'?[]:fallbackSpecs(fallback,l.perm,matrix.channels);
    if(o.unattended) for(const choice of fall) compliance(choice,r,{unattended:true,matrix:matrix.path,channel:choice.channel},inv.ctx,false,matrix.channels);
    const quota=schedule(o,'retry_'),delays=l.kind==='agy'?[]:backoff(o);
    const launchTimeout=mode==='headless'?seconds(o.timeout,300):undefined;
    const body=str(o,'brief');
    if(body===undefined) return invalid('Provide a task brief with --brief, --brief-file or stdin.');
    const turn=(prev?.turn??0)+1;
    const text=input(body);
    let paths:{mail:string;brief:string;out:string};
    if(prev){
      const mail=clean(prev.mail);
      paths={mail,brief:join(mail,'t'+turn+'-brief.md'),out:join(mail,'t'+turn+'-reply.md')};
      mailboxDirectory(mail,true);
      writeMailboxFile(mail,paths.brief,text);
    }else paths=mailbox(this.root,cwd,id,turn,text);
    return {task:id,attempt:attempt(),turn,route:r,caller:c,controller:c,return_route:c,launch:l,name:l.kind,mode,state:'dispatching',
      ...paths,cwd:cwd??inv.ctx.cwd,startedAt:Date.now(),activityAt:Date.now(),retries:0,delays,fallback:fall,quotaAt:quota.at,quotaDelay:quota.after,timeout:launchTimeout};
  }
  private previous(id:string){
    const previous=this.db.task(id);
    if(previous&&!terminal(previous.state)) throw new FlowError('task_busy','Finish or cancel the current round before dispatching another.');
    return previous;
  }
  private install(t:Task){
    if(t.parent_task&&!active(this.task(t.parent_task)))
      throw new FlowError('task_terminal','Cannot attach a child task to a terminal parent task.');
    this.db.transaction(()=>{this.db.save(t);this.queue.discard(t,'superseded_by_new_attempt');this.db.audit(t.task,'attempt_started',t.attempt);});
  }
  private async submit(t:Task,mode:'assigned'|'resume'|'fallback'){
    if(!t.pane) throw new FlowError('no_pane','Worker pane is not available.');
    try {
      const managed=this.db.pane(t.route,t.pane);
      if(managed?.zero_turn&&matches(t,managed.agent))this.db.savePane({...managed,zero_turn:false});
      await prompt(t.route,t.pane,dispatch(t,mode));
      t.state='submitted';t.activityAt=Date.now();
      this.save(t);
      this.db.audit(t.task,mode==='assigned'?'submitted':mode==='fallback'?'fallback_dispatched':'resumed');
    } catch(e) {
      if(transient.test(errcode(e))||['invalid_response','herdr_error'].includes(errcode(e))){t.state='delivery_unknown';this.save(t);}
      else if(mode==='assigned'){ this.complete(t,false,errcode(e),false); }
      throw e;
    }
  }
  private statusIdentity(a:SessionSnapshot){
    return JSON.stringify([a.terminal_id,a.agent??a.kind,a.agent_session?.kind,a.agent_session?.value]);
  }
  private async sampleStatus(r:Route,a:Agent,lines:number,{fresh=false,notBefore=0}={}){
    const key=paneKey(r,a.pane_id),terminal=this.statusIdentity(a);
    const previous=this.statusSamples.get(key);
    if(previous&&previous.terminal!==terminal)this.statusSamples.delete(key);
    const at=Date.now(),seq=a.state_change_seq;
    if(!fresh&&previous?.terminal===terminal&&at-previous.at<this.sampleInterval)
      return previous.at>=notBefore&&previous.seq===seq&&previous.raw!==undefined?{...previous,raw:previous.raw}:undefined;
    // Reserve the slot even if Herdr is slow or fails, so a later poll cannot pile up reads.
    const reading={at,terminal,seq};
    this.statusSamples.set(key,reading);
    const raw=await screen(r,a.pane_id,lines).catch(()=>'');
    if(this.statusSamples.get(key)!==reading)return;
    const sample={at:Date.now(),raw,terminal,seq};
    this.statusSamples.set(key,sample);
    return sample;
  }
  private quotaNotice(a:Agent,sample?:{at:number;raw:string}){
    const at=sample?.at??Date.now();
    const banner=detectQuotaBanner(a.agent,sample?.raw??'',at);
    if(banner)return banner;
    if(quotaFailure(a))return {reason:'quota_exhausted',reset_at:null,observed_at:at,signature:signature('quota_exhausted')};
  }
  private async preSendQuota(r:Route,a:Agent){
    const sample=await bounded(this.sampleStatus(r,a,8,{fresh:true}),Math.max(200,this.quotaSync));
    const banner=this.quotaNotice(a,sample);
    const prior=this.db.pane(r,a.pane_id)?.quota_block;
    const active=!!banner&&(!prior?.reset_at||Date.parse(prior.reset_at)>Date.now()||quotaFailure(a));
    return {banner,active};
  }
  private async submitInteractive(t:Task,mode:'assigned'|'resume'|'fallback',a:Agent,
    pre?:Awaited<ReturnType<Engine['preSendQuota']>>){
    if(t.launch.kind!=='agy')return this.submit(t,mode);
    pre??=await this.preSendQuota(t.route,a);
    t.worker_start='unconfirmed';t.preSendQuotaBaseline=pre.banner?.signature;
    if(pre.active&&pre.banner)return this.enterQuotaBlock(t,a.state_change_seq,pre.banner);
    this.save(t);
    await this.submit(t,mode);
    const end=Date.now()+this.quotaSync;
    for(let i=0;i<2&&Date.now()<end;i++){
      if(i)await sleep(Math.max(0,Math.floor((end-Date.now())/2)));
      const latest=await bounded(this.verify(t),Math.max(0,end-Date.now()));
      if(!latest)break;
      if(latest.agent_status!=='working'&&(idle(latest)||latest.agent_status==='blocked')){
        const sample=await bounded(this.sampleStatus(t.route,latest,8,{fresh:true}),Math.max(0,end-Date.now()));
        if(this.handleQuota(t,latest,sample))return;
      }
      if(this.confirmWorkerStart(t,latest)){this.save(t);return;}
      if(!idle(latest))return;
    }
  }
  private confirmWorkerStart(t:Task,a:Agent){
    if(a.agent_status!=='working'&&a.state_change_seq<=(t.startSeq??a.state_change_seq))return false;
    t.worker_start='confirmed';
    if(a.agent_status==='working')t.working=true;
    return true;
  }
  private setPaneQuota(t:Task,quota:ManagedPane['quota_block']){
    const p=t.pane?this.db.pane(t.route,t.pane):undefined;
    if(!p||!matches({...t,session:p.agent.agent_session?t.session:undefined},p.agent)||!(quota||p.quota_block))return;
    const occupying=this.activePaneTask(t.route,p.agent.pane_id);
    if(!occupying||occupying.task===t.task)this.db.savePane({...p,quota_block:quota});
  }
  private clearWait(t:Task){
    t.worker_activity=null;t.backgroundWaitStartedAt=undefined;t.settleWaitStartedAt=undefined;
  }
  private enterQuotaBlock(t:Task,seq:number,banner:QuotaBanner){
    if(t.state==='blocked'&&t.block?.kind==='quota')return;
    const quota={reason:'quota_exhausted',reset_at:banner.reset_at,observed_at:banner.observed_at};
    const paneRef=formatPaneRef(t.pane??'headless',this.taskLocator(t));
    const diag=diagnostic(t.mail,seq,'quota',[
      'kind=quota','reason='+quota.reason,'reset_at='+(quota.reset_at??'unknown'),
      'observed_at='+new Date(quota.observed_at).toISOString(),'pane='+paneRef,'',
    ].join('\n'));
    this.db.transaction(()=>{
      t.worker_activity=null;t.settleWaitStartedAt=undefined;
      t.state='blocked';t.reason=quota.reason;t.diag=diag;t.settledAt=undefined;t.lastClassified=seq;
      t.block={seq,kind:'quota',diag,since:quota.observed_at,signature:banner.signature,...quota};
      this.setPaneQuota(t,quota);
      this.save(t);
      this.queue.enqueue(t,'blocked','blocked(quota)',quota.reason+(quota.reset_at?'; resets '+quota.reset_at:''),{diag,seq});
    });
  }
  private handleQuota(t:Task,a:Agent,sample?:{at:number;raw:string}){
    const kind=t.launch.kind;
    if(kind!=='agy'&&kind!=='codex')return false;
    const banner=this.quotaNotice(a,sample);
    if(!banner||banner.signature===t.preSendQuotaBaseline&&!quotaFailure(a))return false;
    if(kind==='codex'&&(t.fallback.length||t.quotaAt!==undefined||t.quotaDelay!==undefined))
      this.failure(t,'quota_exhausted');
    else this.enterQuotaBlock(t,a.state_change_seq,banner);
    return true;
  }
  private async send(inv:Invocation,signal:AbortSignal){
    const o=inv.opts;
    if(o.watch&&o.wait)return invalid('Choose --watch or --wait.');
    const brief=str(o,'brief');
    if(brief===undefined)return invalid('Provide a task brief with --brief, --brief-file or stdin.');
    input(brief);
    const id=taskId(str(o,'task')??'task-'+randomUUID().slice(0,12));
    const t=await this.lock(id,async()=>{
      const prev=this.previous(id);
      const requested=inv.target?.split('/')??[];
      const qualified=requested.length===2;
      const explicit=str(o,'project');
      if(qualified&&explicit!==undefined&&requested[0]!==explicit)return invalid('Project and qualified role must agree.');
      const project=this.work.projects.resolve(inv.ctx.cwd,qualified?requested[0]:explicit??prev?.project_id);
      const name=qualified?roleName(requested[1]):safeTarget(inv.target);
      let role=this.db.role(project.project_id,name);
      if(!role&&/^[a-z][a-z0-9_-]{0,31}$/.test(name))role=this.instantiateGlobalRole(project,name);
      if(o.role!==undefined&&str(o,'role')!==name)return invalid('Role and target must agree.');
      if(qualified&&!role)throw new FlowError('role_not_found','Role not found in the requested project.');
      if(!role){
        if(o.slot!==undefined||o.pane!==undefined)return invalid('Select a role when targeting a slot or pane.');
        return this.sendPane(inv,id,prev,route(inv),name,undefined,explicit===undefined?undefined:project);
      }
      return this.lock(this.roleKey(role),async()=>{
        const fresh=this.db.role(role.project_id,role.role);
        if(!fresh)throw new FlowError('role_not_found','Role not found in the requested project.');
        if(prev&&((prev.role&&prev.role!==fresh.role)||this.work.projects.task(prev).project_id!==fresh.project_id))
          return invalid('A follow-up must use the task’s original project and role.');
        const caller=await this.work.caller(inv.ctx);
        if(prev)await this.owner(prev,inv.ctx,caller);
        const routes=new Map(roleSessions(fresh).map(s=>[routeKey(s.route),s.route]));
        await Promise.all([...routes.values()].map(r=>this.refreshRoute(r)));
        let bound=this.db.role(role.project_id,role.role)??fresh;
        if(bound.binding_mode==='unbound'){
          if(!o.spawn)throw new FlowError('role_unbound','Bind this role with chflow role bind or pass --spawn.');
          bound=await this.bindRole({...inv,opts:{...o,spawn:true}},project,bound);
        }
        if(bound.binding_mode==='headless'){
          if(o.slot!==undefined||o.pane!==undefined)return invalid('Headless roles do not have interactive slots.');
          if(bound.route&&(o.machine||o.session)&&!same(bound.route,route(inv)))return invalid('The requested route does not match the role binding.');
          if(roleActive(bound,this.db.tasks()))throw new FlowError('role_busy','Wait for the active role task before sending.');
          const r=bound.route??route(inv);
          const options={...o,kind:bound.launch!.kind,cwd:str(o,'cwd')??bound.launch_cwd};
          const invocation={...inv,opts:options};
          return this.startHeadless(invocation,id,prev,r,project,bound);
        }
        const selected=await this.selectRoleSession(inv,bound,caller);
        const result=await this.sendPane(inv,id,prev,selected.route,selected.pane_id,bound,project,selected);
        if(bound.pool_strategy==='round-robin'&&o.slot===undefined&&o.pane===undefined)
          this.rrCursor.set(this.roleKey(bound),selected.slot);
        return result;
      });
    });
    if(t.state==='blocked'&&t.block?.kind==='quota')return success(received(t),2);
    return o.wait?this.waitTask(t,seconds(o.timeout,180),signal):success(received(t));
  }

  private async selectRoleSession(inv:Invocation,role:Role,caller?:Recipient){
    const o=inv.opts,pane=str(o,'pane'),slot=o.slot===undefined?undefined:String(o.slot);
    if(pane!==undefined&&slot!==undefined)return invalid('Choose --pane or --slot.');
    const all=roleSessions(role);
    const sessions=o.machine||o.session?all.filter(s=>same(s.route,route(inv))):all;
    if(all.length&&!sessions.length)return invalid('The requested route does not match any role session.');
    const tasks=this.db.tasks();
    const slots=sessions.map(s=>({slot:s.slot,pane_id:s.pane_id,active_task:roleSessionActive(s,tasks)?.task??null}));
    const busy=()=>new FlowError('role_busy','All bound sessions for role '+role.role+' are busy or unavailable.',1,{slots});
    if(pane!==undefined||slot!==undefined){
      const selected=sessions.find(s=>pane!==undefined?s.pane_id===pane:String(s.slot)===slot);
      if(!selected)return invalid('The selected slot is not bound to this role.');
      if(roleSessionActive(selected,tasks))throw busy();
      return selected;
    }
    const matching=await Promise.all(sessions.map(async s=>{
      const task=roleSessionActive(s,tasks);
      if(task&&task.block?.kind!=='quota')return {s,pct:50,state:'busy' as const};
      if(this.work.isLocked(s.route,s.pane_id))return {s,pct:50,state:'busy' as const};
      const live=await this.work.target(s.route,s.pane_id).catch(()=>undefined);
      if(!live||live.agent.terminal_id!==s.terminal_id)return {s,pct:50,state:'offline' as const};
      try{await this.work.owns(live.p?.controller??s.controller,caller,false,inv.ctx.operator);}
      catch(e){if(errcode(e)==='pane_owned_by_other')return {s,pct:50,state:'unowned' as const};throw e;}
      let quota=task?.block?.kind==='quota'||!!live.p?.quota_block||quotaFailure(live.agent);
      if(!quota&&['agy','codex'].includes(live.agent.agent)&&(idle(live.agent)||live.agent.agent_status==='blocked')){
        const sample=await this.sampleStatus(s.route,live.agent,12);
        if(sample&&detectQuotaBanner(live.agent.agent,sample.raw,sample.at))quota=true;
      }
      return {s,pct:live.p?.context_pct??50,state:quota?'quota' as const:idle(live.agent)?'available' as const:'busy' as const};
    }));
    const available=matching.filter(item=>item.state==='available');
    if(!available.length){
      if(matching.length&&matching.every(item=>item.state==='quota'))
        throw new FlowError('quota_blocked','All bound sessions for role '+role.role+' are quota-exhausted.',2,{slots});
      throw busy();
    }
    if(role.pool_strategy==='least-context')available.sort((a,b)=>a.pct-b.pct);
    if(role.pool_strategy==='round-robin'){
      const cursor=this.rrCursor.get(this.roleKey(role))??0;
      const ordered=available.sort((a,b)=>a.s.slot-b.s.slot);
      return (ordered.find(({s})=>s.slot>cursor)??ordered[0]).s;
    }
    return available[0].s;
  }

  private async sendPane(inv:Invocation,id:string,prev:Task|undefined,r:Route,target:string,role?:Role,project?:Project,slot?:RoleSession){
    const {opts:o,ctx}=inv;
    const scope=project?.project_id??this.work.projects.view(ctx.cwd).project_id;
    const initial=await this.work.target(r,target,scope);
    const pane=initial.agent.pane_id;
    const initialBinding=initial.p&&this.work.binding(initial.p);
    const dispatch=()=>this.work.lock(r,pane,async()=>{
      const {agent:a,p}=await this.work.target(r,pane);
      const binding=p&&this.work.binding(p);
      const expected=role??initialBinding;
      if(expected&&!samePane(expected,r,pane,a.terminal_id)||slot&&slot.terminal_id!==a.terminal_id)
        throw new FlowError('identity_changed','The role pane identity changed.');
      if(binding?.role!==expected?.role||binding?.project_id!==expected?.project_id)
        throw new FlowError('role_busy','The pane’s role binding changed. Retry with its current role or pane.');
      if(prev?.role&&(binding?.role!==prev.role||binding?.project_id!==prev.project_id))
        return invalid('A follow-up must use the task’s original project and role.');
      const kind=kindOf(a.agent);
      const options=executionPolicy({...o,channel:o.channel??binding?.default_channel},binding,p?.launch);
      if(ctx.operator===true&&kind==='agy'&&options.attended===undefined&&!options.unattended)options.attended=true;
      const l=launchWithPolicy(kind,options,p?.launch);
      const matrix=this.dispatchMatrix(o);
      compliance(l,r,options,ctx,false,matrix.channels);
      const c=await this.work.caller(ctx);
      await this.work.owns(p?.controller,c,false,ctx.operator);
      if(prev)await this.owner(prev,ctx,c);
      const controller=await this.work.controller(inv,c)??p?.controller;
      const self=(owner:Recipient|undefined)=>owner?.pane===pane&&same(owner.route,r);
      if(self(controller)||(ctx.operator!==true&&self(c)))return invalid('A caller cannot dispatch into its own pane.');
      this.work.assertFree(undefined,r,pane);
      const pre=kind==='agy'&&(idle(a)||a.agent_status==='blocked')?await this.preSendQuota(r,a):undefined;
      if(!idle(a)&&!pre?.active)throw new FlowError('pane_not_ready','Wait for the worker to settle before sending.',a.agent_status==='blocked'?2:1);
      const override=str(o,'cwd');
      if(override&&!isAbsolute(override)&&'machine' in r)return invalid('Remote workspace override must be absolute.');
      const wd=override?localCwd(ctx.cwd,override):paneCwd(a);
      const registration=this.work.projects.pane(r,a,ctx.cwd,undefined,p,true);
      const selected=project??(prev?this.work.projects.task(prev):
        override&&!p?.project_id?this.work.projects.resolve(wd!,undefined,!('machine' in r)):registration);
      const lineage=await this.resolveParentTask(inv,id,c);
      const t=this.initial({...inv,opts:options},id,prev,r,l,wd,controller,'interactive',matrix);
      const managed=this.work.claim(p,a,r,controller,l);
      Object.assign(t,{pane,terminal:a.terminal_id,name:managed.alias,session:a.agent_session??undefined,startSeq:a.state_change_seq,
        seq:a.state_change_seq,revision:a.revision,reused:managed.native_perm!==l.perm,adoptedDispatch:managed.adopted&&!managed.adopted_sent,
        project_id:selected.project_id,role:binding?.project_id===selected.project_id?binding.role:undefined,
        slot:slot?.slot??(binding&&roleSessions(binding).find(s=>same(s.route,r)&&s.pane_id===pane&&s.terminal_id===a.terminal_id)?.slot),...lineage});
      this.install(t);
      await this.submitInteractive(t,'assigned',a,pre);
      if(t.adoptedDispatch&&!pre?.active){
        const fresh=this.db.pane(r,pane);
        if(fresh&&matches(t,fresh.agent))this.db.savePane({...fresh,adopted_sent:true});
      }
      return t;
    });
    return !role&&initialBinding?this.lock(this.roleKey(initialBinding),dispatch):dispatch();
  }
  private runHeadless(t:Task,mode:'assigned'|'resume'|'fallback'){
    t.state='submitted';t.activityAt=Date.now();this.save(t);
    const controller=new AbortController();
    const done=headless(t,dispatch(t,mode),controller.signal,pid=>{
      t.process={pid,stamp:processStamp(pid)};this.save(t);
    },t.native_extra).then(res=>{
      const cur=this.db.task(t.task);
      if(!cur||cur.attempt!==t.attempt||terminal(cur.state)||this.stopping) return;
      cur.process=undefined;
      if(res.session&&redact(res.session.value)===res.session.value)cur.session=res.session;
      cur.stop_reason=res.reason;
      if(res.ok){
        const written=this.artifact(cur);
        if(written){if(redact(written)!==written) writeMailboxFile(cur.mail,cur.out,redact(written));}
        else writeMailboxFile(cur.mail,cur.out,redact(res.output));
        this.complete(cur,true,'completed');return;
      }
      if(res.output?.trim())writeMailboxFile(cur.mail,cur.out,redact(res.output));
      if(res.diagnostic)cur.diag=diagnostic(cur.mail,cur.retries,'headless',res.diagnostic);
      if(res.reason==='question_blocked'){
        cur.state='blocked';cur.reason='question_blocked';this.save(cur);
        this.queue.enqueue(cur,'blocked','blocked(question)','question_blocked',{diag:cur.diag});return;
      }
      this.failure(cur,classify(res.reason,res.reason));
    }).catch(e=>{
      const cur=this.db.task(t.task);
      if(cur&&cur.attempt===t.attempt&&!terminal(cur.state)&&!this.stopping){
        cur.process=undefined;cur.stop_reason=errcode(e);this.complete(cur,false,errcode(e));
      }
    }).finally(()=>{if(this.running.get(t.task)?.controller===controller)this.running.delete(t.task);});
    this.running.set(t.task,{controller,done});
  }
  private async startHeadless(inv:Invocation,id:string,prev:Task|undefined,r:Route,project?:Project,role?:Role){
    const o=executionPolicy({...inv.opts,channel:inv.opts.channel??role?.default_channel},role,role?.launch);
    const k=kindOf(o.kind),l=launchWithPolicy(k,o,role?.launch);
    const matrix=this.dispatchMatrix(o);
    compliance(l,r,o,inv.ctx,true,matrix.channels);
    if('machine' in r||o.session)return invalid('Headless run is local; use start/send for a remote Herdr Worker.');
    const transport=transportFor(k,str(o,'transport'));
    native(l,inv.extra);
    const c=await this.work.caller(inv.ctx);
    if(prev)await this.owner(prev,inv.ctx,c);
    if(role)await this.work.owns(role.controller,c,false,inv.ctx.operator);
    const controller=await this.work.controller(inv,c)??role?.controller;
    const cwd=localCwd(inv.ctx.cwd,str(o,'cwd'));
    const dispatchProject=project??(prev?this.work.projects.task(prev):this.work.projects.resolve(cwd));
    const lineage=await this.resolveParentTask(inv,id,c);
    const task=this.initial({...inv,opts:o},id,prev,r,l,cwd,role||o.bg||o.controller!==undefined?controller:undefined,'headless',matrix);
    Object.assign(task,{controller,transport,project_id:dispatchProject.project_id,role:role?.role,...lineage});
    task.native_extra=inv.extra;
    this.install(task);this.runHeadless(task,'assigned');
    return task;
  }

  private async run(inv:Invocation,signal:AbortSignal){
    const o=inv.opts,r=route(inv),id=taskId(str(o,'task')??'task-'+randomUUID().slice(0,12));
    const t=await this.lock(id,()=>this.startHeadless(inv,id,this.previous(id),r));
    if(o.bg) return success(received(t));
    const abort=()=>{
      const current=this.db.task(t.task);
      if(current&&current.turn===t.turn&&active(current)){
        this.complete(current,false,'interrupted',false);this.running.get(t.task)?.controller.abort();
      }
    };
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted) abort();
    try {
      // Bound a foreground client independently of any future quota plan.
      return await this.waitTask(t,(t.timeout??300)+10,signal,true);
    } finally {signal.removeEventListener('abort',abort);}
  }
  private artifact(t:Task){
    try{
      const v=readMailboxFile(t.mail,t.out,false)?.content;
      return v?.trim()?v:undefined;
    }catch(e){if(e instanceof FlowError&&['invalid_args','invalid_mailbox','file_too_large'].includes(e.code))return undefined;throw e;}
  }
  private probe(t:Task,a?:Agent):ProgressProbe {
    let artifact:string|undefined;
    try{
      const stat=lstatSync(t.out);
      if(stat.isFile()&&stat.size>0&&stat.size<=1024*1024)artifact=`${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    return {seq:a?.state_change_seq??t.seq,revision:a?.revision??t.revision,artifact};
  }
  private async livenessFingerprint(t:Task){
    let screenHash='';
    try{screenHash=signature(await screen(t.route,t.pane!,20));}catch{/* File progress remains available when the screen is unreachable. */}
    const files:[string,string][]=[['out',t.out]],stamps:string[]=[];
    if(!('machine' in t.route)&&t.session?.kind==='path'&&t.session.value)files.push(['sess',t.session.value]);
    for(const [kind,path] of files){
      try{const s=lstatSync(path);stamps.push(`${kind}:${s.ino}:${s.size}:${s.mtimeMs}`);}
      catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    }
    return {screenHash,fileStamp:stamps.join('|')};
  }
  private humanResumed(t:Task,baseline:ProgressProbe,a:Agent|undefined,stalled=false){
    const now=this.probe(t,a);
    // A stall may already be recorded as working; only new activity invalidates it.
    const resumed=!!a&&((a.agent_status==='working'&&!stalled)||
      (baseline.seq!==undefined&&a.state_change_seq>baseline.seq)||
      (stalled&&a.revision!==baseline.revision));
    const output=now.artifact&&now.artifact!==baseline.artifact?this.artifact(t):undefined;
    if(!resumed&&!output)return false;
    this.stallProbes.delete(t.task+':'+t.attempt);
    this.db.transaction(()=>{
      this.db.scheduleState(t,'cancelled');
      this.queue.supersedeResume(t);
      this.queue.unblock(t);
      this.setPaneQuota(t,null);
      this.clearWait(t);
      this.db.audit(t.task,'superseded_by_human_resume');
      t.state='submitted';t.reason=undefined;t.nextAt=undefined;t.recoveryProbe=undefined;
      t.activityAt=Date.now();t.settledAt=undefined;t.recoveryMode=undefined;t.stalled=false;t.rebuild=false;t.block=undefined;
      if(a){
        t.working=a.agent_status==='working';t.startSeq=t.seq=a.state_change_seq;t.revision=a.revision;
        t.session=a.agent_session??t.session;
      }
      this.save(t);
    });
    if(output&&a?.agent_status!=='working'){
      const safe=redact(output);if(safe!==output)writeMailboxFile(t.mail,t.out,safe);
      this.complete(t,true,'artifact_written');
    }
    return true;
  }
  private async revalidateResume(e:Delivery){
    return this.lock(e.task,async()=>{
      const t=this.db.task(e.task);
      if(!t||t.attempt!==e.attempt||!active(t))return false;
      let a:Agent|undefined;
      try{a=await this.verify(t);}catch(err){
        if(errcode(err)!=='identity_changed')this.humanResumed(t,e.probe!,undefined,e.type==='stalled');
        return false;
      }
      return !this.humanResumed(t,e.probe!,a,e.type==='stalled');
    });
  }
  private complete(t:Task,ok:boolean,reason:string,notify=true,fromRecovery=false){
    this.stallProbes.delete(t.task+':'+t.attempt);
    this.quotaChecked.delete(t.attempt);
    this.db.transaction(()=>{
      if(fromRecovery)this.queue.supersedeResume(t);
      this.queue.unblock(t);
      this.setPaneQuota(t,null);
      this.clearWait(t);
      t.state=ok?'succeeded':'failed';t.reason=reason;t.nextAt=undefined;t.process=undefined;t.recoveryProbe=undefined;
      t.block=undefined;
      this.save(t);this.db.scheduleState(t,fromRecovery?'cancelled':'completed');
      if(t.late_corrected&&reason==='worker_replied')this.db.audit(t.task,'late_reply_accepted',t.attempt);
      this.db.audit(t.task,t.state,reason);
      if(notify)this.queue.enqueue(t,'result',t.state,t.note??(ok?undefined:reason+' (retries='+t.retries+')'),
        {out:ok||this.artifact(t)?t.out:undefined,diag:t.diag,late_corrected:t.late_corrected});
      else this.queue.discard(t,'superseded_by_terminal');
    });
  }
  private failure(t:Task,reason:string){
    this.stallProbes.delete(t.task+':'+t.attempt);
    const next=recovery(t,reason);
    this.db.transaction(()=>{
      if(t.state==='blocked')this.queue.unblock(t);
      t.reason=reason;t.startedAt=Date.now();t.block=undefined;t.recoveryMode=next.type==='fallback'?'fallback':'resume';
      this.db.audit(t.task,'business_failure',reason);
      if(next.type==='failed') return;
      t.nextAt=next.type==='fallback'?Date.now():next.at;
      t.state=next.type==='fallback'?'retrying':next.type;
      t.recoveryProbe=t.mode==='interactive'?this.probe(t):undefined;
      this.save(t);this.db.schedule(t,t.nextAt);
      if((reason==='interrupted'||reason==='settled_no_reply')&&t.recoveryProbe){
        this.queue.enqueue(t,reason,reason,'Awaiting retry.',{probe:t.recoveryProbe});
      }
      if(next.type==='scheduled_retry'){
        t.quotaUsed=true;this.save(t);
        this.queue.enqueue(t,'scheduled_retry','scheduled_retry',reason+'; '+new Date(t.nextAt).toISOString(),{diag:t.diag});
      }
    });
    if(next.type==='failed') this.complete(t,false,reason);
  }
  private rejectAgyPlan(t:Task){
    t.fallback=[];t.delays=[];t.recoveryMode=undefined;
    this.complete(t,false,'compliance_blocked',true,true);
  }
  private async advance(t:Task,forced?:Launch,manual=false){
    if(!manual&&t.launch.kind==='agy'){this.rejectAgyPlan(t);return;}
    let verified:Agent|undefined;
    if(t.mode==='interactive'&&t.pane&&t.recoveryProbe){
      try{verified=await this.verify(t);}catch(err){
        const code=errcode(err);
        if(code==='identity_changed'){this.complete(t,false,'identity_changed');return;}
        if(!missing.test(code)){
          if(this.humanResumed(t,t.recoveryProbe,undefined))return;
          if(manual)throw err;
          t.nextAt=Date.now()+Math.max(1000,controlDelays()[0]);
          this.db.transaction(()=>{this.save(t);this.db.schedule(t,t.nextAt!);});
          return;
        }
      }
      if(this.humanResumed(t,t.recoveryProbe,verified))return;
    }
    const previous=t.attempt;
    this.stallProbes.delete(t.task+':'+previous);
    this.quotaChecked.delete(previous);
    if(t.launch.kind==='agy'){t.fallback=[];t.delays=[];}
    this.setPaneQuota(t,null);
    this.clearWait(t);
    t.worker_start=undefined;t.preSendQuotaBaseline=undefined;t.late_corrected=undefined;
    let mode=t.recoveryMode??'resume';
    const choice=forced??(mode==='fallback'?t.fallback[0]:undefined);
    if(choice){
      mode='fallback'; if(!forced)t.fallback=t.fallback.slice(1);
      t.launch=choice;t.name=choice.kind;t.retries=0;t.session=undefined;t.rebuild=t.mode==='interactive';
      if(t.mode==='headless'){t.transport=transportFor(choice.kind);t.native_extra=undefined;}
    } else if(!manual&&t.state==='retrying'&&mode!=='fallback') t.retries++;
    const oldPane=t.pane;
    const plan=t.state==='scheduled_retry';
    t.attempt=attempt();t.activityAt=t.startedAt=Date.now();t.state='dispatching';t.nextAt=undefined;t.reason=undefined;t.working=false;t.settledAt=undefined;t.stalled=false;t.stop_reason=undefined;t.process=undefined;
    t.block=undefined;t.lastClassified=undefined;t.autoSignature=undefined;t.autoCount=0;t.recoveryMode=mode;t.recoveryProbe=undefined;
    this.db.transaction(()=>{
      this.db.scheduleState({...t,attempt:previous},plan?'triggered':'completed');
      this.save(t);this.queue.discard(t,'superseded_by_new_attempt');
      this.db.audit(t.task,choice?'fallback_switched':plan?'scheduled_retry_triggered':manual?'manual_retry':'retry',choice?.kind??String(t.retries));
      if(choice)this.queue.enqueue(t,'fallback_switched','fallback_switched','接力至 '+choice.kind,{out:this.artifact(t)?t.out:undefined,diag:t.diag});
    });
    if(t.mode==='headless'){this.runHeadless(t,mode);return;}
    try {
      const submit=async(a:Agent)=>{
        const pre=t.launch.kind==='agy'&&(idle(a)||a.agent_status==='blocked')?await this.preSendQuota(t.route,a):undefined;
        if(!idle(a)&&!pre?.active) throw new FlowError('pane_not_ready','Worker pane is not ready to resume.');
        t.startSeq=a.state_change_seq;t.seq=a.state_change_seq;t.revision=a.revision;
        this.save(t);await this.submitInteractive(t,mode,a,pre);
      };
      let reused=false;
      if(oldPane&&!t.rebuild){
        reused=await this.work.lock(t.route,oldPane,async()=>{
          let a=verified;
          if(!a){
            try{a=await this.verify(t);}catch(e){if(!missing.test(errcode(e))) throw e;t.rebuild=true;return false;}
          }
          this.work.assertFree(t,t.route,a.pane_id);
          await submit(a);
          return true;
        });
      }
      if(!reused){
        t.rebuild=true;this.save(t);
        const binding=t.project_id&&t.role?{project_id:t.project_id,role:t.role}:undefined;
        const rebuild=()=>this.rebuildWorker(t,binding);
        const a=binding?await this.lock(this.roleKey(binding),rebuild):await rebuild();
        if(!a)return;
        await this.work.lock(t.route,a.pane_id,async()=>{
          this.work.assertFree(t,t.route,a.pane_id);
          await submit(a);
        });
      }
    }catch(e){
      if(this.db.task(t.task)?.state==='delivery_unknown') return;
      if(errcode(e)==='identity_changed') this.complete(t,false,'identity_changed');
      else this.failure(t,missing.test(errcode(e))?'pane_gone':transient.test(errcode(e))?'network_error':'interrupted');
    }
  }
  private async rebuildWorker(t:Task,binding?:Pick<Role,'project_id'|'role'>){
    const original=this.db.task(t.task);
    if(!original||!active(original)||original.attempt!==t.attempt)return;
    const role=binding?this.db.role(binding.project_id,binding.role):undefined;
    const sessions=role?roleSessions(role):[];
    const slot=sessions.find(s=>s.pane_id===t.pane&&s.terminal_id===t.terminal&&same(s.route,t.route));
    if(sessions.length&&!slot)throw new FlowError('identity_changed','The original role slot changed before recovery.');
    const name=t.launch.kind+'-tmp-'+randomUUID().slice(0,4);
    const flags=native(t.launch),resume=t.session?resumeArgs(t.launch,t.session):[];
    if(t.launch.kind==='codex'&&t.launch.perm==='readonly')flags.push(...readonlyCodexMcpArgs());
    const ctx:Context={cwd:t.cwd,route:t.route,caller:t.controller};
    const {agent}=await startPane({ctx,opts:{place:'workspace',cwd:t.cwd}},t.route,name,t.launch.kind,[...resume,...flags]);
    return this.work.lock(t.route,agent.pane_id,async()=>{
      let live=await get(t.route,agent.pane_id);
      if(!sameSession(agent,live)||live.agent!==t.launch.kind||!sessionsEqual(agent.agent_session,live.agent_session))
        throw new FlowError('identity_changed','The replacement worker identity changed.');
      if(!role&&await renameAgent(t.route,live.pane_id,null))live={...live,name:undefined};
      const current=this.db.task(t.task);
      if(!current||!active(current)||current.attempt!==t.attempt)return;
      const freshRole=binding?this.db.role(binding.project_id,binding.role):undefined;
      if(binding&&(current.project_id!==binding.project_id||current.role!==binding.role||!!freshRole!==!!role||
        slot&&(!freshRole||!roleSessions(freshRole).some(s=>s.slot===slot.slot&&s.pane_id===slot.pane_id&&
          s.terminal_id===slot.terminal_id&&same(s.route,slot.route)))))
        throw new FlowError('identity_changed','The original role binding changed during recovery.');
      t.name=slot?.alias??freshRole?.role??live.pane_id;
      t.pane=live.pane_id;t.terminal=live.terminal_id;t.session=live.agent_session??t.session;t.reused=false;t.rebuild=false;
      const pane:ManagedPane={agent:live,route:t.route,launch:t.launch,alias:live.pane_id,controller:current.controller,
        adopted:false,native_perm:t.launch.perm,zero_turn:!resume.length,start_seq:resume.length?undefined:live.state_change_seq,
        native_workspace_mode:t.launch.perm==='auto-workspace'?t.launch.workspace_mode??defaultWorkspaceMode(t.launch.kind):undefined,
        auto_guard:t.launch.perm==='auto-workspace'||t.launch.perm==='yolo',project_id:t.project_id};
      this.save(t);
      if(freshRole){
        const bound=await this.work.attachNamed(pane,freshRole,slot?{replace:String(slot.slot)}:undefined);
        t.slot=roleSessions(bound).find(s=>s.pane_id===live.pane_id&&same(s.route,t.route))?.slot;
        t.name=this.db.pane(t.route,live.pane_id)?.alias??t.name;
      }else this.db.savePane(pane);
      return live;
    });
  }
  private async recoverCommand(method:'resume'|'retry',inv:Invocation){
    const id=taskId(inv.target);
    return this.lock(id,async()=>{
      const t=this.task(id),role=t.project_id&&t.role?this.db.role(t.project_id,t.role):undefined;
      const o=executionPolicy(inv.opts,role,t.launch);
      const choice=str(o,'switch'), timed=schedule(o);
      await this.owner(t,inv.ctx);
      if(this.running.has(id)||['dispatching','closing','close_unknown'].includes(t.state))throw new FlowError('task_busy','The task is currently running or closing.');
      const selected=choice?fallbackSpecs(choice,t.launch.perm,channels(str(o,'matrix')??readConfig(this.root).matrix)):[];
      if(selected.length>1) return invalid('--switch accepts one fallback channel.');
      if(t.launch.kind==='agy'){
        if(o.bg||o.unattended||timed.at||timed.after||o.retry_backoff||Number(o.max_retries??0)>0||(method==='retry'&&!selected.length))
          throw new FlowError('compliance_blocked','agy cannot be retried automatically or on a timer.');
        if(!selected.length) compliance(launchWithPolicy(t.launch.kind,o,t.launch),t.route,o,inv.ctx);
      }
      let live:Agent|undefined;
      if(t.mode==='interactive'&&t.pane){
        try{live=await this.verify(t);}catch(e){if(!missing.test(errcode(e)))throw e;}
        if(live?.agent_status==='working'){
          if(active(t)&&(t.recoveryProbe||t.stalled))this.humanResumed(t,t.recoveryProbe??this.probe(t),live);
          return success({task:id,already_running:true,reason:'already_running_resumed_by_human'});
        }
        if(t.recoveryProbe&&this.humanResumed(t,t.recoveryProbe,live))return success(received(this.task(id)));
        t.recoveryProbe=this.probe(t,live);
      }
      if(t.state==='submitted'&&!t.stalled)throw new FlowError('task_busy','The worker is active; settle it before attempting recovery.');
      if(t.state==='succeeded'||t.state==='cancelled')throw new FlowError('task_terminal','Start a new turn for this task.');
      if(o.retry_backoff!==undefined||o.max_retries!==undefined)t.delays=backoff(o,t.delays);
      if(method==='retry')t.retries=0;
      const brief=str(o,'brief');
      if(brief!==undefined)writeMailboxFile(t.mail,t.brief,input(brief));
      if(timed.at!==undefined||timed.after!==undefined){
        if(selected.length)t.fallback=[...selected,...t.fallback];
        const at=timed.at??Date.now()+timed.after!;
        t.state='scheduled_retry';t.nextAt=at;t.recoveryMode=selected.length?'fallback':'resume';
        this.db.transaction(()=>{this.save(t);this.db.schedule(t,at);this.db.audit(id,'scheduled_retry',new Date(at).toISOString());this.queue.enqueue(t,'scheduled_retry','scheduled_retry',new Date(at).toISOString());});
      }else{
        const retryNow=inv.ctx.operator===true&&method==='retry'&&t.state==='scheduled_retry'&&!choice;
        if(!retryNow)t.recoveryMode=selected.length?'fallback':'resume';
        await this.advance(t,selected[0],true);
      }
      return success(received(this.task(id)));
    });
  }
  private async observe(t:Task){
    let a:Agent;
    try{a=await this.verify(t);}catch(e){
      if(missing.test(errcode(e))){t.rebuild=true;return this.failure(t,'pane_gone');}
      if(errcode(e)==='identity_changed')return this.complete(t,false,'identity_changed');
      return;
    }
    const now=Date.now(),seq=a.state_change_seq,key=t.task+':'+t.attempt;
    const agyQuotaDue=t.launch.kind==='agy'&&t.worker_start==='unconfirmed'&&now-t.startedAt>=this.quotaAsync&&!this.quotaChecked.has(t.attempt);
    const codexQuotaWindow=Math.max(this.quotaSync*5,15000);
    const codexQuotaDue=t.launch.kind==='codex'&&seq===t.startSeq&&!t.working&&now-t.startedAt>=this.quotaSync&&now-t.startedAt<codexQuotaWindow;
    const quotaCheckDue=agyQuotaDue||codexQuotaDue;
    if(t.seq!==seq||t.revision!==a.revision){
      this.stallProbes.delete(key);
      this.noticeReprobe.delete(key);
      t.seq=seq;t.revision=a.revision;t.activityAt=now;t.stalled=false;
    }
    if(a.agent_status!=='working')this.stallProbes.delete(key);
    if(a.agent_status!=='blocked')this.noticeReprobe.delete(key);
    if(a.agent_session)t.session=a.agent_session;
    // A quota banner can leave Herdr reporting an idle pane. Only observed work clears it.
    if(t.block?.kind==='quota'&&a.agent_status!=='working'){this.save(t);return;}
    if(a.agent_status==='blocked'){
      t.working=true;t.settledAt=undefined;
      const lastNotice=this.noticeReprobe.get(key);
      if(t.lastClassified===seq||lastNotice!==undefined&&now-lastNotice<this.sampleInterval){
        if(this.handleQuota(t,a))return;
        this.save(t);return;
      }
      let raw='';
      try{raw=await screen(t.route,t.pane!,40);}catch{/* Leave an unknown block for the controller. */}
      if(this.handleQuota(t,a,{at:Date.now(),raw})){this.noticeReprobe.delete(key);return;}
      const kind=classifyBlock(raw);
      if(kind!=='permission'&&isNonBlockingNotice(t.launch.kind,raw)){
        this.queue.unblock(t);
        this.noticeReprobe.set(key,now);
        t.lastClassified=undefined;
        t.worker_start='confirmed';t.activityAt=now;t.state='submitted';t.block=undefined;t.reason=undefined;
        this.save(t);return;
      }
      this.noticeReprobe.delete(key);
      t.lastClassified=seq;
      t.worker_activity=null;t.settleWaitStartedAt=undefined;
      t.state='blocked';t.reason=undefined;
      const diag=diagnostic(t.mail,seq,'blocked',raw),sig=signature(raw);
      t.diag=diag;t.block={seq,kind,diag,reason:kind==='permission'?'approval_required':kind==='question'?'user_question':'unknown_prompt',since:now};
      const pane=t.pane?this.db.pane(t.route,t.pane):undefined;
      if(pane?.native_perm!=='readonly'&&['auto-workspace','yolo'].includes(t.launch.perm)&&
        (t.launch.perm==='yolo'?kind!=='question':kind==='permission')){
        const key=approveKey(t.launch.kind,raw,t.launch.perm==='yolo'),count=t.autoSignature===sig?(t.autoCount??0):0;
        if(count>=3)t.block.reason='approval_loop';
        else if(key){
          let latest:Agent|undefined;
          try{latest=await this.verify(t);}catch{/* Leave manual control in place. */}
          if(latest&&(latest.agent_status!=='blocked'||latest.state_change_seq!==seq)){
            t.state='submitted';t.block=undefined;this.save(t);this.queue.unblock(t);return;
          }
          if(latest&&this.handleQuota(t,latest))return;
          if(latest){
            t.autoSignature=sig;t.autoCount=count+1;t.block.approved=true;this.save(t);
            try{await keys(t.route,t.pane!,[key]);this.db.audit(t.task,'auto_approved',String(seq));return;}
            catch{t.block.approved=false;t.block.reason='approval_delivery_unknown';}
          }
        }
      }
      this.save(t);
      this.queue.enqueue(t,'blocked','blocked('+kind+')',t.block.reason,{diag,seq});
      return;
    }
    if(t.block||t.state==='blocked'){
      if(t.block?.kind==='quota')t.preSendQuotaBaseline=t.block.signature;
      this.queue.unblock(t);t.block=undefined;t.state='submitted';t.settledAt=undefined;
      t.reason=undefined;
    }
    if(a.agent_status==='working'){
      this.setPaneQuota(t,null);
      this.clearWait(t);
      t.worker_start='confirmed';
      t.working=true;t.settledAt=undefined;t.state='submitted';
      if(!t.stalled&&now-t.activityAt>=this.stall){
        const previous=this.stallProbes.get(key);
        if(!previous){
          const fp=await this.livenessFingerprint(t);
          this.stallProbes.set(key,{...fp,checkedAt:now});this.save(t);return;
        }
        if(now-previous.checkedAt<this.stallConfirm){this.save(t);return;}
        const current=await this.livenessFingerprint(t),latest=this.db.task(t.task);
        this.stallProbes.delete(key);
        if(!latest||latest.attempt!==t.attempt||latest.state!==t.state||latest.stalled!==t.stalled)return;
        if((previous.screenHash!==''&&current.screenHash!==''&&current.screenHash!==previous.screenHash)||
          current.fileStamp!==previous.fileStamp){
          t.activityAt=Date.now();t.stalled=false;this.save(t);return;
        }
        t.stalled=true;this.queue.enqueue(t,'stalled','stalled','No recent Worker activity.',{probe:this.probe(t,a)});this.db.audit(t.task,'stalled');
      }
    }else if(idle(a)){
      this.confirmWorkerStart(t,a);
      const settling=t.working||seq!==t.startSeq||t.state==='delivery_unknown';
      if(settling||quotaCheckDue||(t.launch.kind==='agy'||t.launch.kind==='codex')&&quotaFailure(a)){
        await this.observeIdle(t,a,now,settling,quotaCheckDue);
        return;
      }
    }
    this.save(t);
  }
  private async observeIdle(t:Task,a:Agent,now:number,settling:boolean,quotaCheckDue:boolean){
    const {kind}=t.launch,explicit=explicitFailure(a);
    const desc=typeof explicit==='string'?explicit:explicit?.code;
    if(explicit&&!(['agy','codex'].includes(kind)&&quotaFailure(a))){
      this.failure(t,classify(desc,desc));return;
    }
    if(settling)t.settledAt??=now;
    const elapsed=t.settledAt!==undefined&&now-t.settledAt>=this.settle;
    const initialCodexScan=kind==='codex'&&quotaCheckDue&&!this.quotaChecked.has(t.attempt);
    const sampleNeeded=kind==='agy'||kind==='codex'&&(elapsed||quotaCheckDue||!!explicit);
    const sample=sampleNeeded?await this.sampleStatus(t.route,a,kind==='agy'?8:12,
      {fresh:initialCodexScan,notBefore:kind==='agy'&&quotaCheckDue?t.startedAt+this.quotaAsync:0}):undefined;
    if(sampleNeeded&&!sample&&!explicit){this.save(t);return;}
    if(quotaCheckDue&&sample)this.quotaChecked.add(t.attempt);
    if(this.handleQuota(t,a,sample))return;
    if(explicit){
      this.failure(t,classify(desc,desc));return;
    }
    if(!settling){this.save(t);return;}
    if(kind==='codex'&&sample&&detectCodexWorking(sample.raw)){
      t.working=true;t.worker_start='confirmed';t.settledAt=undefined;t.activityAt=now;t.state='submitted';
      this.save(t);return;
    }
    if(kind==='agy'){
      if(sample&&detectAgyBackgroundTasks(sample.raw)>0){
        t.worker_activity='background_wait';t.backgroundWaitStartedAt??=now;
        t.settleWaitStartedAt=undefined;t.settledAt=undefined;t.activityAt=now;
        if(now-t.backgroundWaitStartedAt<this.agyBackgroundMax){
          t.state='submitted';this.save(t);return;
        }
        t.worker_activity=null;
      }else{
        t.worker_activity=null;t.settleWaitStartedAt??=now;
        if(now-t.settleWaitStartedAt<this.agyGrace){this.save(t);return;}
      }
    }else if(!elapsed){this.save(t);return;}
    if(sample){
      const latest=await this.verify(t).catch(()=>undefined);
      if(!latest||!idle(latest)||latest.state_change_seq!==a.state_change_seq||this.statusIdentity(latest)!==sample.terminal){
        this.save(t);return;
      }
      if(explicitFailure(latest)){this.save(t);return;}
    }
    const output=this.artifact(t);
    if(output){
      const safe=redact(output);
      if(safe!==output)writeMailboxFile(t.mail,t.out,safe);
      this.complete(t,true,'artifact_written');return;
    }
    this.failure(t,'settled_no_reply');
  }
  private roleKey(role:Pick<Role,'project_id'|'role'>){return 'role:'+role.project_id+'/'+role.role;}
  private instantiateGlobalRole(project:Project,name:string):Role|undefined{
    const tmpl=globalRole(name);
    if(!tmpl)return undefined;
    const created:Role={...tmpl,project_id:project.project_id,role:name,source:'manual',binding_mode:'unbound'};
    this.db.saveRole(created);
    return created;
  }
  private resolvedProject(inv:Invocation,cwd=inv.ctx.cwd){
    return this.work.projects.resolve(cwd,str(inv.opts,'project'));
  }
  private roleFree(role:Role){
    if(roleActive(role,this.db.tasks())||roleSessions(role).some(s=>this.work.isLocked(s.route,s.pane_id)))
      throw new FlowError('role_busy','Wait for the active role task before changing its binding.');
  }
  private requireRoleSlot(role:Role,target:string){
    const slot=roleSessions(role).find(s=>s.pane_id===target||String(s.slot)===target);
    if(!slot)return invalid('The selected slot is not bound to this role.');
    return slot;
  }
  private roleSlotFree(slot:RoleSession){
    if(roleSessionActive(slot,this.db.tasks())||this.work.isLocked(slot.route,slot.pane_id))
      throw new FlowError('role_busy','Wait for the active slot before changing its binding.');
  }
  private async ownRole(role:Role,caller:Recipient|undefined,ctx:Context,selected?:RoleSession){
    const sessions=selected?[selected]:roleSessions(role);
    if(!sessions.length)await this.work.owns(role.controller,caller,false,ctx.operator);
    for(const s of sessions){
      const p=this.db.pane(s.route,s.pane_id);
      await this.work.owns(p?.agent.terminal_id===s.terminal_id?p.controller??s.controller:s.controller,caller,false,ctx.operator);
    }
  }
  private roleOptions(inv:Invocation,project:Project,role:Role):Opts{
    const o=executionPolicy(inv.opts,role,role.launch);
    const cwd=str(o,'cwd');
    if(cwd&&!isAbsolute(cwd)&&'machine' in route(inv))return invalid('Remote workspace override must be absolute.');
    const switching=o.kind!==undefined&&o.kind!==role.default_kind;
    return {
      ...o,
      kind:o.kind??role.default_kind,model:o.model??(switching?undefined:role.default_model),
      effort:o.effort??(switching?undefined:role.default_effort),provider:o.provider??(switching?undefined:role.default_provider),
      channel:o.channel??(switching?undefined:role.default_channel),perm:o.perm??role.default_perm,
      workspace_mode:o.workspace_mode??(switching?undefined:role.default_workspace_mode),
      cwd:cwd?localCwd(inv.ctx.cwd,cwd):role.cwd??(isAbsolute(project.root)?project.root:inv.ctx.cwd),
      worktree:typeof o.worktree==='string'?o.worktree:(o.worktree??role.worktree)?role.role+'-'+randomUUID().slice(0,8):undefined,
      controller:o.controller,attended:o.attended,unattended:o.unattended,bg:o.bg,matrix:o.matrix??readConfig(this.root).matrix,
      max_retries:o.max_retries,retry_backoff:o.retry_backoff,retry_at:o.retry_at,retry_after:o.retry_after,
      machine:o.machine,session:o.session,timeout:o.timeout,project:project.project_id,
    };
  }
  private async bindRole(inv:Invocation,project:Project,role:Role){
    const o=inv.opts,r=route(inv);
    if([o.pane!==undefined,!!o.spawn,!!o.headless].filter(Boolean).length!==1)
      return invalid('Choose exactly one of --pane, --spawn or --headless.');
    const replace=str(o,'replace')??(o.slot===undefined?undefined:String(o.slot));
    if(o.add&&role.binding_mode==='headless')return invalid('Replace the headless binding before adding an interactive slot.');
    if((o.add||replace!==undefined)&&o.headless)return invalid('Headless roles do not support interactive slots.');
    if(o.add&&replace!==undefined)return invalid('Choose --add or --replace.');
    const replaced=replace===undefined?undefined:this.requireRoleSlot(role,replace);
    const assertAvailable=()=>{
      if(replaced)this.roleSlotFree(replaced);
      else if(!o.add)this.roleFree(role);
      if(o.add&&o.spawn&&roleSessions(role).length>=roleMaxSessions(role))
        throw new FlowError('role_pool_full','Role has reached max_sessions.');
    };
    assertAvailable();
    const c=await this.work.caller(inv.ctx);
    await this.ownRole(role,c,inv.ctx,replaced);
    assertAvailable();
    let next:Role;
    if(o.pane!==undefined){
      if(o.worktree||o.cwd)return invalid('Use --spawn to create a pane in a specific workspace.');
      const matrix=o.matrix??readConfig(this.root).matrix;
      next=await this.work.bindExisting({...inv,opts:{...o,matrix,replace}},role);
    }else{
      const opts=this.roleOptions(inv,project,role);
      const kind=kindOf(opts.kind);
      if(o.headless){
        if(roleSessions(role).length>1&&o.replace===undefined)
          return invalid('Role has multiple bound sessions; unbind slots or pass --replace before switching to headless.');
        const l=launchWithPolicy(kind,opts);
        compliance(l,r,opts,inv.ctx,true,channels(str(opts,'matrix')));
        if('machine' in r||o.session)return invalid('Headless roles require local execution.');
        if(o.worktree)return invalid('Use a local --cwd for a headless role.');
        const controller=await this.work.controller(inv,c);
        this.roleFree(role);
        next={...role,binding_mode:'headless',pane_id:undefined,terminal_id:undefined,sessions:undefined,route:r,launch:l,controller,launch_cwd:str(opts,'cwd')};
        await this.work.detachNamed(role);
        this.db.saveRole(next);
      }else{
        await this.work.start({...inv,target:undefined,opts},role,{add:!!o.add,replace});
        next=this.db.role(role.project_id,role.role)!;
      }
    }
    if(o.close_old)await this.work.closeOld(role,next,inv.ctx,c);
    return next;
  }

  private async registerPane(method:'start'|'adopt',inv:Invocation){
    const o=inv.opts,requested=str(o,'role');
    const cwd=str(o,'cwd')?localCwd(inv.ctx.cwd,str(o,'cwd')):inv.ctx.cwd;
    if(str(o,'project')!==undefined)projectId(str(o,'project')!);
    if(requested===undefined)return this.work[method](inv);
    const name=roleName(requested);
    const r=route(inv);
    const agent=method==='adopt'&&str(o,'project')===undefined?
      await this.work.target(r,safeTarget(inv.target)):undefined;
    const project=agent?this.work.projects.pane(r,agent.agent,cwd,undefined,agent.p,true):this.resolvedProject(inv,cwd);
    return this.lock(this.roleKey({project_id:project.project_id,role:name}),async()=>{
      const role:Role=this.db.role(project.project_id,name)??{project_id:project.project_id,role:name,source:'manual',binding_mode:'unbound'};
      this.roleFree(role);
      await this.ownRole(role,await this.work.caller(inv.ctx),inv.ctx);
      this.roleFree(role);
      return this.work[method]({...inv,opts:executionPolicy({...o,project:project.project_id},role)},role);
    });
  }

  private async roleCommand(action:string,inv:Invocation){
    const {opts:o,ctx}=inv;
    if(o.global===true){
      if(action==='list')return {scope:'global',global_roles:readGlobalRoles()};
      const name=roleName(inv.target);
      if(action==='set'){
        const saved=saveGlobalRole(name,o,ctx.cwd);
        this.onLiveChange();
        return {scope:'global',...saved};
      }
      if(action==='remove'){
        const removed=removeGlobalRole(name);
        if(!removed)throw new FlowError('role_not_found','Global role template not found.');
        this.onLiveChange();
        return {scope:'global',role:name,removed:true};
      }
      return invalid('--global is supported with role list, set or remove.');
    }
    const project=this.resolvedProject(inv);
    if(action==='list'){
      const r=route(inv),live=await this.refreshRoute(r);
      if(o.context===true){
        const routes=new Map([[routeKey(r),r]]);
        if(!o.machine&&!o.session)for(const role of this.db.roles().filter(role=>role.project_id===project.project_id))
          for(const s of roleSessions(role))routes.set(routeKey(s.route),s.route);
        await Promise.all([...routes.values()].map(async r2=>this.sampleContext(r2,same(r,r2)?live:await this.refreshRoute(r2),project.project_id)));
      }
      const roles=this.views.roleViews(this.work.topologyView(r,live,ctx.cwd),r,this.db.tasks(),project.project_id);
      return {project_filter:project.project_id,roles:o.brief?roles.map(briefRole):roles,global_roles:o.brief?undefined:readGlobalRoles()};
    }
    const name=roleName(inv.target);
    return this.lock(this.roleKey({project_id:project.project_id,role:name}),async()=>{
      let old=this.db.role(project.project_id,name);
      if(action==='set'){
        const base=old??globalRole(name);
        const defaults=roleDefaults(o,ctx.cwd,base);
        const managedConfig=project.source==='config'&&isManagedProjectConfig(project.root);
        const configOverrides=!managedConfig&&old?.source==='config'?{
          ...old.config_overrides,
          ...Object.fromEntries(Object.entries(defaults).filter(([key,value])=>value!==old![key as keyof Role])),
        }:undefined;
        const role:Role=managedConfig
          ?{...(old??{project_id:project.project_id,role:name,source:'config' as const,config_root:project.root,binding_mode:'unbound' as const}),
            ...defaults,source:'config',config_root:project.root,config_overrides:undefined}
          :{...(old??{project_id:project.project_id,role:name,source:'manual' as const,binding_mode:'unbound' as const}),
            ...defaults,config_overrides:configOverrides};
        this.db.saveRole(role);
        if(managedConfig)this.work.projects.syncConfigFile(project.project_id);
        return this.singleRoleView(role,inv);
      }
      if(!old&&(action==='bind'||action==='start'))old=this.instantiateGlobalRole(project,name);
      if(!old)throw new FlowError('role_not_found','Role not found in the requested project.');
      if(action==='bind')return this.singleRoleView(await this.bindRole(inv,project,old),inv);
      if(action==='start'){
        if(!o.add&&old.binding_mode!=='unbound')
          throw new FlowError('role_already_bound','Role is already bound; use chflow role bind to replace or pass --add for a pooled role.');
        if(o.add&&(old.binding_mode==='headless'||roleSessions(old).length>=roleMaxSessions(old)))
          throw new FlowError('role_pool_full','Role has reached max_sessions.');
        await this.ownRole(old,await this.work.caller(ctx),ctx);
        await this.work.start({...inv,target:undefined,opts:this.roleOptions(inv,project,old)},old,{add:!!o.add});
        return this.singleRoleView(this.db.role(old.project_id,old.role)!,inv);
      }
      const paneFilter=action==='unbind'&&!o.all?str(o,'pane'):undefined;
      const scoped=paneFilter!==undefined?this.requireRoleSlot(old,paneFilter):undefined;
      const check=()=>scoped?this.roleSlotFree(scoped):this.roleFree(old!);
      check();
      await this.ownRole(old,await this.work.caller(ctx),ctx,scoped);
      check();
      const managedConfig=project.source==='config'&&isManagedProjectConfig(project.root);
      const remove=action==='remove'&&(old.source==='manual'||managedConfig);
      const next=await this.work.detachNamed(old,remove,paneFilter);
      if(!next||next.binding_mode==='unbound')this.rrCursor.delete(this.roleKey(old));
      if(remove&&managedConfig)this.work.projects.syncConfigFile(project.project_id);
      return next?this.singleRoleView(next,inv):{project_id:project.project_id,role:name,removed:true};
    });
  }

  private async singleRoleView(role:Role,inv:Invocation){
    const r=role.route??route(inv);
    const live=await this.refreshRoute(r);
    const current=this.db.role(role.project_id,role.role)??role;
    return this.views.roleView(current,r,this.work.topologyView(r,live,inv.ctx.cwd),this.db.tasks());
  }

  private async prune(inv:Invocation){
    const o=inv.opts,project=str(o,'project'),dryRun=o.dry_run===true;
    if(project)projectId(project);
    const routes=new Map([[routeKey(route(inv)),route(inv)]]);
    for(const p of this.db.panes())routes.set(routeKey(p.route),p.route);
    for(const role of this.db.roles())for(const s of roleSessions(role))routes.set(routeKey(s.route),s.route);
    const topology=await Promise.all([...routes.values()].map(async r=>({r,live:await this.work.liveTopology(r)})));
    const pruned_panes=topology.reduce((n,{r,live})=>n+this.work.sync(r,live,project,dryRun),0);
    const tasks=this.db.tasks(),known=this.db.project(project??'');
    const inScope=(t:Task)=>!project||t.project_id===project||!t.project_id&&known?.root===t.cwd;
    const projectTasks=project?new Set(tasks.filter(inScope).map(t=>t.task)):undefined;
    const retention={maxAgeMs:0,keepRecent:0,projectTasks,dryRun};
    const referencedParents=new Set(tasks.flatMap(t=>t.parent_task?[t.parent_task]:[]));
    const prunable=tasks.filter(t=>inScope(t)&&!this.locks.has(t.task)&&!referencedParents.has(t.task));
    const projectIds=o.projects||o.all?this.ephemeralProjects(tasks,topology,project):[];
    const pruned_deliveries=o.deliveries||o.all?this.db.pruneDeliveries(retention):0;
    const pruned_retries=o.retries||o.all?this.db.pruneRetries(retention):0;
    const pruned_audit=o.audit||o.all?this.db.pruneAudit(retention):0;
    const pruned_tasks=o.tasks||o.all?this.db.pruneTasks(prunable,dryRun):0;
    const pruned_projects=this.db.pruneProjects(projectIds,dryRun);
    const vacuumed=o.vacuum===true&&!dryRun;
    if(vacuumed)this.db.vacuum();
    return {pruned_panes,pruned_tasks,pruned_deliveries,pruned_retries,pruned_projects,pruned_audit,vacuumed,dry_run:dryRun};
  }
  private ephemeralProjects(tasks:Task[],topology:{r:Route;live:LiveTopology}[],project?:string){
    const pending=this.db.events(),byId=new Map(tasks.map(t=>[t.task,t]));
    const used=new Set(this.db.roles().filter(r=>r.binding_mode!=='unbound').map(r=>r.project_id));
    const roots=new Set<string>();
    const mark=(id:string|undefined,cwd?:string,local=true)=>{
      if(id)used.add(id);
      if(cwd)try{roots.add(canonicalRoot(cwd,local));}catch{/* Unreadable roots are not classified as missing. */}
    };
    for(const t of tasks)if(!terminal(t.state))mark(t.project_id,t.cwd,!('machine' in t.route));
    for(const e of pending){
      const task=byId.get(e.task);
      mark(e.project_id??task?.project_id,task?.cwd,!task||!('machine' in task.route));
    }
    for(const {r,live} of topology){
      if(live.herdr!=='reachable'){
        for(const p of this.db.panes().filter(p=>same(p.route,r)))mark(p.project_id,paneCwd(p.agent),!('machine' in r));
        continue;
      }
      for(const a of live.agents){
        const p=this.db.pane(r,a.pane_id),ov=this.db.projectOverrideRecord(r,a.pane_id,a.terminal_id);
        mark(ov&&this.work.projects.isOverrideValid(r,a,ov)?ov.project:p&&sameSession(p.agent,a)?p.project_id:undefined,
          a.cwd,!('machine' in r));
      }
    }
    const now=Date.now();
    return this.db.projects().filter(p=>(!project||p.project_id===project)&&!used.has(p.project_id)&&
      isEphemeralProject(p,now,0)&&!roots.has(canonicalRoot(p.root))).map(p=>p.project_id);
  }

  tick(){
    if(this.stopping)return;
    const routes=new Map<string,Route>();
    for(const p of this.db.panes())routes.set(routeKey(p.route),p.route);
    for(const role of this.db.roles())for(const s of roleSessions(role))routes.set(routeKey(s.route),s.route);
    for(const [key,state] of this.uiRoutes){
      if(state.clients)routes.set(key,state.route);
      else if(!routes.has(key)&&!state.pending)this.uiRoutes.delete(key);
    }
    for(const r of routes.values()){
      if(Date.now()-(this.uiRoutes.get(routeKey(r))?.sampledAt??0)<500)continue;
      void this.refreshRoute(r).catch(e=>{if(!this.stopping)this.db.audit(null,'topology_error',errcode(e));});
    }
    for(const t of this.db.tasks()){
      if(this.locks.has(t.task))continue;
      if(retrying(t)&&(t.launch.kind==='agy'||(t.nextAt??Infinity)<=Date.now())){
        this.track(this.lock(t.task,()=>this.advance(t)));continue;
      }
      if(t.mode==='interactive'&&['submitted','blocked','delivery_unknown'].includes(t.state)){
        if(t.block?.approved&&t.block.kind!=='quota'&&Date.now()-(t.block.since??Date.now())>=this.unblock&&t.lastClassified===t.block.seq){
          t.block.approved=false;t.block.reason='approval_unsettled';this.save(t);
          this.queue.enqueue(t,'blocked','blocked(permission)',t.block.reason,{diag:t.diag,seq:t.block.seq});
        }
        this.track(this.lock(t.task,()=>this.observe(t)));
      }
    }
    this.tickQueue();
  }
  private queueTick?:Promise<void>;
  private tickQueue(){
    if(this.stopping||this.queueTick)return;
    const work=this.queue.tick().finally(()=>{this.queueTick=undefined;});
    this.queueTick=work;this.track(work);
  }
  private routeState(r:Route){
    const key=routeKey(r),state:UiRoute=this.uiRoutes.get(key)??{route:r,clients:0};
    this.uiRoutes.set(key,state);
    return state;
  }
  watchUi(r:Route){
    const state=this.routeState(r);
    state.clients++;
    void this.refreshRoute(r).catch(()=>{});
    return ()=>{state.clients--;};
  }

  private refreshRoute(r:Route){
    const state=this.routeState(r);
    if(state.pending)return state.pending;
    state.sampledAt=Date.now();
    state.pending=this.work.liveTopology(r).then(topology=>{
      if(this.stopping)return topology;
      this.work.sync(r,topology);
      const agents=[...topology.agents].sort((a,b)=>a.pane_id.localeCompare(b.pane_id));
      if(topology.herdr==='reachable'){
        const current=new Map(agents.map(a=>[paneKey(r,a.pane_id),this.statusIdentity(a)]));
        const prefix=routeKey(r)+':';
        for(const [key,sample] of this.statusSamples)
          if(key.startsWith(prefix)&&current.get(key)!==sample.terminal)this.statusSamples.delete(key);
      }
      const fingerprint=JSON.stringify({herdr:topology.herdr,agents,labels:topology.labels});
      state.current=topology;
      for(const p of this.db.panes().filter(p=>same(p.route,r))){
        const a=agents.find(a=>sameSession(p.agent,a));
        if(a&&p.pending_restart)this.schedulePendingRestart(p,a);
        if(a?.agent_status==='blocked'&&p.auto_guard&&!p.pending_restart)this.schedulePaneGuard(p,a);
      }
      if(fingerprint!==state.fingerprint){
        state.fingerprint=fingerprint;
        if(state.clients)this.onLiveChange();
      }
      return topology;
    }).finally(()=>{state.pending=undefined;});
    return state.pending;
  }

  private async sampleContext(r:Route,live:LiveTopology,project?:string,roleFilter?:string){
    if(live.herdr!=='reachable')return;
    const candidates=this.db.panes().filter(p=>same(p.route,r)&&Date.now()-(p.context_sampled_at??0)>=30000)
      .flatMap(p=>{
        const a=live.agents.find(a=>sameSession(p.agent,a));
        if(!a||!compactCommand(a.kind).supported||roleFilter&&this.work.binding(p)?.role!==roleFilter)return [];
        if(project&&this.work.projects.pane(r,a,paneCwd(p.agent)??'.',undefined,p).project_id!==project)return [];
        return [{p,a}];
      });
    await Promise.all(candidates.map(({p,a})=>{
      const key=paneKey(r,a.pane_id);
      const ongoing=this.contextSampling.get(key);
      if(ongoing)return ongoing;
      const read=this.readContext(p,a).finally(()=>this.contextSampling.delete(key));
      this.contextSampling.set(key,read);
      return read;
    }));
  }
  private async readContext(p:ManagedPane,a:LiveTopology['agents'][number]){
    while(this.contextReaders.size>=4)await Promise.race(this.contextReaders);
    const {route:r}=p,pane=a.pane_id;
    const read=(async()=>{
      const raw=await screen(r,pane,8);
      const latest=await get(r,pane),current=this.db.pane(r,pane);
      if(!current||!sameSession(p.agent,current.agent)||!sameSession(current.agent,latest)||
        this.statusIdentity(a)!==this.statusIdentity(latest)||this.work.isRestarting(r,pane))return;
      this.db.savePane({...current,context_pct:parseContextUsage(a.kind,raw),context_sampled_at:Date.now()});
    })().catch(()=>{});
    this.contextReaders.add(read);
    try{await read;}finally{this.contextReaders.delete(read);}
  }

  private async maintenance(method:'compact'|'reset',inv:Invocation,signal:AbortSignal){
    const initial=await this.work.resolveTarget(inv),{r}=initial,pane=initial.agent.pane_id;
    return this.queue.runExclusive(r,pane,async()=>{
      if(signal.aborted)throw new FlowError('ipc_cancelled','Request cancelled.');
      if(method==='reset')return success(await this.work.switch({...inv,opts:{...inv.opts,fresh:true}},undefined,initial));
      return await this.work.lock(r,pane,async()=>{
        const {agent:a,p}=await this.work.target(r,pane),kind=a.agent;
        this.work.verifySelection(initial,a);
        await this.work.owns(p?.controller,await this.work.caller(inv.ctx),false,inv.ctx.operator);
        this.work.assertFree(undefined,r,pane);
        if(!idle(a))throw new FlowError('pane_not_ready','Wait for the pane to settle before compacting.');
        if(p?.quota_block)rejectQuota();
        const spec=compactCommand(kind);
        if(!spec.supported||!spec.command)throw new FlowError('maintenance_unsupported','Compact is not supported for '+kind+'.');
        const timeout=seconds(inv.opts.timeout,30,1,300)*1000;
        const before=await screen(r,pane,16).catch(()=>'');
        if(detectQuotaBanner(kind,before))rejectQuota();
        if(await hasDraft(r,pane))throw new FlowError('input_draft_present','Clear the pane input draft before running compact.',2);
        const latest=await get(r,pane);
        this.work.verifySelection(initial,latest);
        if(!idle(latest)||latest.state_change_seq!==a.state_change_seq||latest.revision!==a.revision)
          throw new FlowError('pane_not_ready','The pane changed while checking its input.');
        if(signal.aborted)throw new FlowError('ipc_cancelled','Request cancelled.');
        if(p?.zero_turn)this.db.savePane({...p,zero_turn:false});
        const beforeHash=signature(before);
        await prompt(r,pane,spec.command);
        const deadline=Date.now()+timeout,menuDeadline=Date.now()+1500;
        let sentSecond=false,confirmed=false,sawCompletionClear=!isCompactCompleted(kind,before);
        while(!signal.aborted&&Date.now()<deadline){
          const raw=await bounded(screen(r,pane,16),Math.max(0,deadline-Date.now()));
          const current=raw===undefined?undefined:await bounded(get(r,pane),Math.max(0,deadline-Date.now()));
          if(current&&raw!==undefined){
            this.work.verifySelection(initial,current);
            if(detectQuotaBanner(kind,raw))break;
            if(!isCompactCompleted(kind,raw))sawCompletionClear=true;
            if(idle(current)&&sawCompletionClear&&isCompactCompleted(kind,raw,beforeHash)){confirmed=true;break;}
            if(spec.needsSecondEnter&&!sentSecond&&!signal.aborted&&Date.now()<Math.min(menuDeadline,deadline)&&
              current.agent_status!=='working'&&signature(raw)!==beforeHash&&isCodexCompactMenu(raw)){
              await keys(r,pane,['enter']);sentSecond=true;
            }
          }
          await sleep(Math.max(0,Math.min(100,deadline-Date.now())),undefined,{signal}).catch(()=>{});
        }
        return success({pane_id:pane,kind,compacted:confirmed,status:confirmed?'compacted':'unconfirmed'});
      });
    });
  }

  async uiSnapshot(inv:Invocation,sequence:()=>number){
    const r=route(inv),state=this.routeState(r);
    const refresh=this.refreshRoute(r);
    const live=state.clients?await Promise.race([
      refresh,sleep<LiveTopology>(500,state.current??{herdr:'checking',agents:[]},{ref:false}),
    ]):await refresh;
    const opts=this.viewOptions(inv.opts,inv.ctx.operator===true);
    if(inv.opts.context===true){
      const scope=this.views.projectView(inv,r,live,{...opts,brief:false,includeAudit:false});
      await this.sampleContext(r,live,scope.project_filter,str(inv.opts,'role'));
    }
    const view=this.views.projectView(inv,r,live,opts);
    return {seq:sequence(),now:Date.now(),...view};
  }
  private viewOptions(o:Opts,hot=false):ProjectViewOpts{
    return {all:!!o.all,hot:hot&&!o.all,includeAudit:!!o.include_audit,allProjects:!!o.all_projects,
      recent:o.recent===undefined?undefined:Number(o.recent),brief:!!o.brief,
      waitingReason:(e,live)=>this.queue.waitingReason(e,live),
      isTyping:(r,pane,live)=>this.queue.isActivelyTyping(r,pane,live)};
  }
  private queueEntry(e:Delivery){
    const topology=this.uiRoutes.get(routeKey(e.recipient.route))?.current;
    const a=topology?.agents.find(a=>a.pane_id===e.recipient.pane);
    const live=a&&sameRecipientAgent(e.recipient,a)?a:topology?.herdr==='reachable'?{agent_status:'offline',live:false}:undefined;
    const waiting_reason=this.queue.waitingReason(e,live);
    const recipient_locator=this.work.paneLocation(e.recipient.route,e.recipient.pane,e.recipient)?.pane_locator;
    return {...e,recipient_locator,waiting_reason,...(waiting_reason?{waiting_sec:Math.max(0,Math.round((Date.now()-e.created)/1000))}:{})};
  }
  private taskLocator(t:Task){
    return t.pane?this.work.paneLocation(t.route,t.pane,{terminal:t.terminal,kind:t.launch.kind,session:t.session})?.pane_locator:undefined;
  }
  private auditRows(r:Route,task?:string,limit?:number){
    return this.db.logs(task,limit).map(row=>this.work.auditEntry(r,row));
  }
  private uiTasks(o:Opts){
    const state=str(o,'state')??'all',project=str(o,'project');
    if(project!==undefined)projectId(project);
    const limit=Math.trunc(seconds(o.limit,100,1,1000));
    const tasks=this.db.tasks().sort((a,b)=>b.startedAt-a.startedAt)
      .filter(t=>state==='all'||state==='active'&&active(t)||t.state===state)
      .map(t=>({t,project_id:this.work.projects.task(t).project_id}))
      .filter(row=>!project||row.project_id===project)
      .slice(0,limit).map(({t,project_id})=>({...compactTask(t),project_id,pane_locator:this.taskLocator(t)}));
    return success({tasks});
  }
  private uiFile(inv:Invocation){
    const t=this.task(inv.target),kind=inv.opts.kind,requested=inv.opts.turn;
    if(kind!=='brief'&&kind!=='out'&&kind!=='diag')return invalid('Choose brief, out or diag.');
    const turn=requested===undefined?t.turn:/^\d+$/.test(String(requested))?Number(requested):NaN;
    if(!Number.isSafeInteger(turn)||turn<1||turn>t.turn)return invalid('Turn is outside the task history.');
    const mail=resolve(t.mail),diag=t.block?.diag??t.diag;
    const path=kind==='diag'?(diag?resolve(diag):''):join(mail,'t'+turn+(kind==='brief'?'-brief.md':'-reply.md'));
    return success({task:t.task,kind,turn,path,exists:false,content:'',...(path?readMailboxFile(mail,path):undefined)});
  }
  private activePaneTask(r:Route,pane:string){
    return this.db.tasks().find(t=>t.pane===pane&&same(t.route,r)&&t.mode==='interactive'&&active(t));
  }
  private paneGuardEnabled(p:ManagedPane){
    return p.auto_guard===true&&['auto-workspace','yolo'].includes(p.launch.perm)&&
      p.native_perm!=='readonly'&&!p.quota_block&&
      !this.db.tasks().some(t=>t.pane===p.agent.pane_id&&same(t.route,p.route)&&!terminal(t.state));
  }
  private schedulePaneGuard(p:ManagedPane,a:SessionSnapshot&Pick<Agent,'agent_status'>){
    const key=paneKey(p.route,p.agent.pane_id),state=this.paneGuardState.get(key);
    if(!this.paneGuardEnabled(p)||this.paneGuardPending.has(key)||!sameSession(p.agent,a)||
      state?.terminal===a.terminal_id&&state.lastSeq===a.state_change_seq)return;
    this.paneGuardPending.add(key);
    this.track(this.observePaneGuard(p,a).finally(()=>this.paneGuardPending.delete(key)));
  }
  private async observePaneGuard(saved:ManagedPane,a:SessionSnapshot&Pick<Agent,'agent_status'>){
    const r=saved.route,pane=saved.agent.pane_id,key=paneKey(r,pane);
    await this.work.lock(r,pane,async()=>{
      const p=this.db.pane(r,pane),prior=this.paneGuardState.get(key);
      if(!p||!this.paneGuardEnabled(p)||!sameSession(p.agent,a)||a.agent_status!=='blocked'||
        prior?.terminal===a.terminal_id&&prior.lastSeq===a.state_change_seq)return;
      const raw=await screen(r,pane,40),sig=signature(raw);
      const state={terminal:a.terminal_id,lastSeq:a.state_change_seq,signature:sig,
        count:prior?.terminal===a.terminal_id&&prior.signature===sig?prior.count:0};
      this.paneGuardState.set(key,state);
      if(isNonBlockingNotice(p.launch.kind,raw)||detectQuotaBanner(p.launch.kind,raw))return;
      const blockKind=classifyBlock(raw);
      const ref=this.work.paneRef(r,pane,{terminal:a.terminal_id,session:a.agent_session??undefined});
      if(p.launch.perm==='yolo'?blockKind==='question':blockKind!=='permission'){
        this.db.audit(null,'pane_auto_approve_skipped',ref+' kind='+blockKind);return;
      }
      const approve=approveKey(p.launch.kind,raw,p.launch.perm==='yolo');
      if(state.count>=3){this.db.audit(null,'pane_auto_approve_skipped',ref+' approval_loop');return;}
      if(!approve){this.db.audit(null,'pane_auto_approve_skipped',ref+' unsafe_selection');return;}
      const latest=await get(r,pane);
      if(!sameSession(p.agent,latest)||latest.agent!==p.launch.kind||latest.agent_status!=='blocked'||
        latest.state_change_seq!==a.state_change_seq||
        !this.paneGuardEnabled(this.db.pane(r,pane)??p)||['agy','codex'].includes(p.launch.kind)&&quotaFailure(latest))return;
      state.count++;
      await keys(r,pane,[approve]);
      this.db.audit(null,'pane_auto_approved',ref+' seq='+a.state_change_seq);
      this.onLiveChange();
    });
  }
  private schedulePendingRestart(p:ManagedPane,a:SessionSnapshot&Pick<Agent,'agent_status'|'interactive_ready'|'launch_pending'>){
    const key=paneKey(p.route,p.agent.pane_id);
    if(this.stopping||!p.pending_restart||!sameSession(p.agent,a)||!idle(a)||this.work.isLocked(p.route,p.agent.pane_id)||
      this.pendingRestartInFlight.has(key)||this.db.tasks().some(t=>t.pane===p.agent.pane_id&&same(t.route,p.route)&&!terminal(t.state)))return;
    this.pendingRestartInFlight.add(key);
    this.track(this.runPendingRestart(p).finally(()=>this.pendingRestartInFlight.delete(key)));
  }
  private async runPendingRestart(p:ManagedPane){
    const pending=p.pending_restart!,pane=p.agent.pane_id;
    const ref=this.work.paneRef(p.route,pane,{terminal:p.agent.terminal_id,kind:p.agent.agent,session:p.agent.agent_session??undefined});
    const {requested_at,...opts}=pending;
    try{
      await this.work.switch({target:pane,ctx:{cwd:p.agent.foreground_cwd??p.agent.cwd??process.cwd(),route:p.route,operator:true},
        opts:{...opts,restart:true,allow_last:true}},requested_at);
      this.db.audit(null,'pane_auto_restarted',ref);
    }catch(e){
      if(errcode(e)==='restart_superseded')return;
      const current=this.db.pane(p.route,pane);
      if(current&&(!current.pending_restart||current.pending_restart.requested_at===requested_at))
        this.db.savePane({...current,last_restart_error:current.last_restart_error??errcode(e)});
      this.db.audit(null,'pane_auto_restart_failed',ref+' '+errcode(e));
    }finally{
      const current=this.db.pane(p.route,pane);
      if(current?.pending_restart?.requested_at===requested_at)this.db.savePane({...current,pending_restart:undefined});
      this.onLiveChange();
    }
  }
  private async cancelRestart(inv:Invocation){
    const r=route(inv),target=safeTarget(inv.target),p=this.db.panes().find(p=>same(p.route,r)&&(p.agent.pane_id===target||p.alias===target));
    if(!p)throw new FlowError('not_managed','Select a managed pane.');
    return this.work.lock(r,p.agent.pane_id,async()=>{
      const current=this.db.pane(r,p.agent.pane_id)!;
      this.db.savePane({...current,pending_restart:undefined});
      this.db.audit(null,'pane_restart_cancelled',this.work.paneRef(r,p.agent.pane_id));
      this.onLiveChange();return success({pane_id:p.agent.pane_id,cancelled:true});
    });
  }
  private uiSetPerm(inv:Invocation){
    const target=safeTarget(inv.target),requested=str(inv.opts,'perm'),rawWs=str(inv.opts,'workspace_mode');
    if(requested===undefined)return invalid('Provide a permission tier.');
    const perm=permission({perm:requested});
    const selected=this.db.task(target),r=selected?.route??route(inv);
    const pane=selected?selected.pane:this.db.panes().find(p=>same(r,p.route)&&(p.agent.pane_id===target||p.alias===target))?.agent.pane_id;
    if(!selected&&!pane)throw new FlowError('not_managed','Select a task or a managed pane.');
    const current=(pane?this.activePaneTask(r,pane):undefined)??selected;
    const apply=()=>{
      const p=pane?this.db.pane(r,pane):undefined;
      const running=pane?this.activePaneTask(r,pane):undefined;
      const ids=new Set([selected?.task,running?.task].filter((id):id is string=>!!id));
      const base=p?.launch??running?.launch??selected!.launch;
      const workspace_mode=rawWs!==undefined?workspaceMode(base.kind,rawWs):base.workspace_mode;
      this.db.transaction(()=>{
        if(p){
          const aligned=effectivePermMode(base.kind,perm,p.native_perm,workspace_mode,p.native_workspace_mode)==='native';
          const pending_restart=inv.opts.auto_restart&&!aligned?{perm,workspace_mode,model:base.model,effort:base.effort,provider:base.provider,
            allow_last:true,attended:true,requested_at:Date.now()}:undefined;
          this.db.savePane({...p,launch:{...p.launch,perm,workspace_mode},auto_guard:perm==='auto-workspace'||perm==='yolo',pending_restart});
          if(pending_restart)this.db.audit(null,'pane_restart_scheduled',this.work.paneRef(r,p.agent.pane_id));
          else if(p.pending_restart)this.db.audit(null,'pane_restart_cancelled',this.work.paneRef(r,p.agent.pane_id));
        }
        for(const id of ids){
          const t=this.task(id);
          const mode=rawWs!==undefined?workspaceMode(t.launch.kind,rawWs):t.launch.workspace_mode;
          t.launch={...t.launch,perm,workspace_mode:mode};
          t.reused=!p||p.native_perm!==perm;
          this.save(t);
        }
        this.db.audit(selected?.task??running?.task??null,'perm_updated',(pane===target?this.work.paneRef(r,pane):target)+' '+perm);
      });
      if(running?.state==='blocked'&&(perm==='auto-workspace'||perm==='yolo')){
        this.track(this.lock(running.task,async()=>{
          const t=this.task(running.task);
          if(t.attempt!==running.attempt||t.state!=='blocked'||t.block?.approved||t.launch.perm!==perm)return;
          t.lastClassified=undefined;t.autoCount=0;this.save(t);
          await this.observe(t);
        }));
      }
      if(p){
        this.paneGuardState.delete(paneKey(r,p.agent.pane_id));
        if(!running&&(inv.opts.auto_restart||perm==='auto-workspace'||perm==='yolo')){
          this.track(get(r,p.agent.pane_id).then(a=>{
            const current=this.db.pane(r,p.agent.pane_id);
            if(current?.pending_restart)this.schedulePendingRestart(current,a);
            else if(current&&a.agent_status==='blocked')this.schedulePaneGuard(current,a);
          }));
        }
      }
      return success({target,perm,workspace_mode});
    };
    const update=async()=>pane?this.work.lock(r,pane,async()=>apply()):apply();
    return current?this.lock(current.task,update):update();
  }
  private approve(inv:Invocation){
    const blocked=inv.target===undefined
      ?this.db.tasks().filter(t=>t.state==='blocked')
      :[this.task(inv.target)].filter(t=>t.state==='blocked');
    if(!blocked.length)throw new FlowError('task_not_found','No matching blocked task.');
    if(blocked.length>1)return invalid('Choose a blocked task: '+blocked.map(t=>t.task).join(', ')+'.');
    const t=blocked[0],{key,text,submit_key}=inv.opts;
    if(t.block?.kind==='quota')rejectQuota();
    if(!t.pane)throw new FlowError('no_pane','The blocked task has no Worker pane.');
    const keys=key??(text===undefined?['enter']:undefined);
    return this.uiTerminal({...inv,target:t.task,opts:{keys,text,submit_key}},t);
  }
  private async uiTerminal(inv:Invocation,blocked?:Task){
    const {opts:o}=inv,target=safeTarget(inv.target);
    const text=str(o,'text'),message=str(o,'prompt'),rawKeys=o.keys,submit=str(o,'submit_key');
    if(rawKeys===undefined&&text===undefined&&message===undefined)return invalid('Provide keys, text or prompt.');
    if(text===undefined&&submit!==undefined)return invalid('A submit key requires literal text.');
    if(text!==undefined&&/[\x00-\x1f\x7f]/.test(text))return invalid('Use single-line terminal text.');
    const keyList=(rawKeys===undefined?[]:Array.isArray(rawKeys)?rawKeys:[String(rawKeys)]).map(keyArg);
    const last=submit===undefined?[]:[keyArg(submit)];
    const line=text===undefined?undefined:clean(text);
    const promptText=message===undefined?undefined:input(message);
    const selected=this.db.task(target),r=selected?.pane?selected.route:route(inv);
    const pane=selected?.pane??(await this.work.target(r,target)).agent.pane_id;
    const task=this.activePaneTask(r,pane);
    const send=()=>this.work.lock(r,pane,async()=>{
      const current=this.activePaneTask(r,pane);
      if(current?.block?.kind==='quota'||this.db.pane(r,pane)?.quota_block)rejectQuota();
      let agent:Agent;
      if(selected?.pane){
        const fresh=this.task(selected.task);
        if(fresh.block?.kind==='quota')rejectQuota();
        if(fresh.pane!==pane||!same(fresh.route,r))throw new FlowError('identity_changed','The Worker pane moved.');
        agent=await this.verify(fresh);
        if(blocked&&(fresh.attempt!==blocked.attempt||fresh.state!=='blocked'||fresh.block?.seq!==blocked.block?.seq||
          agent.agent_status!=='blocked'||agent.state_change_seq!==blocked.block?.seq))
          throw new FlowError('block_changed','The Worker block changed before approval.');
      }else agent=(await this.work.target(r,pane)).agent;
      await this.checkQuotaControl(r,agent);
      await keys(r,pane,keyList);
      if(line!==undefined){await literal(r,pane,line);await keys(r,pane,last);}
      if(promptText!==undefined)await prompt(r,pane,promptText);
      this.db.transaction(()=>{
        if(current?.state==='blocked'){
          this.queue.unblock(current);
          current.block=undefined;current.state='submitted';this.save(current);
        }
        this.db.audit(current?.task??selected?.task??null,'terminal_control',this.work.paneRef(r,pane));
      });
      return success({ok:true,pane});
    });
    return task?this.lock(task.task,send):send();
  }
  private async checkQuotaControl(r:Route,a:Agent){
    if(a.agent!=='agy'&&a.agent!=='codex'||a.agent_status!=='blocked'&&!idle(a))return;
    if(quotaFailure(a))rejectQuota();
    const raw=await screen(r,a.pane_id,20).catch(()=>'');
    if(detectQuotaBanner(a.agent,raw))rejectQuota();
  }
  private screenLines(o:Invocation['opts']){
    const lines=seconds(o.lines,40,1,500);
    return Number.isInteger(lines)?lines:invalid('Screen line count must be an integer.');
  }
  private async uiScreen(inv:Invocation){
    const target=safeTarget(inv.target);
    if(this.db.task(target))return this.inspect({...inv,opts:{...inv.opts,screen:true}});
    const lines=this.screenLines(inv.opts),r=route(inv);
    const {agent}=await this.work.target(r,target);
    return success({pane_id:agent.pane_id,screen:redact(await screen(r,agent.pane_id,lines))});
  }
  private async uiQueue(method:string,inv:Invocation){
    const r=route(inv),o=inv.opts,pane=inv.target===undefined?undefined:safeTarget(inv.target);
    const eventId=str(o,'event_id');
    if(method==='queue_pause'){
      const caller=inv.ctx.caller;
      return success(this.queue.pause(r,safeTarget(pane??(caller&&same(caller.route,r)?caller.pane:undefined))));
    }
    if(method==='queue_resume'){
      const result=this.queue.resume(r,pane);
      this.tickQueue();
      return success(result);
    }
    if(method==='queue_deliver_now')return success(await this.queue.deliverNow(r,pane,eventId===undefined?undefined:safeTarget(eventId)));
    const id=safeTarget(eventId);
    if(method==='queue_consume'||method==='queue_drop')return success(await this.queue.editEvent(method,id));
    const dest=route({ctx:inv.ctx,opts:{session:str(o,'to_session'),machine:str(o,'to_machine')}});
    const recipient=await this.work.recipient(dest,safeTarget(str(o,'to')));
    const result=await this.queue.editEvent('queue_reroute',id,recipient);
    this.tickQueue();
    return success(result);
  }
  private cancelRetry(inv:Invocation){
    const id=taskId(inv.target);
    return this.lock(id,async()=>{
      const t=this.task(id);
      this.db.transaction(()=>{
        this.db.scheduleState(t,'cancelled');
        t.nextAt=undefined;
        if(t.state==='scheduled_retry'||t.state==='retrying'){
          t.state='failed';t.reason='operator_cancelled_retry';
          for(const e of this.db.events(false,id)){
            if(e.attempt===t.attempt&&e.type==='scheduled_retry'&&e.state!=='delivering')
              this.db.delivery({...e,state:'superseded_by_operator',nextAt:undefined});
          }
        }
        this.save(t);
        this.db.audit(id,'retry_cancelled');
      });
      return success(received(t));
    });
  }
  private async verifyReplyWorker(t:Task,ctx:Context,message:string){
    const caller=ctx.caller?await this.work.caller(ctx).catch(()=>undefined):undefined;
    if(!this.matchesWorker(t,caller))throw new FlowError('identity_changed',message);
  }
  private async reply(inv:Invocation,workerOnly=false){
    const o=inv.opts,id=taskId(inv.target);
    return this.lock(id,async()=>{
      const t=this.task(id),requested=str(o,'attempt');
      this.checkAttempt(t,requested);
      const mood=['ok','fail','question','progress'].filter(v=>o[v]);
      if(mood.length>1)return invalid('Choose one reply status.');
      const body=str(o,'body'),out=str(o,'out');
      const result=()=>{
        const children=t.state==='succeeded'?this.activeChildren(t.task):[];
        return success({...received(t),queued:this.db.events(false,id).some(e=>e.attempt===t.attempt),
          ...(children.length?{active_children:children}:{})});
      };
      const correctable=t.state==='failed'&&t.reason==='settled_no_reply'&&t.mode==='interactive'&&t.launch.kind==='agy'&&!t.finished;
      const corrected=t.state==='succeeded'&&t.late_corrected&&requested&&o.ok;
      const late=(correctable&&o.ok)||corrected;
      if(late&&inv.ctx.operator!==true){
        await this.verifyReplyWorker(t,inv.ctx,'Late reply acceptance requires the verified original worker pane.');
      }else if(workerOnly||(!late&&t.mode==='interactive'&&t.pane&&inv.ctx.caller?.pane===t.pane)){
        await this.verifyReplyWorker(t,inv.ctx,'Reply requires the verified worker identity.');
      }
      if(corrected)return result();
      if(correctable&&o.ok){
        if(!requested)throw new FlowError('attempt_required','Pass the active --attempt to correct a settled reply.');
        if(body!==undefined||out!==undefined)
          throw new FlowError('invalid_args','Late reply acceptance requires an existing verified artifact and cannot overwrite it.');
        if(inv.ctx.operator===true)await this.verify(t);
        if(!this.artifact(t))throw new FlowError('invalid_mailbox','Late reply requires a non-empty reply artifact.');
        t.late_corrected=true;
        const detail=note(str(o,'note'));
        t.note=note('同轮状态已修正'+(detail?' · '+detail:''));
        this.complete(t,true,'worker_replied',true,true);
        return result();
      }
      const recovering=retrying(t);
      if(!['submitted','blocked','delivery_unknown'].includes(t.state)&&(!recovering||o.question||o.progress))
        throw new FlowError('task_inactive','This attempt is no longer accepting this reply.');
      if(body!==undefined&&out)return invalid('Choose one reply body or artifact.');
      if(body!==undefined)writeMailboxFile(t.mail,t.out,input(body));
      if(out&&resolve(inv.ctx.cwd,out)!==t.out)writeMailboxFile(t.mail,t.out,input(fileText(resolve(inv.ctx.cwd,out))));
      const text=note(str(o,'note'));
      if(o.question||o.progress){
        this.queue.enqueue(t,o.question?'blocked':'progress',o.question?'blocked(question)':'progress',text,{out:body!==undefined||out?t.out:undefined});
        // A voluntary question is a message, distinct from a Herdr block snapshot.
      }else{
        t.note=text;this.complete(t,!o.fail,o.fail?'worker_reported_failure':'worker_replied',true,recovering);
      }
      return result();
    });
  }
  private async respond(inv:Invocation){
    const id=taskId(inv.target),o=inv.opts,expect=str(o,'expect_visible');
    const force=o.force===true&&inv.ctx.operator===true;
    if(!force&&!expect?.trim())return invalid('respond requires --expect-visible.');
    const rawKey=o.key,text=str(o,'text'),submit=str(o,'submit_key');
    if(rawKey===undefined&&text===undefined&&submit===undefined)return invalid('Provide --key, --text or --submit-key.');
    const first=(rawKey===undefined?[]:Array.isArray(rawKey)?rawKey:[String(rawKey)]).map(keyArg);
    const last=submit?keyArg(submit):undefined;
    if(text!==undefined&&/[\r\n\x00-\x1f]/.test(text))return invalid('Response text must be a single plain line.');
    return this.lock(id,async()=>{
      const t=this.task(id);await this.owner(t,inv.ctx);
      if(t.block?.kind==='quota')rejectQuota();
      const a=await this.verify(t);
      if(a.agent_status!=='blocked'){
        this.queue.unblock(t);return success({task:id,already_unblocked:true,reason:'already_unblocked_by_human'});
      }
      if(!force){
        if(!t.block||a.state_change_seq!==t.block.seq)throw new FlowError('block_changed','The current block has not been classified yet.',2);
        if(!readMailboxFile(t.mail,t.block.diag)?.content.includes(clean(expect!)))throw new FlowError('expectation_mismatch','The expected text did not match the block snapshot.',2);
      }
      const again=await this.verify(t);
      if(again.agent_status!=='blocked'){
        this.queue.unblock(t);return success({task:id,already_unblocked:true,reason:'already_unblocked_by_human'});
      }
      if(again.state_change_seq!==a.state_change_seq)throw new FlowError('block_changed','The block changed; inspect it again.',2);
      await this.checkQuotaControl(t.route,again);
      if(first.length)await keys(t.route,t.pane!,first);
      if(text!==undefined)await literal(t.route,t.pane!,clean(text));
      if(last)await keys(t.route,t.pane!,[last]);
      this.db.audit(id,'responded',String(a.state_change_seq));
      return success({task:id,responded:true});
    });
  }
  private async waitTask(t:Task,timeout:number,signal:AbortSignal,foreground=false){
    const end=Date.now()+timeout*1000;
    while(!signal.aborted){
      const cur=this.task(t.task);
      if(cur.turn!==t.turn)throw new FlowError('attempt_mismatch','The task turn changed while waiting.');
      if(terminal(cur.state))return success(received(cur),cur.state==='succeeded'?0:1);
      if(cur.state==='blocked'&&(cur.mode==='headless'||!cur.block?.approved))return success(received(cur),2);
      if(foreground&&cur.state==='scheduled_retry')return success(received(cur),2);
      if(Date.now()>=end)return success(received(cur),3);
      await sleep(Math.min(100,end-Date.now()),undefined,{signal}).catch(()=>{});
    }
    throw new FlowError('ipc_cancelled','Request cancelled.');
  }
  private async wait(inv:Invocation,signal:AbortSignal){
    const id=safeTarget(inv.target),timeout=seconds(inv.opts.timeout,180), t=this.db.task(id);
    if(t)return this.waitTask(t,timeout,signal);
    const r=route(inv),until=Date.now()+timeout*1000;
    while(!signal.aborted){
      const {agent}=await this.work.target(r,id);
      if(idle(agent)||agent.agent_status==='blocked')return success(agent,agent.agent_status==='blocked'?2:0);
      if(Date.now()>=until)return success(agent,3);
      await sleep(Math.min(150,until-Date.now()),undefined,{signal}).catch(()=>{});
    }
    throw new FlowError('ipc_cancelled','Request cancelled.');
  }
  private async inspect(inv:Invocation){
    const t=this.task(inv.target),o=inv.opts;
    const value={...received(t),pane_locator:this.taskLocator(t),queue:this.db.events(true,t.task).map(e=>this.queueEntry(e)),audit:this.auditRows(t.route,t.task),diag_text:o.diag&&t.diag?readMailboxFile(t.mail,t.diag)?.content:undefined,screen:undefined as string|undefined};
    if(o.screen){
      await this.verify(t);
      const lines=this.screenLines(o);
      const raw=await screen(t.route,t.pane!,lines);
      value.screen=redact(raw);value.diag=diagnostic(t.mail,t.seq??0,'inspect',raw);
    }
    return success(value);
  }
  private async finish(inv:Invocation){
    const o=inv.opts,id=taskId(inv.target);
    if(!!o.ok===!!o.fail)return invalid('Choose --ok or --fail.');
    return this.lock(id,async()=>{
      const t=this.task(id);await this.owner(t,inv.ctx);this.checkAttempt(t,str(o,'attempt'),false);
      if(['cancelled','closing','close_unknown'].includes(t.state))throw new FlowError('task_inactive','This task cannot be finished.');
      const proc=this.running.get(id);
      t.note=note(str(o,'note'))??t.note;t.finished=true;
      this.complete(t,!!o.ok,'controller_finished',false);
      proc?.controller.abort();
      return this.cascadeResult(t,o.cascade_cancel===true);
    });
  }
  private cancelled(t:Task){
    this.stallProbes.delete(t.task+':'+t.attempt);
    this.quotaChecked.delete(t.attempt);
    this.db.transaction(()=>{
      this.setPaneQuota(t,null);
      this.clearWait(t);
      t.block=undefined;
      t.state='cancelled';t.reason='controller_cancelled';t.nextAt=undefined;t.process=undefined;t.closeOwner=undefined;
      this.save(t);this.db.scheduleState(t,'cancelled');this.queue.discard(t,'superseded_by_terminal');this.db.audit(t.task,'cancelled');
    });
  }
  private activeChildren(id:string){
    return this.db.tasks().filter(t=>t.parent_task===id&&active(t)).map(t=>t.task);
  }
  private async cancelDescendants(parentId:string){
    const cancelled=new Set<string>();
    for(;;){
      const byParent=new Map<string,Task[]>();
      for(const task of this.db.tasks()){
        if(!task.parent_task)continue;
        const children=byParent.get(task.parent_task)??[];
        children.push(task);
        byParent.set(task.parent_task,children);
      }
      const visited=new Set([parentId]),pending=[...(byParent.get(parentId)??[])],candidates:Task[]=[];
      while(pending.length){
        const child=pending.pop()!;
        if(visited.has(child.task))continue;
        visited.add(child.task);
        for(const next of byParent.get(child.task)??[])pending.push(next);
        if(active(child))candidates.push(child);
      }
      if(!candidates.length)return [...cancelled];
      for(const observed of candidates){
        await this.lock(observed.task,async()=>{
          const child=this.db.task(observed.task);
          if(!child||!active(child)||child.turn!==observed.turn||
            !Array.from(this.ancestors(child)).some(parent=>parent.task===parentId))return;
          this.cancelled(child);
          this.running.get(child.task)?.controller.abort();
          cancelled.add(child.task);
        });
      }
    }
  }
  private async cascadeResult(t:Task,cascade:boolean){
    const cancelled=cascade?await this.cancelDescendants(t.task):undefined;
    const children=this.activeChildren(t.task);
    return success({...received(t),...(children.length?{active_children:children}:{}),...(cancelled?{cancelled_children:cancelled}:{})});
  }
  private async cancel(inv:Invocation){
    const id=taskId(inv.target),o=inv.opts;
    return this.lock(id,async()=>{
      const t=this.task(id);await this.owner(t,inv.ctx);
      const closeState=['closing','close_unknown'].includes(t.state);
      if(closeState){
        const pid=Number(t.closeOwner?.split(':')[1]);
        if(!o.reconcile||alive(pid))throw new FlowError('close_in_progress','An outstanding close requires a dead owner and --reconcile.',2);
      }else if(o.reconcile)return invalid('No uncertain close to reconcile.');
      const running=this.running.get(id);
      if(!o.close_pane&&!closeState){this.cancelled(t);running?.controller.abort();return this.cascadeResult(t,o.cascade===true);}
      if(!t.pane)throw new FlowError('no_pane','This task has no interactive pane.');
      this.work.assertFree(t,t.route,t.pane);
      await this.work.lock(t.route,t.pane,async()=>{
        const old=t.state;
        this.stallProbes.delete(t.task+':'+t.attempt);
        t.closeOwner='closing:'+process.pid+':'+randomUUID();t.state='closing';this.save(t);
        try{await this.verify(t);await closePane(t.route,t.pane!);}
        catch(e){
          const code=errcode(e);
          if(!missing.test(code)){
            if(transient.test(code)||code==='invalid_response'||code==='herdr_error')t.state='close_unknown';
            else {t.state=old;t.closeOwner=undefined;}
            this.save(t);throw e;
          }
        }
        this.cancelled(t);
      });
      return this.cascadeResult(t,o.cascade===true);
    });
  }
  async invoke(method:string,inv:Invocation,signal:AbortSignal):Promise<Reply>{
    const {opts:o}=inv;
    if((method==='approve'||method.startsWith('ui.')&&method!=='ui.file')&&inv.ctx.operator!==true)
      throw new FlowError('operator_required','This action requires an authenticated Web UI or interactive terminal operator.');
    switch(method){
      case 'audit':case 'ui.audit':return success({audit:this.auditRows(route(inv),str(o,'task'),o.limit===undefined?100:Number(o.limit))});
      case 'ui.tasks':return this.uiTasks(o);
      case 'ui.queue':return success({queue:this.db.events(o.all===true||o.all==='1').map(e=>this.queueEntry(e))});
      case 'approve':return this.approve(inv);
      case 'ui.file':return this.uiFile(inv);
      case 'ui.set_perm':return this.uiSetPerm(inv);
      case 'ui.cancel_restart':return this.cancelRestart(inv);
      case 'ui.terminal':return this.uiTerminal(inv);
      case 'ui.screen':return this.uiScreen(inv);
      case 'ui.queue_pause':case 'ui.queue_resume':case 'ui.queue_deliver_now':
      case 'ui.queue_consume':case 'ui.queue_drop':case 'ui.queue_reroute':return this.uiQueue(method.slice(3),inv);
      case 'ui.cancel_retry':return this.cancelRetry(inv);
      case 'role.list':case 'role.set':case 'role.bind':case 'role.start':case 'role.unbind':case 'role.remove':
      case 'ui.role.set':case 'ui.role.bind':case 'ui.role.start':case 'ui.role.unbind':case 'ui.role.remove':
        return success(await this.roleCommand(method.split('.').at(-1)!,inv));
      case 'prune':case 'ui.prune':return success(await this.prune(inv));
      case 'ui.assign_project': {
        if(o.reset===true){
          const reset=await this.work.assignProject(inv,undefined);
          this.onLiveChange();
          return success(reset);
        }
        const project=str(o,'project');
        if(!project)return invalid('Select a destination project.');
        const assigned=await this.work.assignProject(inv,this.resolvedProject(inv));
        this.onLiveChange();
        return success(assigned);
      }
      case 'project.init':case 'ui.project_persist': {
        const dir=str(o,'cwd')?localCwd(inv.ctx.cwd,str(o,'cwd')):inv.ctx.cwd;
        const persisted=this.work.projects.persist(dir,str(o,'project'),str(o,'name'));
        this.onLiveChange();
        return success(persisted);
      }
      case 'ui.release_pane': {
        const released=await this.work.release(inv);
        this.onLiveChange();
        return success(released);
      }
      case 'ui.focus_pane': {
        const r=route(inv), pane=safeTarget(inv.target);
        await focusAgent(r,pane);
        this.db.audit(null,'pane_focused',this.work.paneRef(r,pane));
        return success({pane_id:pane,focused:true});
      }
      case 'start':return success(await this.registerPane('start',inv));
      case 'switch':return success(await this.work.switch(inv));
      case 'compact':case 'ui.compact':return this.maintenance('compact',inv,signal);
      case 'reset':case 'ui.reset':return this.maintenance('reset',inv,signal);
      case 'adopt':return success(await this.registerPane('adopt',inv));
      case 'handoff':return success(await this.work.handoff(inv));
      case 'send':return this.send(inv,signal);
      case 'run':return this.run(inv,signal);
      case 'reply':return this.reply(inv);
      case 'reply.worker':return this.reply(inv,true);
      case 'wait':return this.wait(inv,signal);
      case 'watch':{const t=this.task(inv.target);return success({...received(t),watching:active(t)});}
      case 'respond':return this.respond(inv);
      case 'resume':case 'retry':return this.recoverCommand(method,inv);
      case 'inspect':return this.inspect(inv);
      case 'finish':return this.finish(inv);
      case 'cancel':return this.cancel(inv);
      case 'inbox':case 'flush': {
        const r=route(inv);
        const pane=safeTarget(inv.target??(inv.ctx.caller&&same(inv.ctx.caller.route,r)?inv.ctx.caller.pane:undefined));
        return success(method==='inbox'?{pane,queue:this.queue.inbox(r,pane).map(e=>this.queueEntry(e))}:await this.queue.flush(r,pane));
      }
      case 'list':case 'health': {
        const r=route(inv),includePanes=method==='health'||!!o.panes;
        const registered=this.db.panes().some(p=>same(r,p.route));
        const live=includePanes||registered?await this.refreshRoute(r):this.uiRoutes.get(routeKey(r))?.current??{herdr:'unchecked',agents:[]};
        const options=this.viewOptions(o);
        if(includePanes&&o.context===true){
          const scope=this.views.projectView(inv,r,live,{...options,brief:false,includeAudit:false});
          await this.sampleContext(r,live,scope.project_filter,str(o,'role'));
        }
        const data=this.views.projectView(inv,r,live,options);
        if(o.brief)return success(data);
        if(!includePanes){
          const {tasks,queue,scheduled_retries,projects,roles,project_filter,current_project}=data;
          return success({tasks,queue,scheduled_retries,projects,roles,project_filter,current_project,
            ...(registered?{managed_panes:data.managed_panes}:{}),...(o.include_audit&&'audit' in data?{audit:data.audit}:{})});
        }
        let target:unknown;
        if(inv.target){
          const task=this.db.task(inv.target);
          if(task){
            const project_id=this.work.projects.task(task).project_id;
            if(!data.project_filter||data.project_filter===project_id)target={...received(task),project_id};
          }else{
            const found=await this.work.target(r,safeTarget(inv.target),data.project_filter);
            const project_id=this.work.projects.pane(r,found.agent,inv.ctx.cwd,undefined,found.p).project_id;
            if(!data.project_filter||data.project_filter===project_id)target={...found.agent,project_id};
          }
        }
        return success({...data,target,daemon:{pid:process.pid,version:VERSION}});
      }
      default:throw new FlowError('unknown_method','Unknown chflow command.');
    }
  }
}

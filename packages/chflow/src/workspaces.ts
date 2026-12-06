import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { channels, compliance, defaultWorkspaceMode, effectivePermMode, kindOf, launch, native, readonlyCodexMcpArgs, resumeArgs } from './harnesses.js';
import { checkedAgent, closePane, get, hasDraft, herdr, idle, keys, listHerdrLabels, missing, prompt, renameAgent, route, same, screen, paneKeys, startIn, startPane, type HerdrLabels } from './herdr.js';
import { duplicateFolderProjects, paneCwd, projectId, Projects, roleMaxSessions, roleName, roleSessionActive, roleSessions, samePane } from './projects.js';
import { sessionsEqual } from './queue.js';
import { clean, redact } from './sensitive.js';
import type { Store } from './store.js';
import { FlowError, invalid, routeKey, seconds, str, terminal, type Agent, type Context, type Invocation, type Kind, type Launch, type ManagedPane, type Opts, type Project, type Recipient, type Role, type RoleSession, type Route, type Task } from './types.js';
export const paneKey=(r:Route,p:string)=>routeKey(r)+':'+p;
export function safeTarget(s:string|undefined){
  if(!s||s.length>64||!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*(?:#[1-9]\d*)?$/.test(s)) return invalid('Provide a valid Herdr target.');
  return clean(s);
}
const alias=(s:string)=>{
  if(!/^[a-z][a-z0-9_-]{0,31}$/.test(s)) return invalid('Agent alias must match [a-z][a-z0-9_-]{0,31}.');
  return s;
};
const AUTO_ALIAS_RX=/^(?:pi|codex|claude|agy)-[0-9a-f]{6}$/;
const isAutoAlias=(s?:string)=>!!s&&AUTO_ALIAS_RX.test(s.trim());
const isTemporaryName=(s?:string)=>isAutoAlias(s)||!!s&&/^(?:pi|codex|claude|agy)-tmp-[0-9a-f]{4}$/.test(s);
type LocatorInput={
  workspace_label?:string|null;workspace_id?:string|null;tab_label?:string|null;tab_id?:string|null;
  pane_id:string;role?:string|null;slot?:number|null;max_sessions?:number|null;
  alias?:string|null;name?:string|null;kind?:string|null;unnamedIndex?:number;
};
const locatorSegment=(s?:string|null)=>redact(s??'').replace(/:/g,'-').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g,' ').trim();
function customPaneName({pane_id,name,alias}:LocatorInput){
  return [name,alias].map(value=>value?.trim()).find(value=>value&&value!==pane_id&&!isTemporaryName(value));
}
export function formatPaneLocator(input:LocatorInput):string{
  const {pane_id,role,slot,max_sessions,kind,unnamedIndex}=input;
  const ws=locatorSegment(input.workspace_label)||locatorSegment(input.workspace_id)||(pane_id.includes(':')?pane_id.split(':')[0]:'');
  if(!ws)return pane_id;
  const tab=locatorSegment(input.tab_label)||locatorSegment(input.tab_id?.split(':').at(-1))||'-';
  const roleName=locatorSegment(role);
  const pane=roleName?roleName+((max_sessions??1)>1&&slot?'#'+slot:''):
    locatorSegment(customPaneName(input))||(locatorSegment(kind)||'pane')+'-'+(unnamedIndex??1);
  return ws+':'+tab+':'+pane;
}
export function formatPaneRef(paneId:string,locator?:string|null):string{
  return locator&&locator!==paneId?locator+' ('+paneId+')':paneId;
}
const actualName=(a:Agent)=>isTemporaryName(a.name)?undefined:a.name;
const trustPrompt=/trust this (?:folder|directory)|trust the files in this folder|trust the contents of this (?:project|directory)/i;
class RestartTrustRequired extends FlowError {
  constructor(public agent:Agent){
    super('trust_required','Confirm directory trust in pane '+agent.pane_id+' before continuing.',2,
      {pane_id:agent.pane_id,terminal_id:agent.terminal_id,kind:agent.agent,trust_prompt:true});
  }
}
const interactiveFlags=(l:Launch,extra?:string[])=>[
  ...native(l,extra),...(l.kind==='codex'&&l.perm==='readonly'?readonlyCodexMcpArgs():[]),
];
const recipient=(r:Route,a:Agent,label?:string):Recipient=>({route:r,pane:a.pane_id,label:(isTemporaryName(label)?undefined:label)??actualName(a)??a.pane_id,terminal:a.terminal_id,kind:a.agent,session:a.agent_session??undefined});
export const sameRecipient=(a:Recipient,b:Recipient)=>same(a.route,b.route)&&a.pane===b.pane&&(!a.terminal||!b.terminal||a.terminal===b.terminal)&&(!a.kind||!b.kind||a.kind===b.kind)&&sessionsEqual(a.session,b.session);
export function executionPolicy(o:Opts,role?:Role,base?:Launch):Opts{
  const attended=role?.attended??base?.attended;
  return {...o,attended:o.attended??(o.unattended?undefined:attended),
    unattended:o.unattended??((o.attended??attended)===false?true:undefined),
    max_retries:o.max_retries??role?.max_retries??base?.max_retries};
}
export function launchWithPolicy(kind:Kind,o:Opts,base?:Launch):Launch{
  const result=launch(kind,o,base);
  if(typeof o.attended==='boolean'||o.unattended===true)result.attended=o.attended===true;
  if(o.max_retries!==undefined){
    const raw=o.max_retries;
    const count=typeof raw==='number'||typeof raw==='string'&&/^\d+$/.test(raw.trim())?Number(raw):NaN;
    if(!Number.isInteger(count)||count<0||count>100)return invalid('Max retries must be an integer between 0 and 100.');
    result.max_retries=count;
  }else if(kind==='agy')result.max_retries=0;
  return result;
}
export type AttachOptions={add?:boolean;replace?:string};
function validateAttachIntent(sessions:RoleSession[],opts:AttachOptions={}){
  if(!opts.add&&opts.replace===undefined&&sessions.length>1)
    return invalid('Role has multiple bound sessions; pass --add or --replace <pane|slot>.');
}
export function matches(t:{terminal?:string; session?:Task['session'];launch:{kind:string}},a:Agent) {
  return t.terminal===a.terminal_id&&t.launch.kind===a.agent&&sessionsEqual(t.session,a.agent_session);
}
export function paneView(p:ManagedPane,restarting=false){
  return {pending_restart:p.pending_restart??null,restarting,last_restart_error:p.last_restart_error??null,pane_id:p.agent.pane_id,kind:p.agent.agent,terminal_id:p.agent.terminal_id,name:p.agent.name,alias:p.alias,
    cwd:p.agent.foreground_cwd??p.agent.cwd,agent_session:p.agent.agent_session,state_change_seq:p.agent.state_change_seq,revision:p.agent.revision,
    controller:p.controller??null,perm:p.launch.perm,native_perm:p.native_perm,
    explicit_controller:p.explicit_controller,zero_turn:p.zero_turn,model_source:p.model_source,
    context_pct:p.context_pct??null,context_sampled_at:p.context_sampled_at??null,quota_block:p.quota_block??null,
    workspace_mode:p.launch.workspace_mode??defaultWorkspaceMode(p.launch.kind),native_workspace_mode:p.native_workspace_mode,
    perm_mode:effectivePermMode(p.launch.kind,p.launch.perm,p.native_perm,p.launch.workspace_mode,p.native_workspace_mode),auto_guard:p.auto_guard??false,adopted:p.adopted,route:p.route,model:p.launch.model,effort:p.launch.effort,provider:p.launch.provider};
}
// Herdr can leave a newly launched Harness blocked on its folder trust menu.
async function startWithTrust(inv:Invocation,r:Route,name:string,launch:Launch,flags:string[]){
  const o=inv.opts,k=launch.kind;
  const authorized=launch.perm!=='auto'&&(k==='codex'||k==='claude'||k==='agy')&&(o.trust_repository||launch.perm==='auto-workspace'||launch.perm==='yolo');
  const unused=authorized&&await get(r,name).then(()=>false,(e:unknown)=>e instanceof FlowError&&missing.test(e.code));
  try{return await startPane(inv,r,name,k,flags);}
  catch(e){
    if(!(e instanceof FlowError)||e.code!=='agent_not_ready')throw e;
    const target=str(o,'pane'),place=str(o,'place')??(o.worktree?'workspace':target?'pane':'split');
    const agent=await get(r,name).catch(()=>undefined);
    if(!agent||agent.name!==name||agent.agent!==k||agent.agent_status!=='blocked'||(place==='pane'&&agent.pane_id!==target))throw e;
    const raw=await screen(r,agent.pane_id,25).catch(()=>'');
    const visible=raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
    const selection=visible.split(/\r?\n/).filter(line=>/^\s*[›❯>]/.test(line));
    if(!trustPrompt.test(visible))throw e;
    if(!unused)throw new FlowError('trust_required','Target Harness is waiting for directory trust confirmation in pane '+agent.pane_id+
      '; confirm trust there or pass --trust-repository.',2,{pane_id:agent.pane_id,terminal_id:agent.terminal_id,kind:k,trust_prompt:true});
    if(selection.length!==1||
      !/^\s*[›❯>]\s*(?:\d+[.)]\s*)?(?:yes|trust|continue|allow)\b/i.test(selection[0])||
      /\b(?:without trusting|don't trust|do not trust)\b/i.test(selection[0]))throw e;
    const sameLaunch=(a:Agent)=>a.pane_id===agent.pane_id&&a.terminal_id===agent.terminal_id&&a.name===name&&a.agent===k;
    const result=(a:Agent)=>({agent:a,place,worktree_path:o.worktree?a.foreground_cwd??a.cwd:undefined});
    let current=await get(r,agent.pane_id);
    if(!sameLaunch(current))throw e;
    if(idle(current))return result(current);
    if(current.agent_status!=='blocked'||current.state_change_seq!==agent.state_change_seq||
      current.revision!==agent.revision)throw e;
    await keys(r,agent.pane_id,['enter']);
    const until=Date.now()+seconds(o.timeout,30,4,300)*1000;
    do{
      current=await get(r,agent.pane_id);
      if(!sameLaunch(current))throw e;
      if(idle(current))return result(current);
      await sleep(150);
    }while(Date.now()<until);
    throw e;
  }
}

const liveView=(a:Agent)=>({pane_id:a.pane_id,name:a.name,kind:a.agent,terminal_id:a.terminal_id,agent_status:a.agent_status,
  cwd:a.foreground_cwd??a.cwd,launch_cwd:a.cwd,interactive_ready:a.interactive_ready,launch_pending:a.launch_pending,state_change_seq:a.state_change_seq,revision:a.revision,agent_session:a.agent_session,workspace_id:a.workspace_id,tab_id:a.tab_id});
export type SessionSnapshot=Pick<Agent,'pane_id'|'terminal_id'|'cwd'|'name'|'agent_session'|'state_change_seq'|'revision'>&{agent?:string;kind?:string;launch_cwd?:string};
export function sameSession(stored:SessionSnapshot,live:SessionSnapshot){
  if(stored.pane_id!==live.pane_id||stored.terminal_id!==live.terminal_id)return false;
  const sk=stored.agent??stored.kind,lk=live.agent??live.kind;
  if(sk&&lk&&sk!==lk)return false;
  if(stored.agent_session&&live.agent_session){
    return stored.agent_session.kind===live.agent_session.kind&&stored.agent_session.value===live.agent_session.value;
  }
  const scwd=stored.launch_cwd??stored.cwd,lcwd=live.launch_cwd??live.cwd;
  if(scwd&&lcwd&&scwd!==lcwd)return false;
  if(!stored.agent_session&&live.state_change_seq<stored.state_change_seq)return false;
  return true;
}
export function sameRecipientAgent(rec:Recipient,live:Pick<Agent,'pane_id'|'terminal_id'|'agent_session'>&{agent?:string;kind?:string}){
  if(rec.pane!==live.pane_id)return false;
  if(rec.terminal&&rec.terminal!==live.terminal_id)return false;
  const lk=live.agent??live.kind;
  if(rec.kind&&lk&&rec.kind!==lk)return false;
  if(rec.session&&live.agent_session){
    return rec.session.kind===live.agent_session.kind&&rec.session.value===live.agent_session.value;
  }
  return true;
}
const isLiveStatus=(status:string)=>!['exited','stopped','closed','offline','dead'].includes(status.toLowerCase());
const HARNESS_NAMES:Record<string,string>={agy:'Antigravity',claude:'Claude Code',codex:'Codex',pi:'Pi'};
export const harnessLabel=(kind?:string)=>kind?HARNESS_NAMES[kind]??kind:'Agent';
function readableLocation(ws?:string,tab?:string){
  const parts=[ws?.trim(),tab?.trim()].filter((v):v is string=>!!v);
  if(parts.length===2&&parts[0]===parts[1])return parts[0];
  return parts.join(' / ');
}
function folderName(cwd?:string){
  if(!cwd)return '';
  const cleaned=cwd.replace(/[\\/]+$/,'');
  return basename(cleaned)||cleaned;
}
export function readableDisplayName(opts:{pane_id:string;kind?:string;name?:string;alias?:string;role?:string;cwd?:string}){
  if(opts.role)return '@'+opts.role;
  const custom=[opts.alias,opts.name].find(v=>typeof v==='string'&&v.trim()&&v.trim()!==opts.pane_id&&
    !isTemporaryName(v));
  if(custom)return custom.trim();
  const dir=folderName(opts.cwd), h=harnessLabel(opts.kind);
  return dir?`${dir} · ${h}`:h;
}
export type LiveTopology={
  herdr:string;
  agents:ReturnType<typeof liveView>[];
  labels?:HerdrLabels;
  checkedPanes?:Set<string>;
  checkedRoles?:Set<string>;
};
type LivePane=LiveTopology['agents'][number];
type PaneLocation={
  workspace_id:string|null;tab_id:string|null;workspace_label:string|null;tab_label:string|null;pane_locator:string;
};
type PaneRole={role:string;slot:number;max_sessions:number};
type CoordinateRow={agent:LivePane;location:PaneLocation};
type PaneIdentity=Pick<Recipient,'terminal'|'kind'|'session'>;
const paneIdentity=(p:string,t:string)=>JSON.stringify([p,t]);
const bindingIdentity=(r:Role,s:RoleSession)=>JSON.stringify([r.project_id,r.role,s.slot,s.pane_id,s.terminal_id]);
const matchesSlot=(s:RoleSession,target:string)=>s.pane_id===target||String(s.slot)===target;
const roleWithSessions=(r:Role,sessions:RoleSession[]):Role=>{
  const first=sessions[0];
  return {...r,binding_mode:'pane',sessions,pane_id:first.pane_id,terminal_id:first.terminal_id,
    route:first.route,launch:first.launch,controller:first.controller,launch_cwd:undefined};
};

export class Workspaces {
  private locks=new Set<string>();
  private restarting=new Set<string>();
  private restartEpoch=0;
  isRestarting(r:Route,pane:string){return this.restarting.has(paneKey(r,pane));}
  isLocked(r:Route,pane:string){return this.locks.has(paneKey(r,pane));}
  hasRestarts(){return this.restarting.size>0;}
  private labelCache=new Map<string,{at:number;identities:string;labels:HerdrLabels}>();
  private coordinateCache=new Map<string,Map<string,CoordinateRow>>();
  readonly projects:Projects;
  constructor(private db:Store){this.projects=new Projects(db);}
  private paneRoles(r:Route){
    const roles=new Map<string,PaneRole>();
    for(const role of this.db.roles()){
      for(const session of roleSessions(role)){
        if(same(r,session.route))roles.set(paneIdentity(session.pane_id,session.terminal_id),
          {role:role.role,slot:session.slot,max_sessions:roleMaxSessions(role)});
      }
    }
    return roles;
  }
  private formatLocation(a:LivePane,labels?:HerdrLabels,role?:PaneRole,alias?:string,index?:number):PaneLocation{
    const workspace_id=a.workspace_id??null,tab_id=a.tab_id??null;
    const workspace_label=workspace_id?labels?.workspaces[workspace_id]??null:null;
    const tab_label=tab_id?labels?.tabs[tab_id]??null:null;
    return {workspace_id,tab_id,workspace_label,tab_label,
      pane_locator:formatPaneLocator({workspace_label,workspace_id,tab_label,tab_id,pane_id:a.pane_id,
        name:a.name,alias,kind:a.kind,unnamedIndex:index,...role})};
  }
  private onlineLocations(r:Route,agents:LivePane[],labels?:HerdrLabels,panes=this.db.panes(),roles=this.paneRoles(r)){
    const saved=new Map(panes.filter(p=>same(p.route,r)).map(p=>[p.agent.pane_id,p]));
    const counts=new Map<string,number>();
    const coordinates=new Map<string,CoordinateRow>();
    for(const a of [...agents].sort((a,b)=>a.pane_id<b.pane_id?-1:a.pane_id>b.pane_id?1:0)){
      const p=saved.get(a.pane_id);
      const compatible=!p||sameSession(p.agent,a);
      const alias=compatible?p?.alias:undefined;
      const role=compatible?roles.get(paneIdentity(a.pane_id,a.terminal_id)):undefined;
      let index:number|undefined;
      if(!role&&!customPaneName({...a,alias})){
        const group=JSON.stringify([a.workspace_id??'',a.tab_id??'',a.kind]);
        index=(counts.get(group)??0)+1;
        counts.set(group,index);
      }
      coordinates.set(a.pane_id,{agent:a,location:this.formatLocation(a,labels,role,alias,index)});
    }
    return coordinates;
  }
  paneLocation(r:Route,pane:string,identity:PaneIdentity={}):PaneLocation|undefined{
    const cached=this.coordinateCache.get(routeKey(r))?.get(pane);
    const matchesIdentity=(a:LivePane)=>sameRecipientAgent({...identity,route:r,pane,label:pane},a)&&
      sessionsEqual(identity.session,a.agent_session);
    if(cached&&matchesIdentity(cached.agent))return cached.location;
    const p=this.db.pane(r,pane),a=p&&liveView(p.agent);
    if(a&&matchesIdentity(a)){
      return this.formatLocation(a,this.labelCache.get(routeKey(r))?.labels,this.paneRoles(r).get(paneIdentity(pane,a.terminal_id)),p.alias);
    }
  }
  paneRef(r:Route,pane:string,identity?:PaneIdentity):string{
    return formatPaneRef(pane,this.paneLocation(r,pane,identity)?.pane_locator);
  }
  auditEntry(r:Route,row:Record<string,unknown>){
    const {event,detail}=row;
    if(typeof detail!=='string')return row;
    const ev=String(event??'');
    if(ev==='queue_pause'||ev==='queue_resume'){
      const ref=this.paneRef(r,detail);
      return ref===detail?row:{...row,pane_id:detail,pane_ref:ref};
    }
    if(ev.startsWith('pane_')||ev==='perm_updated'||ev==='terminal_control'){
      const match=/^.+ \(([^()\s]+)\)( .*)?$/.exec(detail);
      if(match)return {...row,detail:match[1]+(match[2]??''),pane_id:match[1],pane_ref:detail};
    }
    return row;
  }
  async lock<T>(r:Route,p:string,fn:()=>Promise<T>):Promise<T>{
    const k=paneKey(r,p);
    if(this.locks.has(k)) throw new FlowError('pane_busy','Another pane operation is in progress.');
    this.locks.add(k);
    try {return await fn();} finally {this.locks.delete(k);}
  }
  async caller(ctx:Context){
    if(!ctx.caller) return undefined;
    const c=ctx.caller;
    try{
      const a=await get(c.route,safeTarget(c.pane));
      if(!isLiveStatus(a.agent_status))throw new FlowError('agent_not_running','The caller agent session has exited.');
      if(c.terminal&&a.terminal_id!==c.terminal||c.session&&!sessionsEqual(c.session,a.agent_session))
        throw new FlowError('identity_changed','The caller agent session changed.');
      return recipient(c.route,a,this.bindingForAgent(c.route,a)?.role);
    }
    catch(e){if(ctx.operator!==true)throw e;}
  }
  async recipient(r:Route,pane:string){
    const a=await get(r,safeTarget(pane));
    return recipient(r,a,this.bindingForAgent(r,a)?.role);
  }
  controller(inv:Invocation,caller:Recipient|undefined){
    const requested=str(inv.opts,'controller');
    return requested===undefined?caller:this.recipient(inv.ctx.route,requested);
  }
  async target(r:Route,target:string,project?:string){
    const aliases=this.db.panes().filter(p=>same(r,p.route)&&p.alias===target);
    const saved=this.db.pane(r,target)??(project?aliases.find(p=>
      this.projects.pane(r,p.agent,paneCwd(p.agent)??'.',undefined,p).project_id===project):aliases[0]);
    const a=await get(r,saved?.agent.pane_id??target);
    if(!isLiveStatus(a.agent_status))
      throw new FlowError('agent_not_running','The target agent session has exited.');
    kindOf(a.agent);
    const p=this.db.pane(r,a.pane_id);
    if(p&&!sameSession(p.agent,a))
      throw new FlowError('identity_changed','The tracked pane identity changed; explicitly adopt the verified pane to register it again.');
    return {agent:a,p};
  }
  async resolveTarget(inv:Invocation){
    const requested=route(inv),explicit=str(inv.opts,'project'),target=inv.target??'';
    const parts=target.split('/');
    if(parts.length>2)return invalid('Use a pane, role, or project/role target.');
    const qualified=parts.length===2;
    if(qualified&&explicit!==undefined&&parts[0]!==explicit)return invalid('Project and qualified role must agree.');
    const name=qualified?roleName(parts[1]):safeTarget(target);
    const project=qualified||explicit!==undefined?this.projects.resolve(inv.ctx.cwd,projectId(qualified?parts[0]:explicit!)):undefined;
    const known=this.db.pane(requested,name);
    const direct=!!known||/^w[\w-]+:p[\w-]+$/.test(name);
    const role=qualified||!direct?
      this.db.role((project??this.projects.resolve(inv.ctx.cwd)).project_id,name):undefined;
    if(role){
      const session=roleSessions(role)[0];
      if(!session)throw new FlowError('role_unbound','The role has no interactive session.');
      if((inv.opts.machine||inv.opts.session)&&!same(requested,session.route))return invalid('The requested route does not match the role binding.');
      const found=await this.target(session.route,session.pane_id);
      if(found.agent.pane_id!==session.pane_id||found.agent.terminal_id!==session.terminal_id||
        session.launch&&found.agent.agent!==session.launch.kind)throw new FlowError('identity_changed','The role pane identity changed.');
      return {...found,r:session.route,selection:{project_id:role.project_id,role:role.role,slot:session.slot}};
    }
    if(qualified)throw new FlowError('role_not_found','Role not found in the requested project.');
    const found=await this.target(requested,name,project?.project_id);
    if(project&&this.projects.pane(requested,found.agent,inv.ctx.cwd,undefined,found.p).project_id!==project.project_id)
      throw new FlowError('pane_not_found','The pane is outside the requested project.');
    return {...found,r:requested,selection:undefined};
  }
  verifySelection(initial:Awaited<ReturnType<Workspaces['resolveTarget']>>,a:Agent){
    if(!sameSession(initial.agent,a)||!sessionsEqual(initial.agent.agent_session,a.agent_session))
      throw new FlowError('identity_changed','The selected pane identity changed.');
    if(initial.selection){
      const role=this.db.role(initial.selection.project_id,initial.selection.role);
      const slot=role&&roleSessions(role).find(s=>s.slot===initial.selection!.slot);
      if(!slot||!same(slot.route,initial.r)||slot.pane_id!==a.pane_id||slot.terminal_id!==a.terminal_id)
        throw new FlowError('identity_changed','The role binding changed.');
    }
  }
  async owns(owner:Recipient|undefined,caller:Recipient|undefined,takeover=false,operator=false){
    if(operator===true || !owner || (caller&&sameRecipient(owner,caller)) || takeover) return;
    try {
      const a=await get(owner.route,owner.pane);
      if(!sameRecipient(owner,recipient(owner.route,a)) || !isLiveStatus(a.agent_status)) return;
    } catch(e) {if(e instanceof FlowError&&missing.test(e.code)) return;}
    throw new FlowError('pane_owned_by_other','The pane is controlled by another live session.',1,{controller:owner});
  }
  private conflict(t:Task|undefined,r:Route,p:string){
    return this.db.tasks().find(x=>x.task!==t?.task&&x.pane===p&&same(x.route,r)&&!terminal(x.state));
  }
  assertFree(t:Task|undefined,r:Route,p:string){
    if(this.conflict(t,r,p)) throw new FlowError('pane_busy','The pane is already running another chflow task.');
  }
  private aliasUnique(r:Route,pane:string|undefined,name:string){
    if(this.db.panes().some(p=>same(r,p.route)&&p.alias===name&&p.agent.pane_id!==pane)) return invalid('Pane alias is already registered on this route.');
  }
  async start(inv:Invocation,role?:Role,attachOpts?:AttachOptions){
    if(role)validateAttachIntent(roleSessions(this.db.role(role.project_id,role.role)??role),attachOpts);
    const {ctx}=inv,o=executionPolicy(inv.opts,role),r=route(inv),k=kindOf(o.kind),l=launchWithPolicy(k,o),matrix=channels(str(o,'matrix'));
    compliance(l,r,o,ctx,false,matrix);
    const semanticName=inv.target===undefined?role?.role:alias(inv.target);
    const replacesRole=role&&this.boundPane(role);
    const nameTaken=role&&this.db.panes().some(p=>same(p.route,r)&&(p.agent.name===semanticName||p.alias===semanticName));
    const name=semanticName&&(!(replacesRole||nameTaken)||inv.target!==undefined)?semanticName:k+'-tmp-'+randomUUID().slice(0,4);
    const explicit=o.place==='split'?undefined:str(o,'pane');
    const flags=interactiveFlags(l,inv.extra);
    const rs=str(o,'resume');
    const resumed=rs?resumeArgs(l,rs==='last'?undefined:{kind:k==='pi'?'path':'id',value:clean(rs)},rs==='last'):[];
    const action=async()=>{
      const c=await this.caller(ctx);
      if(explicit){
        safeTarget(explicit);
        const old=this.db.pane(r,explicit);
        await this.owns(old?.controller,c,false,ctx.operator);
        this.assertFree(undefined,r,explicit);
        if(old&&this.binding(old))throw new FlowError('role_busy','Unbind the role before replacing its pane.');
      }
      const controller=await this.controller(inv,c);
      if(inv.target!==undefined&&semanticName)this.aliasUnique(r,explicit,semanticName);
      const cwd=str(o,'cwd');
      const requestedProject=str(o,'project');
      if(!('machine' in r))this.projects.resolve(cwd??ctx.cwd,requestedProject);
      const {agent:started,place,worktree_path}=await startWithTrust(inv,r,name,l,[...resumed,...flags]);
      if(started.agent!==k) throw new FlowError('identity_changed','Herdr launched an unexpected Harness.');
      const agent=!semanticName&&await renameAgent(r,started.pane_id,null)?{...started,name:undefined}:started;
      const project=this.projects.pane(r,agent,ctx.cwd,str(o,'project'),undefined,true);
      const p:ManagedPane={agent,route:r,launch:l,alias:inv.target??agent.pane_id,controller,adopted:false,native_perm:l.perm,
        ...(!rs?{zero_turn:true,start_seq:agent.state_change_seq}:{}),model_source:l.model?'launch':'unknown',
        native_workspace_mode:l.perm==='auto-workspace'?l.workspace_mode??defaultWorkspaceMode(k):undefined,
        auto_guard:l.perm==='auto-workspace'||l.perm==='yolo',project_id:str(o,'project')===undefined?undefined:project.project_id};
      if(role)await this.attachNamed(p,role,attachOpts);
      else this.db.savePane(p);
      return {...paneView(this.db.pane(r,agent.pane_id)??p),project_id:project.project_id,role:role?.role,place,worktree_path,resume:rs?'requested':undefined};
    };
    return this.lock(r,explicit??'start:'+name,action);
  }
  async adopt(inv:Invocation,role?:Role){
    const r=route(inv),id=safeTarget(inv.target),o=inv.opts;
    const found=this.db.panes().find(p=>same(p.route,r)&&p.alias===id);
    const a=await get(r,found?.agent.pane_id??id), k=kindOf(a.agent);
    return this.lock(r,a.pane_id,async()=>{
      const p=this.db.pane(r,a.pane_id);
      const c=await this.caller(inv.ctx);
      const newOwner=await this.controller(inv,c);
      if(inv.ctx.operator!==true&&c?.pane===a.pane_id&&same(c.route,r))
        return invalid('Use the operator UI to explicitly adopt your own controller pane.');
      const clearOwner=!!o.takeover&&inv.ctx.operator===true&&!newOwner;
      if(o.takeover&&!newOwner&&!clearOwner) return invalid('Takeover requires a live controller pane.');
      await this.owns(p?.controller,c,!!o.takeover,inv.ctx.operator);
      if(!['working','idle','done'].includes(a.agent_status)) throw new FlowError('pane_not_ready','Adopt a working, idle or done agent.');
      const opts=executionPolicy(o,role,p?.agent.agent===k?p.launch:undefined);
      const l=launchWithPolicy(k,opts,p?.agent.agent===k?p.launch:undefined);
      compliance(l,r,opts,inv.ctx,false,channels(str(o,'matrix')));
      const requestedName=str(o,'name');
      const existingName=[p?.alias,actualName(a)].find(s=>!!s&&s!==a.pane_id&&!isTemporaryName(s));
      const name=requestedName!==undefined?alias(requestedName):existingName??a.pane_id;
      this.aliasUnique(r,a.pane_id,name);
      const sameIdentity=p&&sameSession(p.agent,a);
      if(p&&!sameIdentity)this.assertFree(undefined,r,a.pane_id);
      const existing=p&&this.binding(p);
      if(existing&&(role&&(existing.role!==role.role||existing.project_id!==role.project_id)||p?.agent.terminal_id!==a.terminal_id))
        throw new FlowError('role_busy','Unbind the role before replacing its pane.');
      if(role)this.assertFree(undefined,r,a.pane_id);
      const explicitProject=str(o,'project');
      const inferred=this.projects.inferredPane(r,a,inv.ctx.cwd);
      const project=this.projects.pane(r,a,inv.ctx.cwd,explicitProject,sameIdentity?p:undefined,true);
      if(existing&&existing.project_id!==project.project_id)
        throw new FlowError('role_busy','Unbind the role before reassigning its project.');
      const pinProject=explicitProject!==undefined&&project.project_id!==inferred.project_id;
      const entry:ManagedPane={route:r,agent:{...a,agent_session:a.agent_session??(sameIdentity?p.agent.agent_session:undefined)??null},launch:l,alias:name,controller:sameIdentity?p?.controller:undefined,adopted:true,
        native_perm:p&&sameIdentity?p.native_perm:'unknown',native_workspace_mode:sameIdentity?p?.native_workspace_mode:undefined,
        auto_guard:!['auto-workspace','yolo'].includes(l.perm)?false:o.perm!==undefined?true:sameIdentity?p?.auto_guard:undefined,
        restart_failed:undefined,
        adopted_sent:sameIdentity?p?.adopted_sent:undefined,
        explicit_controller:o.as_controller===true?true:o.as_controller===false?false:sameIdentity?p?.explicit_controller:undefined,
        zero_turn:sameIdentity?p?.zero_turn:undefined,start_seq:sameIdentity?p?.start_seq:undefined,
        model_source:o.model?'launch':sameIdentity?p?.model_source:undefined,
        context_pct:sameIdentity?p?.context_pct:undefined,context_sampled_at:sameIdentity?p?.context_sampled_at:undefined,
        quota_block:sameIdentity?p?.quota_block:undefined,
        project_id:pinProject?project.project_id:(explicitProject!==undefined||!sameIdentity?undefined:p?.project_id),
        pre_role_alias:sameIdentity?p?.pre_role_alias:undefined};
      const owner=o.as_controller===true?recipient(r,entry.agent):o.as_controller===false?undefined:clearOwner?undefined:newOwner??entry.controller;
      this.transfer(entry,owner,undefined,false,clearOwner||o.as_controller===false);
      if(pinProject)this.projects.assign(r,entry.agent,project);
      else if(explicitProject!==undefined||!sameIdentity)this.projects.clearOverride(r,a.pane_id);
      const bound=role??existing;
      if(bound)await this.attachNamed({...entry,controller:owner},bound,{add:!!existing});
      return {...paneView(this.db.pane(r,a.pane_id)??{...entry,controller:owner}),project_id:project.project_id,role:bound?.role,hint:'Use chflow switch '+name+' --perm '+l.perm+' --restart to install native permission settings.'};
    });
  }
  async release(inv:Invocation){
    const r=route(inv),id=safeTarget(inv.target);
    const found=this.db.panes().find(p=>same(p.route,r)&&(p.agent.pane_id===id||p.alias===id));
    const pane=found?.agent.pane_id??id;
    return this.lock(r,pane,async()=>{
      const p=this.db.pane(r,pane);
      if(!p)throw new FlowError('not_managed','Select a managed pane to release.');
      if(this.binding(p))throw new FlowError('role_busy','Unbind the role before releasing its pane.');
      this.assertFree(undefined,r,pane);
      const ref=this.paneRef(r,pane,{terminal:p.agent.terminal_id,session:p.agent.agent_session??undefined});
      this.db.transaction(()=>{
        this.db.removePane(p);
        this.projects.clearOverride(p.route,pane);
        this.db.audit(null,'pane_released',ref);
      });
      return {pane_id:pane,released:true};
    });
  }
  claim(old:ManagedPane|undefined,a:Agent,r:Route,c:Recipient|undefined,launching:ManagedPane['launch']):ManagedPane{
    if(old){const p={...old,agent:a,controller:c??old.controller};this.db.savePane(p);return p;}
    const p:ManagedPane={agent:a,route:r,launch:launching,alias:actualName(a)??a.pane_id,controller:c,adopted:false,native_perm:'unknown'};
    this.db.savePane(p);return p;
  }
  private transferDescendants(tasks:Task[],previous:Recipient|undefined,newOwner:Recipient){
    const byParent=new Map<string,string[]>();
    for(const child of this.db.tasks()){
      if(!child.parent_task)continue;
      const siblings=byParent.get(child.parent_task)??[];
      siblings.push(child.task);
      byParent.set(child.parent_task,siblings);
    }
    for(const root of tasks){
      const owner=root.controller??previous;
      if(owner&&sameRecipient(owner,newOwner))continue;
      const visited=new Set([root.task]),pending=[...(byParent.get(root.task)??[])];
      while(pending.length){
        const id=pending.pop()!;
        if(visited.has(id))continue;
        visited.add(id);
        pending.push(...(byParent.get(id)??[]));
        const child=this.db.task(id);
        if(!child)continue;
        const ancestors=(child.ancestor_controllers??[]).filter(a=>!owner||!sameRecipient(owner,a));
        if(!ancestors.some(a=>sameRecipient(newOwner,a)))ancestors.push(newOwner);
        this.db.save({...child,ancestor_controllers:ancestors});
      }
    }
  }
  private transfer(p:ManagedPane|undefined,newOwner:Recipient|undefined,task?:Task,notify=false,clear=false){
    const previous=p?.controller??task?.controller;
    const tasks=p?this.db.tasks().filter(t=>t.pane===p.agent.pane_id&&same(t.route,p.route)):task?[task]:[];
    const pending=tasks.flatMap(t=>this.db.events(false,t.task)).filter(e=>e.type!=='handed_off');
    const changed=newOwner?tasks.some(t=>!t.controller||!sameRecipient(t.controller,newOwner)):clear&&!!previous;
    if(newOwner&&changed&&pending.some(e=>e.state==='delivering')) throw new FlowError('delivery_in_flight','A delivery is in flight; retry handoff after it settles.');
    this.db.transaction(()=>{
      if(p){
        this.db.savePane({...p,controller:newOwner});
        const bound=this.binding(p);
        if(bound){
          const sessions=roleSessions(bound).map(s=>same(s.route,p.route)&&s.pane_id===p.agent.pane_id&&s.terminal_id===p.agent.terminal_id?{...s,controller:newOwner}:s);
          this.db.saveRole(roleWithSessions(bound,sessions));
        }
      }
      if(!newOwner&&!clear) return;
      const transferred=tasks.filter(t=>!terminal(t.state)||pending.some(e=>e.task===t.task&&e.attempt===t.attempt)||
        task?.task===t.task&&!!newOwner);
      for(const t of transferred)this.db.save({...t,controller:newOwner,caller:newOwner,return_route:newOwner});
      if(newOwner)this.transferDescendants(transferred,previous,newOwner);
      if(newOwner)for(const e of pending){
        if(e.state==='delivering'||sameRecipient(e.recipient,newOwner)) continue;
        this.db.delivery({...e,recipient:newOwner,state:'queued',nextAt:undefined,failures:0});
      }
      if(changed||notify) this.db.audit(task?.task??null,'controller_transferred');
      if(notify&&previous&&newOwner&&!sameRecipient(previous,newOwner)) {
        const t=task??tasks[0];
        // A handoff can also concern an empty managed pane.
        const project_id=p?this.projects.pane(p.route,p.agent,paneCwd(p.agent)??'.',undefined,p).project_id:t?this.projects.task(t).project_id:undefined;
        this.db.delivery({event_id:randomUUID(),task:t?.task??'handoff',project_id,attempt:t?.attempt??'',turn:t?.turn??0,
          recipient:previous,worker:p?.alias??t?.name??'chflow',perm:p?.launch.perm??t?.launch.perm??'ask',type:'handed_off',
          status:'status=handed_off | to='+newOwner.label.replace(/[\r\n\x00-\x1f]/g,' ')+'('+newOwner.pane+')',created:Date.now(),state:'queued',failures:0});
      }
    });
  }
  private isAncestorOwner(task:Task,caller:Recipient){
    const seen=new Set([task.task]);
    for(let parentId=task.parent_task;parentId&&!seen.has(parentId);){
      seen.add(parentId);
      const parent=this.db.task(parentId);
      if(!parent)break;
      if(parent.controller&&sameRecipient(parent.controller,caller))return true;
      parentId=parent.parent_task;
    }
    return false;
  }
  async handoff(inv:Invocation){
    const o=inv.opts, id=safeTarget(inv.target),task=this.db.task(id),r=task?.route??route(inv);
    const to=safeTarget(str(o,'to')),toMachine=str(o,'to_machine'),toSession=str(o,'to_session');
    const dest=route({ctx:inv.ctx,opts:{machine:toMachine,session:toSession}});
    const c=await this.caller(inv.ctx);
    const target=task?.pane??(!task?(await this.target(r,id)).agent.pane_id:undefined);
    return this.lock(r,target??'task:'+id,async()=>{
      const p=target?this.db.pane(r,target):undefined;
      if(!p&&!task) throw new FlowError('not_managed','Adopt the target before transferring control.');
      const ancestor=task&&c&&this.isAncestorOwner(task,c);
      const managed=task&&p&&(!matches(task,p.agent)||ancestor&&terminal(task.state))?undefined:p;
      if(!ancestor)try{await this.owns(managed?.controller??task?.controller,c,false,inv.ctx.operator);}
      catch(e){
        if(task&&!task.pane&&e instanceof FlowError&&e.code==='pane_owned_by_other')
          throw new FlowError('task_owned_by_other','The task is controlled by another live session.',1,{controller:task.controller});
        throw e;
      }
      const newOwner=await this.recipient(dest,to);
      if(target&&same(dest,r)&&target===newOwner.pane) return invalid('The Worker cannot control its own pane.');
      const fresh=task?this.db.task(task.task):undefined;
      this.transfer(managed,newOwner,fresh,!!o.notify_old);
      return {pane_id:target,task:task?.task,controller:newOwner,transferred:true};
    });
  }
  private async exitToShell(r:Route,pane:string,a:Agent,force:boolean,timeout:number){
    const grace=seconds(process.env.CHFLOW_EXIT_GRACE_MS,5000,1,300000);
    const step=seconds(process.env.CHFLOW_EXIT_STEP_MS,2500,1,300000);
    const settle=seconds(process.env.CHFLOW_SHELL_SETTLE_MS,350,0,30000),end=Date.now()+timeout*1000;
    const exited=async()=>{
      const raw=(await herdr(r,['pane','get',pane])).pane;
      if(!raw||raw.terminal_id!==a.terminal_id)throw new FlowError('identity_changed','Pane identity changed while restarting.');
      return !raw.launch_pending&&(!raw.agent||typeof raw.agent_status==='string'&&!isLiveStatus(raw.agent_status));
    };
    const poll=async(ms:number)=>{
      const until=Math.min(end,Date.now()+ms);
      do{if(await exited())return true;if(Date.now()>=until)return false;await sleep(Math.min(100,Math.max(1,until-Date.now())));}while(true);
    };
    const pause=()=>sleep(Math.min(150,step/3));
    const stable=async()=>{await sleep(settle);if(!await exited())throw new FlowError('identity_changed','An agent appeared while waiting for the shell.');};
    const send=async(k:string[])=>{
      try{await paneKeys(r,pane,k);}catch(e){if(!(e instanceof FlowError)||!/(?:busy|not_ready|agent_not_found|not_running)/.test(e.code))throw e;}
    };
    if(await poll(0)){await stable();return;}
    if(force&&!idle(a)){
      await send(['esc']);await pause();await send(['ctrl+c']);await pause();await send(['ctrl+c']);
      if(await poll(step)){await stable();return;}
    }
    await send(['esc','ctrl+u']);
    try{await prompt(r,pane,a.agent==='pi'?'/quit':'/exit');}
    catch(e){if(!(e instanceof FlowError)||!/(?:busy|working|blocked|not_idle|not_ready|agent_not_found|not_running|timeout)/.test(e.code))throw e;}
    if(await poll(grace)){await stable();return;}
    await send(['esc','ctrl+u','ctrl+c']);await pause();await send(['ctrl+c']);
    if(await poll(step)){await stable();return;}
    await send(['ctrl+d']);
    if(await poll(step)){await stable();return;}
    if(Date.now()<end)await send(['ctrl+c','ctrl+c','ctrl+d']);
    if(await poll(Math.max(0,end-Date.now()))){await stable();return;}
    throw new FlowError('restart_timeout','Agent did not return to its shell prompt.',1,{stage:'exit',still_running:true,rolled_back:false});
  }
  private async startInSafe(r:Route,pane:string,a:Agent,name:string,l:Launch,flags:string[],timeout:number,trustAuthorized:boolean){
    let current:Agent;
    try{current=await startIn(r,pane,name,l.kind,flags,timeout);}
    catch(e){
      if(!(e instanceof FlowError)||e.code!=='agent_not_ready')throw e;
      current=await get(r,pane);
    }
    const identity=(v:Agent)=>v.pane_id===pane&&v.terminal_id===a.terminal_id&&v.agent===l.kind&&v.name===name;
    if(!identity(current))throw new FlowError('identity_changed','Restart launched an unexpected agent identity.');
    if(idle(current))return current;
    if(current.agent_status!=='blocked')throw new FlowError('agent_not_ready','The restarted Harness is not ready.');
    const raw=await screen(r,pane,25),visible=raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
    const selection=visible.split(/\r?\n/).filter(line=>/^\s*[›❯>]/.test(line));
    if(!trustPrompt.test(visible))throw new FlowError('agent_not_ready','The restarted Harness is waiting for operator input.');
    if(!trustAuthorized)throw new RestartTrustRequired(current);
    if(selection.length!==1||!/^\s*[›❯>]\s*(?:\d+[.)]\s*)?(?:yes|trust|continue|allow)\b/i.test(selection[0])||
      /\b(?:without trusting|don't trust|do not trust)\b/i.test(selection[0]))
      throw new FlowError('agent_not_ready','The restarted Harness is waiting for operator input.');
    const fresh=await get(r,pane);
    if(!identity(fresh)||fresh.agent_status!=='blocked'||fresh.state_change_seq!==current.state_change_seq||
      fresh.revision!==current.revision||paneCwd(fresh)!==paneCwd(a))
      throw new FlowError('identity_changed','The folder trust prompt changed while restarting.');
    await keys(r,pane,['enter']);
    const end=Date.now()+timeout*1000;
    do{
      current=await get(r,pane);
      if(!identity(current))throw new FlowError('identity_changed','Agent identity changed during folder trust.');
      if(idle(current))return current;
      await sleep(100);
    }while(Date.now()<end);
    throw new FlowError('agent_not_ready','The folder trust prompt did not settle.');
  }
  async switch(inv:Invocation,expectedRestart?:number,resetTarget?:Awaited<ReturnType<Workspaces['resolveTarget']>>){
    const o=inv.opts,fresh=o.fresh===true;
    if(fresh&&(o.allow_last||o.auto_restart))return invalid('--fresh conflicts with --allow-last and --auto-restart.');
    const initial=resetTarget??await this.resolveTarget(inv),r=initial.r,pane=initial.agent.pane_id;
    return this.lock(r,pane,async()=>{
      const {agent:a,p}=await this.target(r,pane),k=kindOf(a.agent),c=await this.caller(inv.ctx);
      if(expectedRestart!==undefined&&p?.pending_restart?.requested_at!==expectedRestart)
        throw new FlowError('restart_superseded','The scheduled restart was replaced or cancelled.');
      this.verifySelection(initial,a);
      await this.owns(p?.controller,c,false,inv.ctx.operator);
      const ref=this.paneRef(r,pane,{terminal:a.terminal_id,kind:a.agent,session:a.agent_session??undefined});
      const binding=p&&this.binding(p);
      const slot=binding&&roleSessions(binding).find(s=>same(s.route,r)&&s.pane_id===pane&&s.terminal_id===a.terminal_id);
      const opts=executionPolicy(o,binding,p?.launch);
      if(inv.ctx.operator===true&&expectedRestart===undefined&&k==='agy'&&opts.attended===undefined&&!opts.unattended)opts.attended=true;
      const l=launchWithPolicy(k,opts,p?.launch),matrix=channels(str(o,'matrix'));
      compliance(l,r,opts,inv.ctx,false,matrix);
      const flags=interactiveFlags(l,inv.extra),observedSession=a.agent_session??p?.agent.agent_session;
      const session=observedSession?.kind===(k==='pi'?'path':'id')&&observedSession.value&&!observedSession.value.startsWith('-')?
        observedSession:undefined;
      const changePerm=(o.perm!==undefined||o.readonly)&&l.perm!==p?.native_perm||
        o.workspace_mode!==undefined&&l.workspace_mode!==p?.native_workspace_mode;
      if(!o.auto_restart){
        this.assertFree(undefined,r,pane);
        if(!idle(a)&&!o.force)throw new FlowError('pane_not_ready','Wait for the agent to settle or use --force.',1);
      }
      if(!fresh&&!o.restart&&!o.auto_restart&&!o.force&&(k!=='claude'||changePerm||o.provider))
        return {pane_id:pane,suggested_restart:true,perm:l.perm,workspace_mode:l.workspace_mode};
      const restart=!!(fresh||o.restart||o.auto_restart||o.force);
      const prevLaunch:Launch={...(p?.launch??l),perm:p?.native_perm&&p.native_perm!=='unknown'?p.native_perm:'ask',
        workspace_mode:p?.native_workspace_mode};
      const zeroTurn=p?.zero_turn===true&&!p.adopted&&p.start_seq!==undefined&&a.state_change_seq===p.start_seq&&!a.agent_session&&idle(a);
      if(restart&&!fresh&&!session&&!o.allow_last&&!zeroTurn)
        throw new FlowError('missing_session_id','No exact session available; inspect the pane, use --fresh to start clean, or --allow-last to continue the latest native session.');
      const rs=restart&&!fresh&&(session||o.allow_last)?resumeArgs(l,session,!!o.allow_last):[];
      const rollbackHasExactSession=restart&&!!session;
      const rollbackFlags=restart?interactiveFlags(prevLaunch):[];
      const rollbackRs=restart&&(session||!fresh&&o.allow_last)?resumeArgs(prevLaunch,session,!fresh&&!!o.allow_last):[];
      if(restart)compliance(prevLaunch,r,opts,inv.ctx,false,matrix);
      if(o.auto_restart&&inv.extra?.length)return invalid('Use an immediate restart for extra native arguments.');
      const controller=inv.ctx.operator===true?p?.controller??c:c??p?.controller;
      const base:ManagedPane=p??{route:r,agent:a,launch:l,alias:actualName(a)??pane,controller,adopted:true,native_perm:'unknown'};
      if(o.auto_restart&&(!idle(a)||this.conflict(undefined,r,pane))){
        const pending_restart={perm:l.perm,workspace_mode:l.workspace_mode,model:l.model,effort:l.effort,provider:l.provider,
          allow_last:!!o.allow_last,attended:l.attended,requested_at:Date.now()};
        const saved={...base,launch:{...base.launch,perm:l.perm,workspace_mode:l.workspace_mode},pending_restart,last_restart_error:undefined};
        this.db.savePane(saved);this.db.audit(null,'pane_restart_scheduled',ref);
        return {...paneView(saved),scheduled_restart:true};
      }
      this.assertFree(undefined,r,pane);
      if(!idle(a)&&!o.force)throw new FlowError('pane_not_ready','Wait for the agent to settle or use --force.',1);
      if(resetTarget){
        if(await hasDraft(r,pane))throw new FlowError('input_draft_present','Clear the pane input draft before running reset.',2);
        const latest=(await this.target(r,pane)).agent;
        this.verifySelection(initial,latest);
        if(!idle(latest)||latest.state_change_seq!==a.state_change_seq||latest.revision!==a.revision)
          throw new FlowError('pane_not_ready','The pane changed while checking its input.');
      }
      let updated=a;
      if(restart){
        const key=paneKey(r,pane),timeout=seconds(o.timeout,30,4,300);
        const semanticName=actualName(a)??slot?.alias??binding?.role;
        const name=semanticName??k+'-tmp-'+randomUUID().slice(0,4);
        const start=async (targetLaunch:Launch,args:string[])=>{
          const trustAuthorized=!['ask','readonly','auto'].includes(targetLaunch.perm)&&
            (o.trust_repository===true||targetLaunch.perm==='auto-workspace'||targetLaunch.perm==='yolo');
          const agent=await this.startInSafe(r,pane,a,name,targetLaunch,args,timeout,trustAuthorized);
          return !semanticName&&await renameAgent(r,pane,null)?{...agent,name:undefined}:agent;
        };
        const errorCode=(e:unknown)=>e instanceof FlowError?e.code:'restart_error';
        const save=async(agent:Agent,targetLaunch:Launch,rollback=false,error?:string)=>{
          const didResume=(rollback?rollbackRs:rs).length>0;
          const savedAgent={...agent,agent_session:agent.agent_session??(didResume&&idle(agent)&&(!rollback||k==='pi')?session:null)??null};
          const nextController=controller&&same(controller.route,r)&&controller.pane===pane?
            recipient(r,savedAgent,binding?.role):controller;
          const entry:ManagedPane={...base,agent:savedAgent,launch:targetLaunch,controller:nextController,
            alias:isTemporaryName(base.alias)?pane:base.alias,
            model_source:targetLaunch.model&&(o.model||base.model_source!=='role_default')?'launch':base.model_source??'unknown',
            native_perm:rollback?base.native_perm:targetLaunch.perm,
            native_workspace_mode:rollback?base.native_workspace_mode:targetLaunch.perm==='auto-workspace'?targetLaunch.workspace_mode??defaultWorkspaceMode(k):undefined,
            auto_guard:rollback?(['auto-workspace','yolo'].includes(targetLaunch.perm)?base.auto_guard:false):targetLaunch.perm==='auto-workspace'||targetLaunch.perm==='yolo',
            zero_turn:!didResume,start_seq:didResume?undefined:agent.state_change_seq,
            context_pct:undefined,context_sampled_at:undefined,quota_block:null,
            pending_restart:undefined,last_restart_error:error,restart_failed:undefined};
          if(binding&&slot)await this.attachNamed(entry,binding,{replace:String(slot.slot)});else this.db.savePane(entry);
          const ov=this.db.projectOverrideRecord(r,pane,savedAgent.terminal_id);
          if(ov)this.projects.assign(r,savedAgent,{project_id:ov.project});
          return entry;
        };
        const cleanup=async()=>{
          const current=await get(r,pane).catch(e=>{if(e instanceof FlowError&&missing.test(e.code))return a;throw e;});
          if(current.terminal_id!==a.terminal_id)throw new FlowError('identity_changed','Pane identity changed during restart cleanup.');
          await this.exitToShell(r,pane,current,true,timeout);
        };
        this.restarting.add(key);this.restartEpoch++;
        try{
          try{await this.exitToShell(r,pane,a,!!o.force,timeout);}
          catch(e){
            this.db.savePane({...base,pending_restart:undefined,last_restart_error:errorCode(e)});
              this.db.audit(null,'pane_restart_aborted',ref+' '+errorCode(e));throw e;
          }
          let cause:unknown;
          for(let attempt=0;attempt<2;attempt++){
            try{
              updated=await start(l,[...rs,...flags]);
              const entry=await save(updated,l);
              this.db.audit(null,'pane_restarted',ref);
              return {...paneView(this.db.pane(r,pane)??entry),role:binding?.role,restarted:true};
            }catch(e){
              if(e instanceof RestartTrustRequired){await save(e.agent,l,false,e.code);throw e;}
              cause=e;
              if(e instanceof FlowError&&(e.code==='identity_changed'||e.code==='pane_not_found'))throw e;
              try{await cleanup();}catch(cleanupError){cause=cleanupError;break;}
              if(attempt===0)await sleep(Math.min(150,seconds(process.env.CHFLOW_SHELL_SETTLE_MS,350,0,30000)));
            }
          }
          if(cause instanceof FlowError&&(cause.code==='identity_changed'||cause.code==='pane_not_found'))throw cause;
          let restoredSession=false;
          try{
            await cleanup();
            const recovered=await start(prevLaunch,[...rollbackRs,...rollbackFlags]);
            restoredSession=rollbackHasExactSession&&!!recovered.agent_session&&sessionsEqual(session,recovered.agent_session);
            await save(recovered,prevLaunch,true,errorCode(cause));
          }catch(rollbackError){
            if(rollbackError instanceof RestartTrustRequired){
              await save(rollbackError.agent,prevLaunch,true,errorCode(cause));throw rollbackError;
            }
            this.db.savePane({...base,pending_restart:undefined,last_restart_error:errorCode(cause)+'; rollback='+errorCode(rollbackError),restart_failed:true});
            this.db.audit(null,'pane_restart_rollback_failed',ref+' '+errorCode(rollbackError));
            throw new FlowError('restart_failed','Restart and rollback failed.',1,{pane_id:pane,rolled_back:false,cause:errorCode(cause),rollback_error:errorCode(rollbackError)});
          }
          this.db.audit(null,'pane_restart_rolled_back',ref);
          throw new FlowError('restart_rolled_back',restoredSession?
            'Restart failed; automatically rolled back to previous session.':
            'Restart failed; restored previous launch configuration without session recovery.',1,
            {pane_id:pane,rolled_back:true,restored_session:restoredSession,restored_perm:prevLaunch.perm,
              restored_workspace_mode:prevLaunch.workspace_mode,cause:errorCode(cause)});
        }catch(e){
          const current=this.db.pane(r,pane);
          if(current)this.db.savePane({...current,pending_restart:undefined,last_restart_error:current.last_restart_error??errorCode(e)});
          throw e;
        }finally{
          this.restarting.delete(key);this.restartEpoch++;
        }
      }
      if(o.model)await prompt(r,pane,'/model '+l.model);
      if(o.effort)await prompt(r,pane,'/effort '+(l.effort==='xhigh'?'max':['off','minimal'].includes(l.effort??'')?'low':l.effort));
      const entry:ManagedPane={...base,agent:updated,launch:l,controller,pending_restart:undefined,model_source:o.model?'launch':base.model_source,
        auto_guard:l.perm==='auto'?false:base.auto_guard};
      if(binding&&slot)await this.attachNamed(entry,binding,{add:true});else this.db.savePane(entry);
      return {...paneView(entry),role:binding?.role,restarted:false};
    });
  }
  private bindingForAgent(r:Route,a:Pick<Agent,'pane_id'|'terminal_id'>){
    return this.db.roles().find(role=>samePane(role,r,a.pane_id,a.terminal_id));
  }

  binding(p:ManagedPane){
    return this.bindingForAgent(p.route,p.agent);
  }

  async attachNamed(p:ManagedPane,role:Role,opts?:AttachOptions){
    role=this.db.role(role.project_id,role.role)??role;
    const previous=this.boundPanes(role);
    const bound=this.attach(p,role,opts);
    await this.restoreNames(previous.filter(old=>!samePane(bound,old.route,old.agent.pane_id,old.agent.terminal_id)));
    for(const member of this.boundPanes(bound)){
      const pane=member.agent.pane_id;
      const sameTarget=same(member.route,p.route)&&pane===p.agent.pane_id;
      const changed=previous.some(old=>same(old.route,member.route)&&old.agent.pane_id===pane&&old.alias!==member.alias);
      if((!sameTarget&&!changed)||member.agent.name===member.alias)continue;
      const live=await get(member.route,pane).catch(()=>undefined);
      if(!live||!sameSession(member.agent,live)||!await renameAgent(member.route,pane,member.alias))continue;
      const current=this.db.pane(member.route,pane);
      if(current?.agent.terminal_id===member.agent.terminal_id&&current.alias===member.alias)
        this.db.savePane({...current,agent:{...current.agent,name:member.alias}});
    }
    return bound;
  }

  attach(p:ManagedPane,role:Role,opts:AttachOptions={}){
    role=this.db.role(role.project_id,role.role)??role;
    const other=this.binding(p);
    if(other&&(other.project_id!==role.project_id||other.role!==role.role))
      throw new FlowError('role_busy','The pane is already bound to another role.');
    if(opts.add&&opts.replace!==undefined)return invalid('Choose --add or --replace.');
    const sessions=roleSessions(role);
    validateAttachIntent(sessions,opts);
    const max=roleMaxSessions(role);
    const existing=sessions.find(s=>same(s.route,p.route)&&s.pane_id===p.agent.pane_id&&s.terminal_id===p.agent.terminal_id);
    let slot=1, previous:RoleSession[]=[];
    if(opts.add){
      if(!existing&&sessions.length>=max)throw new FlowError('role_pool_full','Role has reached max_sessions ('+max+').');
      while(sessions.some(s=>s.slot===slot))slot++;
      slot=existing?.slot??slot;
    }else if(opts.replace!==undefined){
      const replaced=sessions.find(s=>matchesSlot(s,opts.replace!));
      if(!replaced)return invalid('Replacement slot is not bound to this role.');
      if(existing&&existing.slot!==replaced.slot)return invalid('The pane is already bound to another slot in this role.');
      slot=replaced.slot;
      previous=[replaced];
    }else previous=sessions;
    const replacing=previous.filter(s=>s!==existing);
    const tasks=this.db.tasks();
    if(replacing.some(s=>roleSessionActive(s,tasks)||
      this.isLocked(s.route,s.pane_id)&&(!same(s.route,p.route)||s.pane_id!==p.agent.pane_id)))
      throw new FlowError('role_busy','Wait for the active task on the replaced slot.');
    const slotAlias=max>1||sessions.length>1?role.role+'#'+slot:role.role;
    const remaining=opts.add||opts.replace!==undefined?sessions.filter(s=>s.slot!==slot):[];
    const inferred=this.projects.inferredPane(p.route,p.agent,paneCwd(p.agent)??'.');
    const pinProject=role.project_id!==inferred.project_id;
    return this.db.transaction(()=>{
      for(const s of replacing)this.restoreAlias(this.savedSession(s),role.role);
      const savedAlias=this.availableRoleAlias(p,role.project_id,slotAlias);
      const assigned:RoleSession={slot,pane_id:p.agent.pane_id,terminal_id:p.agent.terminal_id,route:p.route,
        launch:p.launch,controller:p.controller,alias:savedAlias};
      const siblings=remaining.map(s=>{
        const pane=this.savedSession(s);
        if(max<=1||!pane)return s;
        const desired=role.role+'#'+s.slot;
        const siblingAlias=this.availableRoleAlias(pane,role.project_id,desired);
        if(siblingAlias===pane.alias&&s.alias===siblingAlias)return s;
        this.db.savePane({...pane,alias:siblingAlias});
        return {...s,alias:siblingAlias};
      });
      const next=roleWithSessions(role,[...siblings,assigned].sort((a,b)=>a.slot-b.slot));
      this.db.savePane({...p,alias:savedAlias,project_id:pinProject?role.project_id:undefined,pre_role_alias:p.pre_role_alias??p.alias});
      if(pinProject)this.projects.assign(p.route,p.agent,{project_id:role.project_id});
      else this.projects.clearOverride(p.route,p.agent.pane_id);
      this.db.saveRole(next);
      return next;
    });
  }

  private availableRoleAlias(p:ManagedPane,project:string,name:string){
    const aliases=new Set(this.db.panes().filter(other=>same(other.route,p.route)&&other.agent.pane_id!==p.agent.pane_id)
      .map(other=>other.alias));
    const qualified=project+'--'+name;
    return !aliases.has(name)?name:!aliases.has(qualified)?qualified:p.agent.pane_id;
  }

  private savedSession(s:RoleSession){
    const p=this.db.pane(s.route,s.pane_id);
    return p?.agent.terminal_id===s.terminal_id?p:undefined;
  }

  boundPanes(role:Role):ManagedPane[]{
    return roleSessions(role).map(s=>this.savedSession(s)).filter((p):p is ManagedPane=>p!==undefined);
  }

  boundPane(role:Role){
    const first=roleSessions(role)[0];
    return first?this.savedSession(first):undefined;
  }

  private restoreAlias(p:ManagedPane|undefined,role:string){
    if(!p)return;
    const prior=p.pre_role_alias;
    const collides=prior&&this.db.panes().some(other=>same(other.route,p.route)&&
      other.agent.pane_id!==p.agent.pane_id&&(other.alias===prior||other.agent.pane_id===prior));
    const nextAlias=!prior||isTemporaryName(prior)||prior===role||prior.startsWith(role+'#')||prior===p.alias||collides?p.agent.pane_id:prior;
    this.db.savePane({...p,alias:nextAlias,pre_role_alias:undefined,project_id:undefined});
    this.projects.clearOverride(p.route,p.agent.pane_id);
  }

  private async restoreNames(previous:ManagedPane[]){
    await Promise.all(previous.map(async old=>{
      const pane=old.agent.pane_id,p=this.db.pane(old.route,pane);
      if(!p||this.binding(p)||p.agent.terminal_id!==old.agent.terminal_id)return;
      const live=await get(old.route,pane).catch(()=>undefined);
      if(!live||!sameSession(old.agent,live)||live.name!==old.alias)return;
      const name=p.alias===pane?null:p.alias;
      if(await renameAgent(old.route,pane,name)){
        const current=this.db.pane(old.route,pane);
        if(current&&sameSession(current.agent,live)&&!this.binding(current))
          this.db.savePane({...current,agent:{...current.agent,name:name??undefined}});
      }
    }));
  }

  async detachNamed(role:Role,remove=false,paneFilter?:string){
    const previous=this.boundPanes(role);
    const next=this.db.transaction(()=>this.detach(role,remove,paneFilter));
    await this.restoreNames(previous.filter(p=>!next||!samePane(next,p.route,p.agent.pane_id,p.agent.terminal_id)));
    return next;
  }

  detach(role:Role,remove=false,paneFilter?:string){
    const sessions=roleSessions(role);
    if(!remove&&paneFilter!==undefined){
      const removed=sessions.find(s=>matchesSlot(s,paneFilter));
      if(!removed)return invalid('The selected slot is not bound to this role.');
      this.restoreAlias(this.savedSession(removed),role.role);
      const remaining=sessions.filter(s=>s!==removed);
      if(remaining.length){
        const next=roleWithSessions(role,remaining);
        this.db.saveRole(next);
        return next;
      }
    }else{
      for(const p of this.boundPanes(role))this.restoreAlias(p,role.role);
      if(remove){this.db.removeRole(role);return;}
    }
    return this.projects.unbind(role);
  }

  async bindExisting(inv:Invocation,role:Role){
    const r=route(inv);
    const {agent}=await this.target(r,safeTarget(str(inv.opts,'pane')),role.project_id);
    return this.lock(r,agent.pane_id,async()=>{
      const {agent:a,p}=await this.target(r,agent.pane_id);
      await this.assertOnline(r,a);
      this.assertFree(undefined,r,a.pane_id);
      const c=await this.caller(inv.ctx);
      await this.owns(p?.controller,c,false,inv.ctx.operator);
      const controller=await this.controller(inv,c)??p?.controller;
      if(controller?.pane===a.pane_id&&same(r,controller.route))return invalid('The Worker cannot control its own pane.');
      if(inv.opts.kind!==undefined&&inv.opts.kind!==a.agent)return invalid('The selected pane runs a different Harness.');
      const launched=p?.model_source==='launch'||!!(p&&!p.adopted&&p.launch.model&&p.model_source===undefined);
      const k=kindOf(a.agent);
      const opts=executionPolicy({...inv.opts,channel:inv.opts.channel??role.default_channel},role,p?.launch);
      const l=launchWithPolicy(k,opts,{
        ...p?.launch,kind:k,perm:role.default_perm??p?.launch.perm??'ask',
        workspace_mode:role.default_workspace_mode??p?.launch.workspace_mode,
        model:launched?p?.launch.model??role.default_model:role.default_model??p?.launch.model,
        effort:launched?p?.launch.effort??role.default_effort:role.default_effort??p?.launch.effort,
        provider:k==='pi'?(launched?p?.launch.provider??role.default_provider:role.default_provider??p?.launch.provider):undefined,
      });
      const model_source:ManagedPane['model_source']=launched?'launch':(inv.opts.model||role.default_model?'role_default':'unknown');
      compliance(l,r,opts,inv.ctx,false,channels(str(opts,'matrix')));
      const auto_guard=l.perm==='auto-workspace'||l.perm==='yolo';
      const entry:ManagedPane=p?{...p,agent:a,launch:l,controller,auto_guard}:
        {agent:a,route:r,launch:l,alias:actualName(a)??a.pane_id,controller,adopted:true,native_perm:'unknown',auto_guard};
      return this.attachNamed({...entry,model_source},role,{add:!!opts.add,replace:str(opts,'replace')??str(opts,'slot')});
    });
  }

  async closeOld(role:Role,replacement:Role,ctx:Context,caller:Recipient|undefined){
    for(const s of roleSessions(role)){
      const {route:r,pane_id:pane,terminal_id:terminal}=s;
      if(samePane(replacement,r,pane,terminal))continue;
      await this.lock(r,pane,async()=>{
        this.assertFree(undefined,r,pane);
        const p=this.db.pane(r,pane);
        if(!p||p.agent.terminal_id!==terminal||this.binding(p))return;
        await this.owns(p.controller,caller,false,ctx.operator);
        let a:Agent;
        try{a=await get(r,pane);}catch(e){if(e instanceof FlowError&&missing.test(e.code))return;throw e;}
        if(!matches({terminal:p.agent.terminal_id,session:p.agent.agent_session??undefined,launch:p.launch},a))return;
        if(!idle(a))throw new FlowError('pane_not_ready','The role was rebound. The old pane is still busy.');
        await closePane(r,pane);
        this.db.removePane(p);
      });
    }
  }

  async assignProject(inv:Invocation,project?:Project){
    const r=route(inv);
    const {agent}=await this.target(r,safeTarget(inv.target));
    return this.lock(r,agent.pane_id,async()=>{
      const {agent:a,p}=await this.target(r,agent.pane_id);
      await this.assertOnline(r,a);
      const bound=p&&this.binding(p);
      const inferred=this.projects.inferredPane(r,a,paneCwd(a)??'.');
      const target=project??inferred;
      const pinProject=target.project_id!==inferred.project_id;
      this.db.transaction(()=>{
        if(bound&&bound.project_id!==target.project_id){
          this.assertFree(undefined,r,a.pane_id);
          const slot=roleSessions(bound).find(s=>same(s.route,r)&&s.pane_id===a.pane_id&&s.terminal_id===a.terminal_id)!;
          this.detach(bound,false,String(slot.slot));
        }
        if(pinProject)this.projects.assign(r,a,target);
        else this.projects.clearOverride(r,a.pane_id);
        const current=p&&this.db.pane(r,a.pane_id);
        if(current)this.db.savePane({...current,project_id:pinProject?target.project_id:undefined});
      });
      return {pane_id:a.pane_id,terminal_id:a.terminal_id,project_id:target.project_id,overridden:pinProject};
    });
  }

  private async assertOnline(r:Route,a:Agent){
    const live=await this.liveTopology(r);
    if(live.herdr!=='reachable')throw new FlowError(live.herdr,'Cannot verify the pane in the Herdr agent list.');
    if(!live.agents.some(row=>row.pane_id===a.pane_id&&row.terminal_id===a.terminal_id))
      throw new FlowError('pane_not_found','Pane identity is absent from the Herdr agent list.');
  }

  async liveTopology(r:Route):Promise<LiveTopology>{
    const epoch=this.restartEpoch;
    const registered=this.db.panes().filter(p=>same(p.route,r));
    const checkedPanes=new Set(registered.map(p=>paneIdentity(p.agent.pane_id,p.agent.terminal_id)));
    const checkedRoles=new Set(this.db.roles().flatMap(role=>roleSessions(role)
      .filter(s=>same(s.route,r)).map(s=>bindingIdentity(role,s))));
    try{
      const entries:unknown=(await herdr(r,['agent','list'])).agents;
      if(!Array.isArray(entries))throw new FlowError('invalid_response','Herdr returned no agent list.');
      // Reject an incomplete sample before it can erase registered identities.
      // Exclude exited/stopped agent processes even when their Herdr pane remains open.
      const agents=entries.map(a=>liveView(checkedAgent(a))).filter(a=>isLiveStatus(a.agent_status));
      const rk=routeKey(r), cached=this.labelCache.get(rk);
      const identities=JSON.stringify(agents.map(a=>[a.workspace_id,a.tab_id]).sort());
      const needsRefresh=!cached||Date.now()-cached.at>3000||cached.identities!==identities;
      const labels=needsRefresh?await listHerdrLabels(r):cached.labels;
      if(needsRefresh)this.labelCache.set(rk,{at:Date.now(),identities,labels});
      if(epoch===this.restartEpoch){
        const current=this.onlineLocations(r,agents,labels,registered),previous=this.coordinateCache.get(rk);
        for(const p of registered){
          const pane=p.agent.pane_id,old=previous?.get(pane);
          if(old&&!current.has(pane)&&sameSession(p.agent,old.agent))current.set(pane,old);
        }
        this.coordinateCache.set(rk,current);
      }
      return {agents,herdr:'reachable',labels,checkedPanes:epoch===this.restartEpoch?checkedPanes:new Set<string>(),checkedRoles:epoch===this.restartEpoch?checkedRoles:new Set<string>()};
    }catch(e){return {agents:[],herdr:e instanceof FlowError?e.code:'unreachable'};}
  }

  sync(r:Route,{agents,herdr,checkedPanes,checkedRoles}:LiveTopology,project?:string,dryRun=false){
    if(herdr!=='reachable')return 0;
    const online=new Map(agents.map(a=>[a.pane_id,a]));
    const tasks=this.db.tasks().filter(t=>!terminal(t.state));
    const activeControllers=new Set<string>([
      ...tasks.filter(t=>t.controller&&same(t.controller.route,r)).map(t=>t.controller!.pane),
      ...this.db.events().filter(e=>same(e.recipient.route,r)).map(e=>e.recipient.pane),
    ]);
    let pruned=0;
    const preview=Symbol('prune preview');
    const reconcileTopology=()=>{
      // 1. Latch delayed agent_session/cwd onto live matching panes and clear restart_failed once live again.
      for(const p of this.db.panes()){
        if(!same(p.route,r))continue;
        const live=online.get(p.agent.pane_id);
        if(!live||!sameSession(p.agent,live))continue;
        let dirty=false;
        const agent={...p.agent};
        if(!agent.agent_session&&live.agent_session){agent.agent_session=live.agent_session;dirty=true;}
        if(!agent.cwd&&live.launch_cwd){agent.cwd=live.launch_cwd;dirty=true;}
        const locked=this.isLocked(r,live.pane_id);
        if(!locked&&agent.name!==live.name){agent.name=live.name;dirty=true;}
        const alias=isTemporaryName(p.alias)?this.binding(p)?.role??live.pane_id:p.alias;
        const zero_turn=p.zero_turn&&(live.agent_session||live.state_change_seq>(p.start_seq??0)||live.agent_status==='working')?false:p.zero_turn;
        if(dirty||p.restart_failed||alias!==p.alias||zero_turn!==p.zero_turn)
          this.db.savePane({...p,agent,alias,zero_turn,restart_failed:undefined});
      }
      // 2. Detach roles whose bound pane went offline or switched to a different session.
      for(const role of this.db.roles()){
        if(project&&role.project_id!==project)continue;
        for(const s of roleSessions(role)){
          if(!same(s.route,r)||!checkedRoles?.has(bindingIdentity(role,s)))continue;
          const saved=this.savedSession(s),live=online.get(s.pane_id);
          const matchesLive=!!live&&(saved?sameSession(saved.agent,live):live.terminal_id===s.terminal_id&&(!s.launch?.kind||live.kind===s.launch.kind));
          if(matchesLive||this.isLocked(r,s.pane_id)||this.isRestarting(r,s.pane_id)||(saved?.restart_failed&&!live)||
            roleSessionActive(s,tasks))continue;
          const current=this.db.role(role.project_id,role.role);
          if(current){
            this.detach(current,false,String(s.slot));
            this.db.audit(null,live?'role_session_changed':'role_offline',role.project_id+'/'+role.role+'#'+s.slot);
          }
        }
      }
      // 3. Prune managed panes that went offline or switched to a different session.
      for(const p of this.db.panes()){
        const {pane_id:id,terminal_id:terminalId}=p.agent;
        if(!same(p.route,r)||!checkedPanes?.has(paneIdentity(id,terminalId)))continue;
        const live=online.get(id);
        if(live&&sameSession(p.agent,live))continue;
        if(this.locks.has(paneKey(r,id))||this.isRestarting(r,id)||(p.restart_failed&&!live)||this.binding(p)||
          tasks.some(t=>t.pane===id&&same(t.route,r))||
          (project&&this.projects.pane(r,p.agent,paneCwd(p.agent)??'.',undefined,p).project_id!==project))continue;
        const ref=this.paneRef(r,id,{terminal:terminalId,kind:p.agent.agent,session:p.agent.agent_session??undefined});
        this.db.removePane(p);
        this.projects.clearOverride(r,id);
        this.db.audit(null,live?'pane_session_changed':'pane_pruned',ref);
        pruned++;
      }
      // 4. Latch or prune stale/exited/replaced controller references on remaining panes & roles.
      const keepCtrl=(ctrl:Recipient)=>{
        if(!same(ctrl.route,r))return {live:true,latched:ctrl};
        const cLive=online.get(ctrl.pane);
        if(cLive&&sameRecipientAgent(ctrl,cLive)){
          const role=this.bindingForAgent(r,cLive);
          const label=role?.role??(isTemporaryName(cLive.name)?undefined:cLive.name)??ctrl.pane;
          const session=ctrl.session??cLive.agent_session??undefined;
          return {live:true,latched:label===ctrl.label&&session===ctrl.session?ctrl:{...ctrl,label,session}};
        }
        const protectedCtrl=this.locks.has(paneKey(r,ctrl.pane))||this.isRestarting(r,ctrl.pane)||
          !!this.db.pane(r,ctrl.pane)?.pending_restart||activeControllers.has(ctrl.pane);
        return {live:protectedCtrl,latched:isTemporaryName(ctrl.label)?{...ctrl,label:ctrl.pane}:ctrl};
      };
      for(const p of this.db.panes()){
        if(!p.controller||!same(p.controller.route,r))continue;
        const {live,latched}=keepCtrl(p.controller);
        if(!live)this.db.savePane({...p,controller:undefined});
        else if(latched!==p.controller)this.db.savePane({...p,controller:latched});
      }
      for(const role of this.db.roles()){
        const sessions=roleSessions(role);
        if(sessions.length){
          const updated=sessions.map(s=>{
            if(!s.controller||!same(s.controller.route,r))return s;
            const {live,latched}=keepCtrl(s.controller);
            return live&&latched===s.controller?s:{...s,controller:live?latched:undefined};
          });
          if(updated.some((s,i)=>s!==sessions[i]))this.db.saveRole(roleWithSessions(role,updated));
          continue;
        }
        if(!role.controller||!same(role.controller.route,r))continue;
        const {live,latched}=keepCtrl(role.controller);
        if(!live)this.db.saveRole({...role,controller:undefined});
        else if(latched!==role.controller)this.db.saveRole({...role,controller:latched});
      }
      const reconcile=(ctrl?:Recipient)=>ctrl&&keepCtrl(ctrl).latched;
      for(const t of tasks){
        const controller=reconcile(t.controller),caller=reconcile(t.caller),return_route=reconcile(t.return_route);
        const ancestor_controllers=t.ancestor_controllers?.map(ctrl=>keepCtrl(ctrl).latched);
        if(controller!==t.controller||caller!==t.caller||return_route!==t.return_route||
          ancestor_controllers?.some((owner,i)=>owner!==t.ancestor_controllers?.[i]))
          this.db.save({...t,controller,caller,return_route,ancestor_controllers});
      }
      for(const e of this.db.events()){
        const recipient=keepCtrl(e.recipient).latched;
        if(recipient!==e.recipient)this.db.delivery({...e,recipient});
      }
      // 5. Prune dead/session-changed project_overrides and latch delayed agent_session onto valid overrides.
      for(const ov of this.db.projectOverrides(r)){
        if(this.locks.has(paneKey(r,ov.pane))||this.isRestarting(r,ov.pane))continue;
        const saved=this.db.pane(r,ov.pane);
        const live=online.get(ov.pane);
        if(saved?.restart_failed&&!live)continue;
        if(!live||!this.projects.isOverrideValid(r,live,ov)){
          this.projects.clearOverride(r,ov.pane);
          continue;
        }
        if(!ov.session&&live.agent_session&&ov.kind===live.kind&&(!ov.cwd||!live.launch_cwd||ov.cwd===live.launch_cwd)){
          this.projects.assign(r,live,{project_id:ov.project});
        }
      }
      const projects=this.db.projects(),panes=this.db.panes();
      // Explicit project assignments can intentionally share a directory.
      const pinned=new Set([
        ...panes.flatMap(p=>p.project_id?[p.project_id]:[]),
        ...this.db.roles().filter(role=>role.binding_mode!=='unbound').map(role=>role.project_id),
        ...tasks.flatMap(task=>task.project_id?[task.project_id]:[]),
        ...this.db.projectOverrides(r).map(override=>override.project),
      ]);
      const merged=new Set<string>();
      for(const configured of projects.filter(p=>p.source==='config').sort((a,b)=>(b.updated_at??0)-(a.updated_at??0))){
        for(const p of duplicateFolderProjects(projects,configured)){
          if(merged.has(p.project_id)||p.source==='override'&&pinned.has(p.project_id))continue;
          this.db.mergeProject(p.project_id,configured.project_id);
          merged.add(p.project_id);
        }
      }
      if(dryRun)throw preview;
    };
    try{this.db.transaction(reconcileTopology);}
    catch(e){if(e!==preview)throw e;}
    return pruned;
  }

  topologyView(r:Route,{agents,herdr,labels}:LiveTopology,cwd:string){
    const registered=this.db.panes().filter(p=>same(p.route,r));
    const roles=this.paneRoles(r),coordinates=this.onlineLocations(r,agents,labels,registered,roles);
    const online=new Map(agents.map(a=>[a.pane_id,a]));
    const managed_panes=registered.map(p=>{
      const a=online.get(p.agent.pane_id);
      const live=a!==undefined&&sameSession(p.agent,a);
      if(live)online.delete(a.pane_id);
      const current=live?a:p.agent;
      const resolvedCwd=(live?a.cwd:undefined)??paneCwd(p.agent);
      const binding=roles.get(paneIdentity(p.agent.pane_id,p.agent.terminal_id)),role=binding?.role;
      const location=live?coordinates.get(a.pane_id)!.location:
        this.paneLocation(r,p.agent.pane_id,{terminal:p.agent.terminal_id,kind:p.agent.agent,session:p.agent.agent_session??undefined})??
        this.formatLocation(liveView(p.agent),labels,binding,p.alias);
      return {...paneView(p,this.isRestarting(p.route,p.agent.pane_id)),kind:live?a.kind:p.agent.agent,name:current.name,cwd:resolvedCwd,live,agent_status:live?a.agent_status:'offline',
        perm_mode:effectivePermMode(live?a.kind:p.agent.agent,p.launch.perm,p.native_perm,p.launch.workspace_mode,p.native_workspace_mode),
        state_change_seq:current.state_change_seq,...location,
        location_label:readableLocation(location.workspace_label??undefined,location.tab_label??undefined)||null,
        harness_label:harnessLabel(live?a.kind:p.agent.agent),
        display_name:readableDisplayName({pane_id:p.agent.pane_id,kind:live?a.kind:p.agent.agent,name:current.name,alias:p.alias,role,cwd:resolvedCwd}),
        project_id:this.projects.pane(r,live?a:p.agent,cwd,undefined,p).project_id,role};
    });
    const rawUnm=[...online.values()].map(a=>{
      const location=coordinates.get(a.pane_id)!.location;
      const base=readableDisplayName({pane_id:a.pane_id,kind:a.kind,name:a.name,cwd:a.cwd});
      return {...a,...location,
        location_label:readableLocation(location.workspace_label??undefined,location.tab_label??undefined)||null,
        harness_label:harnessLabel(a.kind),display_name:base,
        project_id:this.projects.pane(r,a,cwd).project_id};
    });
    // Disambiguate identical unnamed display names within the same list
    const counts=new Map<string,number>();
    for(const item of rawUnm)counts.set(item.display_name,(counts.get(item.display_name)??0)+1);
    const seen=new Map<string,number>();
    const unmanaged_live_agents=rawUnm.map(item=>{
      if((counts.get(item.display_name)??0)<=1)return item;
      const idx=(seen.get(item.display_name)??0)+1;
      seen.set(item.display_name,idx);
      const suffix=item.tab_label&&!item.display_name.includes(item.tab_label)?` (${item.tab_label})`:` #${idx}`;
      return {...item,display_name:item.display_name+suffix};
    });
    return {managed_panes,unmanaged_live_agents,herdr};
  }
}

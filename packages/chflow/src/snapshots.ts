import { dirname, resolve } from 'node:path';
import { same } from './herdr.js';
import { defaultWorkspaceMode, effectivePermMode } from './harnesses.js';
import { isManagedProjectConfig, projectId, readGlobalRoles, roleActiveTasks, roleMaxSessions, roleName, roleSessionActive, roleSessions } from './projects.js';
import { sessionsEqual } from './queue.js';
import type { Store } from './store.js';
import { pendingDeliveryStates, routeKey, str, terminal, type Delivery, type Invocation, type Recipient, type Role, type Route, type Task, type WaitingReason } from './types.js';
import { formatPaneLocator, harnessLabel, readableDisplayName, sameRecipientAgent, Workspaces, type LiveTopology } from './workspaces.js';

export const received=(t:Task)=>({...t,perm:t.launch.perm,kind:t.launch.kind,pane_id:t.pane,agent_session:t.session,return_route:t.return_route??null,controller:t.controller??null});

export interface ProjectViewOpts {
  all?: boolean;
  hot?: boolean;
  includeAudit?: boolean;
  allProjects?: boolean;
  recent?: number;
  brief?: boolean;
  waitingReason?: (e:Delivery,live?:{agent_status:string;live?:boolean})=>WaitingReason;
  isTyping?: (r:Route,pane:string,live?:{agent_status:string})=>boolean;
}

const unfinished=(t:Task)=>!terminal(t.state)||!t.finished;
const pendingDelivery=(e:Delivery)=>pendingDeliveryStates.includes(e.state)||e.state==='delivering';
const recentLimit=(n:number|undefined)=>Number.isFinite(n)?Math.max(0,Math.min(1000,Math.trunc(n!))):0;

function contextView(pane?:{context_pct?:number|null;context_sampled_at?:number|null;live?:boolean}){
  const at=pane?.context_sampled_at;
  const pct=pane?.context_pct;
  if(pane?.live===false||at==null||Date.now()-at>30_000)
    return {context_pct:null,context_sampled_at:null};
  return {context_pct:pct??null,context_sampled_at:at};
}

export function compactTask(t:Task,active_children_count?:number){
  const view={...received(t),parent_task:t.parent_task,slot:t.slot,active_children_count,quota_block:t.block?.kind==='quota'?
    {reason:t.block.reason,reset_at:t.block.reset_at,observed_at:t.block.observed_at}:undefined};
  const controller=JSON.stringify(t.controller);
  if(t.controller&&JSON.stringify(t.caller)===controller)delete view.caller;
  if(t.controller&&JSON.stringify(t.return_route)===controller)
    return {...view,return_route:undefined};
  return view;
}

type RoleView=ReturnType<SnapshotViews['roleView']>;
const toBriefRole=(role:RoleView)=>({
  pane_id:role.pane_id,pane_locator:role.pane_locator,role:role.role,agent_status:role.agent_status,task:role.active_task,
  perm:role.perm??role.default_perm,model:role.model,context_pct:role.context_pct,quota_block:role.quota_block,
  ...(role.max_sessions>1?{max_sessions:role.max_sessions,slots:role.sessions.map(s=>({
    slot:s.slot,pane_id:s.pane_id,pane_locator:s.pane_locator,agent_status:s.agent_status,task:s.active_task,
    model:s.model,context_pct:s.context_pct,quota_block:s.quota_block,
  }))}:{}),
});

export function briefRole(role:RoleView|ReturnType<typeof toBriefRole>){
  return 'sessions' in role?toBriefRole(role):role;
}

export class SnapshotViews {
  constructor(private db:Store,private work:Workspaces,private cachedTopology:(r:Route)=>LiveTopology|undefined){}
  roleView(role:Role,r:Route,topology:ReturnType<Workspaces['topologyView']>,tasks:Task[]){
    const {launch,config_overrides,config_root,launch_cwd,...defaults}=role;
    const byRoute=new Map([[routeKey(r),topology.managed_panes]]);
    const taskList=roleActiveTasks(role,tasks);
    const entries=roleSessions(role).map(s=>{
      const key=routeKey(s.route);
      if(!byRoute.has(key)){
        const live=this.cachedTopology(s.route);
        byRoute.set(key,live?this.work.topologyView(s.route,live,this.db.project(role.project_id)?.root??'.').managed_panes:[]);
      }
      const pane=byRoute.get(key)?.find(p=>p.pane_id===s.pane_id&&p.terminal_id===s.terminal_id);
      return {s,pane,task:roleSessionActive(s,tasks)};
    }).sort((a,b)=>a.s.slot-b.s.slot);
    const sessions=entries.map(({s,pane,task})=>{
      const location=pane??this.work.paneLocation(s.route,s.pane_id,{terminal:s.terminal_id,kind:s.launch?.kind});
      return {
        slot:s.slot,pane_id:s.pane_id,terminal_id:s.terminal_id,route:s.route,controller:pane?pane.controller:s.controller,
        alias:s.alias??pane?.alias,kind:pane?.kind??s.launch?.kind??role.default_kind,
        model:pane?.model??s.launch?.model??role.default_model,effort:pane?.effort??s.launch?.effort??role.default_effort,
        workspace_id:location?.workspace_id??null,tab_id:location?.tab_id??null,
        workspace_label:location?.workspace_label??null,tab_label:location?.tab_label??null,
        pane_locator:location?.pane_locator??formatPaneLocator({pane_id:s.pane_id,role:role.role,slot:s.slot,max_sessions:roleMaxSessions(role)}),
        cwd:pane?.cwd,location_label:pane?.location_label??null,live:!!pane?.live,
        agent_status:pane?.live?pane.agent_status:'offline',active_task:task?.task,
        ...contextView(pane),quota_block:pane?.quota_block??(task?.block?.kind==='quota'?task.block:null),
      };
    });
    const rank=(index:number)=>{
      const {pane,task}=entries[index];
      if(!pane?.live)return 0;
      if(pane.agent_status==='blocked'||task?.state==='blocked')return 3;
      if(pane.agent_status==='working'||task)return 2;
      return 1;
    };
    const representative=entries.reduce((best,_,i)=>best<0||rank(i)>rank(best)?i:best,-1);
    const primary=entries[representative],pane=primary?.pane;
    const l=primary?.s.launch??launch;
    const task=primary?.task??taskList[0],kind=pane?.kind??l?.kind,perm=pane?.perm??l?.perm;
    const pooled=roleMaxSessions(role)>1||sessions.length>1;
    const state=representative<0?'offline':
      pooled?(['offline','idle','working','blocked'][rank(representative)]):sessions[representative].agent_status;
    const workspace_mode=pane?.workspace_mode??l?.workspace_mode??(kind?defaultWorkspaceMode(kind):undefined);
    const native_perm=role.binding_mode==='headless'?perm:pane?.native_perm;
    const native_workspace_mode=role.binding_mode==='headless'?(perm==='auto-workspace'?workspace_mode:undefined):pane?.native_workspace_mode;
    const perm_mode=pane&&kind&&perm?effectivePermMode(kind,perm,native_perm,workspace_mode,native_workspace_mode):'native';
    return {...defaults,
      pane_id:primary?.s.pane_id??role.pane_id,pane_locator:sessions[representative]?.pane_locator,terminal_id:primary?.s.terminal_id??role.terminal_id,
      route:primary?.s.route??role.route,controller:pane?pane.controller:primary?.s.controller??role.controller,
      max_sessions:roleMaxSessions(role),pool_strategy:role.pool_strategy??'idle-first',sessions,
      active_tasks:taskList.map(t=>t.task),kind,model:pane?.model??l?.model??role.default_model,
      configured_model:role.default_model,effort:pane?.effort??l?.effort??role.default_effort,configured_effort:role.default_effort,
      model_source:pane?.model_source??(l?.model?'launch':role.default_model?'role_default':'unknown'),
      provider:pane?.provider??l?.provider??role.default_provider,perm,native_perm,workspace_mode,native_workspace_mode,perm_mode,
      quota_block:pane?.quota_block??(task?.block?.kind==='quota'?task.block:null),
      ...contextView(pane),
      pending_restart:pane?.pending_restart??null,restarting:pane?.restarting??false,last_restart_error:pane?.last_restart_error??null,
      live:role.binding_mode==='headless'||sessions.some(s=>s.live),
      agent_status:role.binding_mode==='unbound'?'unbound':role.binding_mode==='headless'?
        (task?.state??'idle'):state,active_task:task?.task};
  }

  roleViews(topology:ReturnType<Workspaces['topologyView']>,r:Route,tasks:Task[],project?:string,roleFilter?:string){
    return this.db.roles().filter(role=>(!project||role.project_id===project)&&(!roleFilter||role.role===roleFilter))
      .map(role=>this.roleView(role,r,topology,tasks));
  }

  projectView(inv:Invocation,r:Route,live:LiveTopology,options:boolean|ProjectViewOpts){
    const {opts:o,ctx}=inv;
    const opts=typeof options==='boolean'?{all:options}:options;
    const requested=str(o,'project'),roleFilter=str(o,'role');
    if(requested!==undefined)projectId(requested);
    if(roleFilter!==undefined)roleName(roleFilter);
    const current=this.work.projects.view(ctx.cwd);
    const topology=this.work.topologyView(r,live,ctx.cwd);
    const list=this.db.tasks().sort((a,b)=>b.startedAt-a.startedAt);
    const taskProjects=new Map(list.map(t=>[t.task,this.work.projects.task(t).project_id]));
    const inCurrent=(row:{project_id:string})=>row.project_id===current.project_id;
    const useCurrent=ctx.operator!==true&&!opts.allProjects&&(
      current.source==='config'||topology.managed_panes.some(p=>inCurrent(p)&&(p.live||p.pending_restart||p.restarting||p.adopted))||
      topology.unmanaged_live_agents.some(inCurrent)||this.db.roles().some(inCurrent)||
      list.some(t=>taskProjects.get(t.task)===current.project_id));
    const filter=requested??(useCurrent||roleFilter&&!opts.allProjects?current.project_id:undefined);
    const scoped=(row:{project_id:string})=>!filter||row.project_id===filter;
    const roles=this.roleViews(topology,r,list,filter,roleFilter);
    const managedPanes=topology.managed_panes.filter(p=>scoped(p)&&(!roleFilter||p.role===roleFilter));
    const externalPanes=topology.unmanaged_live_agents.filter(p=>scoped(p)&&!roleFilter);
    const tasks=list.filter(t=>(!filter||taskProjects.get(t.task)===filter)&&(!roleFilter||t.role===roleFilter));
    const taskIds=new Set(tasks.map(t=>t.task));
    const scopedHistory=(row:{task?:unknown;project_id?:unknown})=>(!filter&&!roleFilter)||
      (!roleFilter&&filter!==undefined&&row.project_id===filter)||(typeof row.task==='string'&&taskIds.has(row.task));
    type OnlinePane=typeof topology.unmanaged_live_agents[number]|typeof topology.managed_panes[number];
    const onlineByPane=new Map<string,OnlinePane>(topology.unmanaged_live_agents.map(p=>[p.pane_id,p]));
    for(const p of topology.managed_panes)if(p.live)onlineByPane.set(p.pane_id,p);
    const savedByPane=new Map(topology.managed_panes.map(p=>[p.pane_id,p]));
    const locator=(rec:Recipient)=>{
      if(same(rec.route,r)){
        for(const candidate of [onlineByPane.get(rec.pane),savedByPane.get(rec.pane)]){
          if(candidate&&sameRecipientAgent(rec,candidate)&&sessionsEqual(rec.session,candidate.agent_session))
            return candidate.pane_locator;
        }
      }
      return this.work.paneLocation(rec.route,rec.pane,rec)?.pane_locator;
    };

    const queued=this.db.events().filter(e=>same(e.recipient.route,r)&&scopedHistory(e));
    const activeTasks=tasks.filter(t=>!terminal(t.state));
    const projectIds=new Set([
      ...(!ctx.operator?[current.project_id]:[]),
      ...managedPanes.filter(p=>p.live||p.restarting||p.pending_restart).map(p=>p.project_id),
      ...externalPanes.map(p=>p.project_id),...roles.map(role=>role.project_id),
      ...tasks.filter(t=>opts.all||unfinished(t)).map(t=>taskProjects.get(t.task)),
      ...queued.map(e=>e.project_id??taskProjects.get(e.task)),
    ]);
    if(filter)projectIds.add(filter);
    const controllerMeta=new Map<string,Map<string,Recipient>>();
    const projects=this.db.projects().filter(p=>scoped(p)&&(opts.allProjects||ctx.operator&&p.source!=='folder'||projectIds.has(p.project_id))).map(project=>{
      const inProject=(row:{project_id:string})=>row.project_id===project.project_id;
      const panes=managedPanes.filter(inProject);
      const slots=roles.filter(inProject);
      const work=activeTasks.filter(t=>taskProjects.get(t.task)===project.project_id);
      const receipts=queued.filter(e=>(e.project_id??taskProjects.get(e.task))===project.project_id);
      const candidates=new Map<string,Recipient>();
      const add=(rec:Recipient|null|undefined,keepOffline=false)=>{
        if(!rec||!same(rec.route,r)||candidates.has(rec.pane))return;
        const online=onlineByPane.get(rec.pane);
        if(keepOffline||online&&sameRecipientAgent(rec,online)||
          topology.managed_panes.some(p=>sameRecipientAgent(rec,p)&&(p.restarting||p.pending_restart)))
          candidates.set(rec.pane,rec);
      };
      for(const p of panes)if(p.explicit_controller)add({
        route:r,pane:p.pane_id,label:p.role??p.display_name,terminal:p.terminal_id,kind:p.kind,session:p.agent_session??undefined,
      },true);
      for(const t of work)add(t.controller,true);
      for(const e of receipts)add(e.recipient,true);
      for(const p of panes)if(p.live||p.restarting||p.pending_restart)add(p.controller);
      for(const role of slots){
        if(role.binding_mode!=='unbound')add(role.controller);
        for(const session of role.sessions)add(session.controller);
      }
      controllerMeta.set(project.project_id,candidates);
      return {...project,config_managed:project.source==='config'&&isManagedProjectConfig(project.root),
        controllers:[...candidates.keys()],roles_count:slots.length,
        live_panes:panes.filter(p=>p.live).length+externalPanes.filter(inProject).length,
        active_tasks:work.length,blocked_count:work.filter(t=>t.state==='blocked').length};
    });
    const duplicateNames=new Set(projects.filter((p,i)=>projects.findIndex(q=>q.name===p.name)<i).map(p=>p.name));
    for(const p of projects)if(duplicateNames.has(p.name))p.name=dirname(p.root)+' / '+p.name;
    const controllerRefs=[...controllerMeta.values()].flatMap(m=>[...m.values()]);
    const isController=(p:Parameters<typeof sameRecipientAgent>[1])=>controllerRefs.some(rec=>sameRecipientAgent(rec,p));
    const overridden=(p:{pane_id:string;terminal_id:string})=>!!this.db.projectOverrideRecord(r,p.pane_id,p.terminal_id);
    const managed_panes=managedPanes.map(p=>({...p,...contextView(p),is_controller:isController(p),overridden_project:overridden(p)}));
    const unmanaged_live_agents=externalPanes.map(p=>({...p,is_controller:isController(p)}));

    const describeWait=(e:Delivery,recipient=onlineByPane.get(e.recipient.pane))=>{
      const online=same(e.recipient.route,r)&&recipient&&sameRecipientAgent(e.recipient,recipient)?recipient:undefined;
      const known: {agent_status:string;live?:boolean}|undefined=online??(same(e.recipient.route,r)&&live.herdr==='reachable'?{agent_status:'offline',live:false}:undefined);
      if(opts.waitingReason){
        const reason=opts.waitingReason(e,known);
        if(reason==='user_typing'&&known){
          if(known.live===false)return 'recipient_unreachable';
          if(!['idle','done'].includes(known.agent_status))return 'recipient_busy';
        }
        return reason;
      }
      return this.db.isPaused(e.recipient.route,e.recipient.pane)||e.state==='paused_by_operator'?'operator_paused':
        !online&&live.herdr!=='unchecked'?'recipient_unreachable':
        online?.agent_status==='working'||online?.agent_status==='blocked'?'recipient_busy':
        e.state==='deferred_user_typing'?'user_typing':e.state==='pending_unreachable'?'recipient_unreachable':
        e.waiting_reason??'debounce';
    };
    const controller_views=projects.flatMap(project=>[...(controllerMeta.get(project.project_id)??[])].map(([pane_id,rec])=>{
      const pane=topology.managed_panes.find(p=>sameRecipientAgent(rec,p));
      const candidate=onlineByPane.get(pane_id);
      const online=candidate&&sameRecipientAgent(rec,candidate)?candidate:undefined;
      const metadata=online??pane;
      const location=metadata??this.work.paneLocation(r,pane_id,rec);
      const belongs=(owner?:Recipient|null)=>!!owner&&same(owner.route,r)&&sameRecipientAgent(rec,{
        pane_id:owner.pane,terminal_id:owner.terminal??rec.terminal??'',kind:owner.kind,agent_session:owner.session,
      });
      const ownedTasks=activeTasks.filter(t=>taskProjects.get(t.task)===project.project_id&&belongs(t.controller));
      const receipts=queued.filter(e=>belongs(e.recipient)&&(e.project_id??taskProjects.get(e.task))===project.project_id);
      const kind=metadata?.kind??rec.kind??'unknown';
      const typing=receipts.length>0&&!!online&&['idle','done'].includes(online.agent_status)&&(opts.isTyping?
        opts.isTyping(r,pane_id,online):receipts.some(e=>e.state==='deferred_user_typing'));
      return {project_id:project.project_id,pane_id,live:!!online,observed:false,
        display_name:metadata?.display_name??readableDisplayName({pane_id,kind,name:rec.label}),
        kind,harness_label:metadata?.harness_label??harnessLabel(kind),model:pane?.model,effort:pane?.effort,...contextView(pane),
        location_label:metadata?.location_label??null,pane_locator:location?.pane_locator,
        workspace_id:location?.workspace_id??null,tab_id:location?.tab_id??null,workspace_label:location?.workspace_label??null,
        tab_label:location?.tab_label??null,cwd:metadata?.cwd,agent_status:online?.agent_status??'offline',
        managed:!!pane,perm:pane?.perm,native_perm:pane?.native_perm,workspace_mode:pane?.workspace_mode,quota_block:pane?.quota_block??null,
        native_workspace_mode:pane?.native_workspace_mode,perm_mode:pane?.perm_mode,
        pending_restart:pane?.pending_restart??null,restarting:pane?.restarting??false,last_restart_error:pane?.last_restart_error??null,
        paused:this.db.isPaused(r,pane_id),typing,queued_count:receipts.length,waiting_reason:receipts.length?describeWait(receipts[0],online):null,
        managed_roles_count:roles.filter(role=>role.project_id===project.project_id&&(belongs(role.controller)||role.sessions.some(s=>belongs(s.controller)))).length,
        managed_workers_count:managed_panes.filter(p=>p.project_id===project.project_id&&p.live&&!p.role&&!p.is_controller&&belongs(p.controller)).length,
        active_tasks_count:ownedTasks.length,blocked_tasks_count:ownedTasks.filter(t=>t.state==='blocked').length,
        overridden_project:!!metadata&&overridden(metadata)};
    }));

    const available=unmanaged_live_agents.filter(p=>!p.is_controller);
    const matches=new Map<typeof roles[number],typeof available[number]>();
    const used=new Set<string>();
    const unbound=roles.filter(role=>role.binding_mode==='unbound');
    // Prefer an explicit name match over a shared directory.
    for(const match of [
      (role:typeof roles[number],p:typeof available[number])=>p.name===role.role||p.tab_label===role.role,
      (role:typeof roles[number],p:typeof available[number])=>!!role.cwd&&!!p.cwd&&
        resolve(this.db.project(role.project_id)?.root??ctx.cwd,role.cwd)===resolve(p.cwd),
    ]){
      for(const role of unbound){
        if(matches.has(role))continue;
        const pane=available.find(p=>p.project_id===role.project_id&&!used.has(p.pane_id)&&match(role,p));
        if(pane){matches.set(role,pane);used.add(pane.pane_id);}
      }
    }
    const rolesWithMatches=roles.map(role=>{
      const pane=matches.get(role);
      if(!pane)return role;
      const {pane_id,pane_locator,display_name,kind,cwd,agent_status,location_label}=pane;
      return {...role,matched_unmanaged_pane:{pane_id,pane_locator,display_name,kind,cwd,agent_status,location_label}};
    });
    const observed_sessions=available.filter(p=>!used.has(p.pane_id)).map(p=>({
      project_id:p.project_id,pane_id:p.pane_id,display_name:p.display_name,kind:p.kind,harness_label:p.harness_label,
      pane_locator:p.pane_locator,workspace_id:p.workspace_id,tab_id:p.tab_id,workspace_label:p.workspace_label,tab_label:p.tab_label,
      cwd:p.cwd,location_label:p.location_label,agent_status:p.agent_status,overridden_project:overridden(p),
    }));
    const includeHistory=opts.all&&!opts.hot;
    const window=recentLimit(opts.recent??(opts.hot?20:undefined));
    const visibleTasks=opts.hot?[
      ...activeTasks,
      ...tasks.filter(t=>terminal(t.state)).sort((a,b)=>Number(!!a.finished)-Number(!!b.finished)).slice(0,window),
    ]:includeHistory?tasks:[...tasks.filter(unfinished),...tasks.filter(t=>!unfinished(t)).slice(0,window)]
      .sort((a,b)=>b.startedAt-a.startedAt);
    const counts=opts.hot?{total_tasks_count:tasks.length,unfinished_tasks_count:tasks.filter(unfinished).length}:{};
    const now=Date.now();
    const queue=(includeHistory?this.db.events(true):this.db.events()).filter(scopedHistory).map(e=>{
      const entry={...e,recipient_locator:locator(e.recipient)};
      return pendingDelivery(e)?{...entry,waiting_reason:describeWait(e),waiting_sec:Math.max(0,Math.round((now-e.created)/1000))}:entry;
    });
    const activeChildren=new Map<string,number>();
    for(const t of list)if(t.parent_task&&!terminal(t.state))
      activeChildren.set(t.parent_task,(activeChildren.get(t.parent_task)??0)+1);
    const projectedTasks=visibleTasks.map(t=>{
      const pane=topology.managed_panes.find(p=>same(t.route,r)&&p.pane_id===t.pane&&p.terminal_id===t.terminal);
      const pane_locator=t.pane?locator({route:t.route,pane:t.pane,label:t.name,terminal:t.terminal,kind:t.launch.kind,session:t.session}):undefined;
      return {...compactTask(t,activeChildren.get(t.task)??0),pane_locator,project_id:taskProjects.get(t.task),...contextView(pane)};
    });
    const {herdr}=topology,current_project=current.project_id;
    if(opts.brief)return {current_project,herdr,project_filter:undefined,projects:undefined,scheduled_retries:undefined,roles:roles.map(briefRole),...counts,
      managed_panes:managed_panes.map(p=>({pane_id:p.pane_id,pane_locator:p.pane_locator,alias:p.alias,kind:p.kind,role:p.role,agent_status:p.agent_status,
        perm:p.perm,model:p.model,context_pct:p.context_pct,quota_block:p.quota_block})),
      tasks:projectedTasks.map(t=>({task:t.task,pane_id:t.pane,pane_locator:t.pane_locator,name:t.name,role:t.role,state:t.state,finished:t.finished,turn:t.turn,perm:t.launch.perm,
        model:t.launch.model,note:t.note,parent_task:t.parent_task,slot:t.slot,active_children_count:t.active_children_count,
        context_pct:t.context_pct,waiting_reason:queue.find(e=>e.task===t.task&&pendingDelivery(e))?.waiting_reason,quota_block:t.quota_block})),
      queue:queue.map(e=>({task:e.task,pane_id:e.recipient.pane,recipient_locator:e.recipient_locator,turn:e.turn,state:e.state,perm:e.perm,
        waiting_reason:e.waiting_reason,note:e.note}))};
    const visibleRecipients=new Set([...projects.flatMap(p=>p.controllers),...managed_panes.map(p=>p.pane_id),...unmanaged_live_agents.map(p=>p.pane_id)]);
    return {route:r,herdr,managed_panes,unmanaged_live_agents,observed_sessions,projects,controller_views,roles:rolesWithMatches,
      global_roles:readGlobalRoles(),project_filter:filter,current_project,
      tasks:projectedTasks,
      ...counts,
      queue,scheduled_retries:this.db.plans(!!includeHistory).filter(scopedHistory),
      paused_recipients:this.db.pausedPanes(r).filter(p=>!filter||visibleRecipients.has(p)),
      ...(opts.includeAudit?{audit:this.db.logs().filter(e=>!e.task||scopedHistory(e)).map(e=>this.work.auditEntry(r,e))}:{})};
  }
}

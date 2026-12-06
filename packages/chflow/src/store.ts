import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { roleMaxSessions, roleSessions } from './projects.js';
import type { Delivery, ManagedPane, Project, ProjectOverrideMeta, ProjectOverrideRecord, Role, RoleSession, Route, Task } from './types.js';
import { pendingDeliveryStates, routeKey, terminal } from './types.js';

const deliveryStates='('+[...pendingDeliveryStates,'delivering'].map(state=>"'"+state+"'").join(',')+')';
const pendingEvents='state IN '+deliveryStates;
const retentionAge=7*86400_000;
const retentionCount=200;
interface RetentionOpts {
  maxAgeMs?:number;
  keepRecent?:number;
  projectTasks?:Set<string>;
  dryRun?:boolean;
  now?:number;
}
interface HistoryRow { id:string|number; task:string|null; at:number }
function expired(rows:HistoryRow[],opts:RetentionOpts,defaultKeep=retentionCount){
  const {maxAgeMs=retentionAge,keepRecent=defaultKeep,projectTasks,now=Date.now()}=opts;
  const cutoff=now-maxAgeMs;
  const scoped=projectTasks?rows.filter(row=>row.task!==null&&projectTasks.has(row.task)):rows;
  return scoped.filter((row,index)=>maxAgeMs===0||index>=keepRecent||row.at<cutoff);
}
export class Store {
  private db: DatabaseSync;
  private transactionChanges: number|undefined;
  private writeCount=0;
  private checkpointEvery=Math.max(10,Number(process.env.CHFLOW_WAL_CHECKPOINT_TXNS||200)||200);
  constructor(root: string, private onChange: (count: number)=>void) {
    this.db=new DatabaseSync(join(root,'state.sqlite3'));
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS tasks (task TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries (event_id TEXT PRIMARY KEY, task TEXT NOT NULL, attempt TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(state);
      CREATE INDEX IF NOT EXISTS deliveries_task ON deliveries(task,attempt);
      CREATE TABLE IF NOT EXISTS paused_recipients (route TEXT NOT NULL, pane TEXT NOT NULL, PRIMARY KEY (route, pane));
      CREATE TABLE IF NOT EXISTS scheduled_retries (task TEXT PRIMARY KEY, attempt TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS panes (route TEXT NOT NULL, pane TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (route,pane));
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_overrides (route TEXT NOT NULL, pane TEXT NOT NULL, terminal TEXT NOT NULL, project TEXT NOT NULL, meta TEXT, PRIMARY KEY (route,pane));
      CREATE TABLE IF NOT EXISTS roles (project TEXT NOT NULL, role TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (project,role));
      CREATE TABLE IF NOT EXISTS audit (at INTEGER NOT NULL, task TEXT, event TEXT NOT NULL, detail TEXT);
    `);
    const cols=this.db.prepare('PRAGMA table_info(project_overrides)').all() as Array<{name?:string}>;
    if(!cols.some(c=>c.name==='meta'))this.db.exec('ALTER TABLE project_overrides ADD COLUMN meta TEXT');
  }
  transaction<T>(fn:()=>T):T {
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionChanges=0;
    const writeCount=this.writeCount;
    let value:T;
    try { value=fn(); this.db.exec('COMMIT'); }
    catch(e) { this.transactionChanges=0; this.writeCount=writeCount; this.db.exec('ROLLBACK'); throw e; }
    finally {
      const changes=this.transactionChanges;
      this.transactionChanges=undefined;
      if(changes){this.maybeCheckpoint();this.onChange(changes);}
    }
    return value;
  }
  private changed({changes}:{changes:number|bigint}) {
    if(!changes) return;
    this.writeCount++;
    if(this.transactionChanges===undefined){
      this.maybeCheckpoint();
      this.onChange(Number(changes));
    }else this.transactionChanges+=Number(changes);
  }
  private maybeCheckpoint(){
    if(this.writeCount<this.checkpointEvery)return;
    this.writeCount=0;
    this.checkpoint();
  }
  checkpoint(mode:'PASSIVE'|'TRUNCATE'='TRUNCATE'):boolean {
    try{
      const result=this.db.prepare(mode==='PASSIVE'?'PRAGMA wal_checkpoint(PASSIVE)':'PRAGMA wal_checkpoint(TRUNCATE)').get();
      const complete=result?.busy===0&&result.log===result.checkpointed;
      if(complete)this.writeCount=0;
      return complete;
    }catch{return false;}
  }
  vacuum():void {
    this.checkpoint();
    this.db.exec('VACUUM');
    this.checkpoint();
  }
  private atomic<T>(fn:()=>T):T {
    return this.transactionChanges===undefined?this.transaction(fn):fn();
  }
  private decode<T>(row: Record<string, unknown>|undefined):T|undefined { return row ? JSON.parse(String(row.data)) : undefined; }
  task(id: string) {return this.decode<Task>(this.db.prepare('SELECT data FROM tasks WHERE task=?').get(id));}
  tasks() {return this.db.prepare('SELECT data FROM tasks ORDER BY rowid DESC').all().map(r=>this.decode<Task>(r)!);}
  save(task: Task) {this.changed(this.db.prepare('INSERT INTO tasks VALUES(?,?) ON CONFLICT(task) DO UPDATE SET data=excluded.data WHERE tasks.data<>excluded.data').run(task.task,JSON.stringify(task)));}
  delivery(e: Delivery) {this.changed(this.db.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?) ON CONFLICT(event_id) DO UPDATE SET state=excluded.state,data=excluded.data WHERE deliveries.data<>excluded.data').run(e.event_id,e.task,e.attempt,e.state,JSON.stringify(e)));}
  events(all=false,task?:string) {
    const where=task ? ` WHERE task=?${all?'':` AND ${pendingEvents}`}` : all?'':` WHERE ${pendingEvents}`;
    const q=this.db.prepare('SELECT data FROM deliveries'+where+' ORDER BY rowid');
    return (task?q.all(task):q.all()).map(r=>this.decode<Delivery>(r)!);
  }
  event(id:string) {return this.decode<Delivery>(this.db.prepare('SELECT data FROM deliveries WHERE event_id=?').get(id));}
  setPaused(route:Route,pane:string,paused:boolean) {
    const sql=paused?'INSERT OR IGNORE INTO paused_recipients VALUES(?,?)':'DELETE FROM paused_recipients WHERE route=? AND pane=?';
    this.changed(this.db.prepare(sql).run(routeKey(route),pane));
  }
  isPaused(route:Route,pane:string) {
    return !!this.db.prepare('SELECT 1 FROM paused_recipients WHERE route=? AND pane=?').get(routeKey(route),pane);
  }
  pausedPanes(route:Route) {
    return this.db.prepare('SELECT pane FROM paused_recipients WHERE route=? ORDER BY pane').all(routeKey(route)).map(row=>String(row.pane));
  }
  schedule(t: Task, at: number) {
    this.changed(this.db.prepare("INSERT INTO scheduled_retries VALUES(?,?,?,'pending') ON CONFLICT(task) DO UPDATE SET attempt=excluded.attempt,at=excluded.at,state='pending'").run(t.task,t.attempt,at));
  }
  scheduleState(t:Task, state:string) {this.changed(this.db.prepare("UPDATE scheduled_retries SET state=? WHERE task=? AND attempt=? AND state IN ('pending','running') AND state<>?").run(state,t.task,t.attempt,state));}
  plans(all=false) {return this.db.prepare('SELECT * FROM scheduled_retries'+(all?'':" WHERE state IN ('pending','running')")+' ORDER BY at').all();}
  pane(route:Route,pane:string) {return this.decode<ManagedPane>(this.db.prepare('SELECT data FROM panes WHERE route=? AND pane=?').get(routeKey(route),pane));}
  panes() {return this.db.prepare('SELECT data FROM panes ORDER BY rowid').all().map(r=>this.decode<ManagedPane>(r)!);}
  savePane(p:ManagedPane) {
    const {pane_id,terminal_id,name,agent:kind,cwd,foreground_cwd,agent_session,workspace_id,tab_id,revision,state_change_seq,agent_status}=p.agent;
    this.changed(this.db.prepare('INSERT INTO panes VALUES(?,?,?) ON CONFLICT(route,pane) DO UPDATE SET data=excluded.data WHERE panes.data<>excluded.data').run(routeKey(p.route),pane_id,JSON.stringify({...p,agent:{pane_id,terminal_id,name,agent:kind,cwd,foreground_cwd,agent_session,workspace_id,tab_id,revision,state_change_seq,agent_status}})));
  }
  removePane(p:ManagedPane) {
    this.changed(this.db.prepare('DELETE FROM panes WHERE route=? AND pane=?').run(routeKey(p.route),p.agent.pane_id));
  }
  project(id:string) {return this.decode<Project>(this.db.prepare('SELECT data FROM projects WHERE id=?').get(id));}
  projects() {return this.db.prepare('SELECT data FROM projects ORDER BY id').all().map(row=>this.decode<Project>(row)!);}
  saveProject(p:Project) {
    this.changed(this.db.prepare('INSERT INTO projects VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE projects.data<>excluded.data').run(p.project_id,JSON.stringify(p)));
  }
  removeProject(id:string):boolean {
    const result=this.db.prepare('DELETE FROM projects WHERE id=?').run(id);
    this.changed(result);
    return result.changes>0;
  }
  mergeProject(oldId:string,newId:string):boolean {
    if(oldId===newId)return false;
    return this.atomic(()=>{
      const roles=this.roles().filter(r=>r.project_id===oldId);
      const merged:Role[]=[];
      const movedSlots:{role:string;from:RoleSession;to:number}[]=[];
      const paneAliases:{route:Route;pane:string;terminal:string;alias:string}[]=[];
      for(const source of roles){
        const dest=this.role(newId,source.role);
        if(!dest){merged.push({...source,project_id:newId});continue;}
        if(source.binding_mode==='unbound')continue;
        if(dest.binding_mode==='unbound'){
          const {binding_mode,pane_id,terminal_id,route,launch,controller,launch_cwd,sessions}=source;
          merged.push({...dest,binding_mode,pane_id,terminal_id,route,launch,controller,launch_cwd,sessions});
          continue;
        }
        const max=roleMaxSessions(dest);
        if(max<=1||dest.binding_mode!=='pane'||source.binding_mode!=='pane')return false;
        const sessions=[...roleSessions(dest)];
        const incoming=roleSessions(source);
        if(!sessions.length||!incoming.length)return false;
        for(const from of incoming){
          const existing=sessions.find(s=>routeKey(s.route)===routeKey(from.route)&&s.pane_id===from.pane_id);
          if(existing&&existing.terminal_id!==from.terminal_id)return false;
          if(!existing&&sessions.length>=max)return false;
          let slot=existing?.slot??from.slot;
          if(!existing){
            if(sessions.some(s=>s.slot===slot)){
              slot=1;
              while(sessions.some(s=>s.slot===slot))slot++;
            }
            const alias=dest.role+'#'+slot;
            sessions.push({...from,slot,alias});
            paneAliases.push({route:from.route,pane:from.pane_id,terminal:from.terminal_id,alias});
          }
          if(from.slot!==slot)movedSlots.push({role:source.role,from,to:slot});
        }
        sessions.sort((a,b)=>a.slot-b.slot);
        const normalized=sessions.map(s=>{
          const alias=dest.role+'#'+s.slot;
          if(s.alias!==alias)paneAliases.push({route:s.route,pane:s.pane_id,terminal:s.terminal_id,alias});
          return {...s,alias};
        });
        const {pane_id,terminal_id,route,launch,controller}=normalized[0];
        merged.push({...dest,pane_id,terminal_id,route,launch,controller,sessions:normalized});
      }
      if(movedSlots.length)for(const t of this.tasks()){
        if(t.project_id!==oldId)continue;
        const move=movedSlots.find(({role,from})=>role===t.role&&from.pane_id===t.pane&&
          from.terminal_id===t.terminal&&routeKey(from.route)===routeKey(t.route));
        if(move)this.save({...t,slot:move.to});
      }
      for(const table of ['tasks','panes','deliveries']){
        this.changed(this.db.prepare(
          "UPDATE "+table+" SET data=json_set(data,'$.project_id',?) WHERE json_extract(data,'$.project_id')=?"
        ).run(newId,oldId));
      }
      for(const update of paneAliases){
        const pane=this.pane(update.route,update.pane);
        if(pane&&pane.agent.terminal_id===update.terminal)this.savePane({...pane,alias:update.alias,project_id:newId});
      }
      this.changed(this.db.prepare('UPDATE project_overrides SET project=? WHERE project=?').run(newId,oldId));
      for(const role of merged)this.saveRole(role);
      this.changed(this.db.prepare('DELETE FROM roles WHERE project=?').run(oldId));
      this.removeProject(oldId);
      return true;
    });
  }
  private decodeOverride(row:Record<string,unknown>):ProjectOverrideRecord {
    const meta=typeof row.meta==='string'&&row.meta?JSON.parse(row.meta) as ProjectOverrideMeta:{};
    return {pane:String(row.pane),terminal:String(row.terminal),project:String(row.project),...meta};
  }
  projectOverride(route:Route,pane:string,terminal:string) {
    return this.db.prepare('SELECT project FROM project_overrides WHERE route=? AND pane=? AND terminal=?')
      .get(routeKey(route),pane,terminal)?.project as string|undefined;
  }
  projectOverrideRecord(route:Route,pane:string,terminal:string) {
    const row=this.db.prepare('SELECT pane,terminal,project,meta FROM project_overrides WHERE route=? AND pane=? AND terminal=?')
      .get(routeKey(route),pane,terminal) as Record<string,unknown>|undefined;
    return row?this.decodeOverride(row):undefined;
  }
  projectOverrides(route:Route) {
    return (this.db.prepare('SELECT pane,terminal,project,meta FROM project_overrides WHERE route=?').all(routeKey(route)) as Array<Record<string,unknown>>)
      .map(row=>this.decodeOverride(row));
  }
  assignProject(route:Route,pane:string,terminal:string,project:string,meta?:ProjectOverrideMeta) {
    const encoded=meta?JSON.stringify({kind:meta.kind,session:meta.session??null,cwd:meta.cwd}):null;
    this.changed(this.db.prepare('INSERT INTO project_overrides VALUES(?,?,?,?,?) ON CONFLICT(route,pane) DO UPDATE SET terminal=excluded.terminal,project=excluded.project,meta=excluded.meta WHERE project_overrides.terminal<>excluded.terminal OR project_overrides.project<>excluded.project OR COALESCE(project_overrides.meta,\'\')<>COALESCE(excluded.meta,\'\')')
      .run(routeKey(route),pane,terminal,project,encoded));
  }
  clearProjectOverride(route:Route,pane:string) {
    this.changed(this.db.prepare('DELETE FROM project_overrides WHERE route=? AND pane=?').run(routeKey(route),pane));
  }
  role(project:string,name:string) {
    return this.decode<Role>(this.db.prepare('SELECT data FROM roles WHERE project=? AND role=?').get(project,name));
  }
  roles() {
    return this.db.prepare('SELECT data FROM roles ORDER BY project,role').all().map(row=>this.decode<Role>(row)!);
  }
  saveRole(r:Role) {
    this.changed(this.db.prepare('INSERT INTO roles VALUES(?,?,?) ON CONFLICT(project,role) DO UPDATE SET data=excluded.data WHERE roles.data<>excluded.data')
      .run(r.project_id,r.role,JSON.stringify(r)));
  }
  removeRole(r:Role) {
    this.changed(this.db.prepare('DELETE FROM roles WHERE project=? AND role=?').run(r.project_id,r.role));
  }
  protectedTaskIds(automatic=false,now=Date.now()):Set<string> {
    const ids=new Set(this.db.prepare('SELECT DISTINCT task FROM deliveries WHERE '+pendingEvents).all().map(row=>String(row.task)));
    const tasks=this.tasks(),byId=new Map(tasks.map(t=>[t.task,t]));
    for(const t of tasks){
      if(!terminal(t.state)||automatic&&(!t.finished||t.launch?.kind==='agy'&&t.state==='failed'&&t.reason==='settled_no_reply'&&
        now-(t.settledAt??t.activityAt??t.startedAt)<86400_000))ids.add(t.task);
    }
    const queue=[...ids],visited=new Set<string>();
    while(queue.length){
      const id=queue.pop()!;
      if(visited.has(id))continue;
      visited.add(id);
      const parent=byId.get(id)?.parent_task;
      if(parent&&!ids.has(parent)){ids.add(parent);queue.push(parent);}
    }
    return ids;
  }
  private deleteTasks(ids:string[]){
    if(!ids.length)return;
    const removeTask=this.db.prepare('DELETE FROM tasks WHERE task=?');
    const removePlan=this.db.prepare('DELETE FROM scheduled_retries WHERE task=?');
    this.atomic(()=>{
      for(const id of ids){
        this.changed(removeTask.run(id));
        this.changed(removePlan.run(id));
      }
    });
  }
  pruneTasks(tasks:Task[],dryRun=false):number {
    const protectedIds=this.protectedTaskIds();
    const ids=tasks.filter(t=>terminal(t.state)&&!protectedIds.has(t.task)).map(t=>t.task);
    if(!dryRun)this.deleteTasks(ids);
    return ids.length;
  }
  pruneTasksRetention(opts:Omit<RetentionOpts,'projectTasks'>={}):number {
    const protectedIds=this.protectedTaskIds(true,opts.now);
    const rows=this.tasks().filter(t=>terminal(t.state)&&!protectedIds.has(t.task))
      .map(t=>({id:t.task,task:t.task,at:t.settledAt??t.activityAt??t.startedAt}))
      .sort((a,b)=>b.at-a.at);
    const ids=expired(rows,opts).map(row=>String(row.id));
    if(!opts.dryRun)this.deleteTasks(ids);
    return ids.length;
  }
  private pruneHistory(select:string,remove:string,opts:RetentionOpts,defaultKeep=retentionCount){
    const rows=expired(this.db.prepare(select).all() as unknown as HistoryRow[],opts,defaultKeep);
    if(!opts.dryRun&&rows.length){
      const del=this.db.prepare(remove);
      this.atomic(()=>{for(const row of rows)this.changed(del.run(row.id));});
    }
    return rows.length;
  }
  pruneDeliveries(opts:RetentionOpts={}):number {
    return this.pruneHistory(
      "SELECT event_id AS id,task,json_extract(data,'$.created') AS at FROM deliveries WHERE state NOT IN "+deliveryStates+" ORDER BY rowid DESC",
      'DELETE FROM deliveries WHERE event_id=?',opts);
  }
  pruneRetries(opts:RetentionOpts={}):number {
    return this.pruneHistory(
      "SELECT task AS id,task,at FROM scheduled_retries WHERE state NOT IN ('pending','running') ORDER BY at DESC,rowid DESC",
      'DELETE FROM scheduled_retries WHERE task=?',opts);
  }
  pruneAudit(opts:RetentionOpts={}):number {
    return this.pruneHistory('SELECT rowid AS id,task,at FROM audit ORDER BY rowid DESC','DELETE FROM audit WHERE rowid=?',opts,500);
  }
  pruneProjects(ids:string[],dryRun=false):number {
    const selected=new Set(ids);
    if(!selected.size)return 0;
    if(dryRun){
      const exists=this.db.prepare('SELECT 1 FROM projects WHERE id=?');
      return [...selected].filter(id=>exists.get(id)).length;
    }
    return this.atomic(()=>{
      let count=0;
      for(const id of selected)if(this.removeProject(id))count++;
      return count;
    });
  }
  runRetention(now=Date.now()):{tasks:number;deliveries:number;retries:number;audit:number} {
    const opts={now,keepRecent:retentionCount};
    const counts=this.atomic(()=>({
      deliveries:this.pruneDeliveries(opts),
      retries:this.pruneRetries(opts),
      tasks:this.pruneTasksRetention(opts),
      audit:this.pruneAudit(opts),
    }));
    this.checkpoint();
    return counts;
  }
  audit(task:string|null,event:string,detail?:string) {this.changed(this.db.prepare('INSERT INTO audit VALUES(?,?,?,?)').run(Date.now(),task,event,detail??null));}
  logs(task?:string,limit=100) {
    const bounded=Number.isNaN(limit)?100:Math.max(1,Math.min(1000,Math.trunc(limit)));
    const q=this.db.prepare('SELECT rowid AS id, * FROM audit'+(task?' WHERE task=?':'')+' ORDER BY rowid DESC LIMIT ?');
    return task?q.all(task,bounded):q.all(bounded);
  }
  close() {this.checkpoint();this.db.close();}
}

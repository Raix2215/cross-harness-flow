import { createInterface } from 'node:readline';
import { acceptsTarget, allowsExtra, commandOptions, flag, invocation, optionsFor, requiresTarget } from './commands.js';
import { context, MAX_LINE, openPeer, requestTimeout } from './ipc.js';
import { kinds, perms, workspaceModes, PROTOCOL, VERSION, json, type Opts } from './types.js';

const versions=['2025-06-18','2025-03-26','2024-11-05'];
const descriptions:Record<string,string>={start:'Start a Herdr agent.',adopt:'Register a live agent.',handoff:'Transfer control and receipts.',switch:'Change native settings.',send:'Dispatch a task.',reply:'Submit a task receipt.',wait:'Wait for task state.',watch:'Check task monitoring.',run:'Run a headless worker.',respond:'Answer a blocked prompt.',inspect:'Read task state.',resume:'Continue a session.',retry:'Retry or switch channels.',finish:'Confirm a result.',cancel:'Cancel a task.',list:'List tasks and panes.',health:'Check daemon and agents.',inbox:'List waiting receipts.',flush:'Consume waiting receipts.',role:'Manage project role slots.'};
const numeric=new Set(['timeout','lines','max_retries','max_sessions','slot']);
const hidden=new Set(['name','brief_file','file','stdin','force','auto_restart','as_controller','include_audit','all_projects',
  'recent','dry_run','vacuum','replace','cascade','cascade_cancel','base','worktree_path','readonly','retry_backoff',
  'focus','label','watch','reconcile']);
function fields(method:string){
  const nativeOptions=method==='start'||method==='role';
  return Object.fromEntries(optionsFor(method)!.split(' ').filter(n=>n&&!hidden.has(n)).map(n=>[n,
    n==='kind'?{enum:method==='run'?kinds.slice(0,3):kinds}:n==='perm'&&nativeOptions?{enum:perms}:n==='workspace_mode'&&nativeOptions?{enum:workspaceModes}:n==='transport'?{enum:['exec','print','rpc']}:n==='key'?{type:'array',items:{type:'string'}}:flag(n,method)?{type:'boolean'}:numeric.has(n)?{type:'number'}:{type:'string'}]));
}
const requiredOptions:Record<string,string[]>={role:['action'],start:['kind'],send:['brief'],run:['kind','brief'],handoff:['to'],respond:['expect_visible']};
function tool(method:string,replyOnly=false){
  const f=fields(method);
  if(replyOnly)delete f.out;
  if(method==='role'){
    f.action={enum:['list','set','bind','start','unbind','remove']};
    f.role={type:'string'};
  }
  if(acceptsTarget(method))f.target={type:'string'};
  if(allowsExtra(method))Object.assign(f,{extra:{type:'array',items:{type:'string'}}});
  const required=[...(requiresTarget(method)?['target']:[]),...(requiredOptions[method]??[])];
  if(replyOnly)required.push('attempt');
  return {name:'flow_'+method,description:descriptions[method],inputSchema:{type:'object',properties:f,required:required.length?required:undefined,additionalProperties:false}};
}
type Rpc={id?:string|number|null;jsonrpc?:string;method?:string;params?:any};
const rpcError=(id:Rpc['id'],code:number,message:string)=>({jsonrpc:'2.0',id:id??null,error:{code,message}});
const record=(o:unknown):o is Record<string,unknown>=>!!o&&typeof o==='object'&&!Array.isArray(o);
export async function mcp(args:string[]){
  const allow=!args.includes('--no-respond')&&process.env.CHFLOW_MCP_DISABLE_RESPOND!=='1'&&(args.includes('--enable-respond')||process.env.CHFLOW_MCP_ENABLE_RESPOND==='1');
  const replyOnly=args.includes('--reply-only');
  const methods=replyOnly?['reply']:[...Object.keys(commandOptions).filter(k=>allow||k!=='respond'),'role'];
  const tools=methods.map(method=>tool(method,replyOnly)),ctx=context();
  const peer=(await openPeer())!;
  await peer.call('mcp.attach',{protocol:PROTOCOL});
  const calls=new Map<Rpc['id'],AbortController>();
  let ended=false;
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  const close=()=>{
    ended=true;
    for(const c of calls.values())c.abort();
    peer.close();
    lines.close();
  };
  async function request(msg:Rpc){
    if(!msg||msg.jsonrpc!=='2.0'||typeof msg.method!=='string')return rpcError(msg?.id,-32600,'Invalid Request');
    const {id,method,params}=msg;
    if(id===undefined){if(method==='notifications/cancelled')calls.get(params?.requestId)?.abort();return;}
    const result=(value:unknown)=>({jsonrpc:'2.0',id,result:value});
    if(method==='initialize')return result({protocolVersion:versions.includes(params?.protocolVersion)?params.protocolVersion:versions[0],capabilities:{tools:{}},serverInfo:{name:'chflow',version:VERSION}});
    if(method==='ping')return result({});
    if(method==='tools/list')return result({tools});
    if(method!=='tools/call')return rpcError(id,-32601,'Method not found');
    const name=params?.name, command=typeof name==='string'&&name.startsWith('flow_')?name.slice(5):'';
    if(!methods.includes(command)||calls.has(id))return rpcError(id,-32602,'Unknown tool or duplicate request ID');
    if(replyOnly&&!ctx.caller)
      return rpcError(id,-32602,'Reply requires the Herdr worker pane.');
    const a=params?.arguments??{};
    if(!record(a))return rpcError(id,-32602,'Expected an arguments object');
    const {target,extra,...opts}=a;
    if(replyOnly&&(typeof opts.attempt!=='string'||!/^(?:[a-f0-9]{12}|[a-f0-9]{32})$/.test(opts.attempt)))
      return rpcError(id,-32602,'Pass the active attempt ID.');
    const def=tools.find(x=>x.name===name)!.inputSchema;
    if(def.required?.some(k=>!Object.hasOwn(a,k))||Object.keys(a).some(k=>!Object.hasOwn(def.properties,k))||Object.entries(a).some(([k,v])=>{
      const p=def.properties[k];
      return p.enum?!p.enum.includes(v as never):p.type==='array'?!Array.isArray(v)||v.some((x:unknown)=>typeof x!=='string'):typeof v!==p.type;
    }))return rpcError(id,-32602,'Tool arguments do not match the declared schema');
    const controller=new AbortController();calls.set(id,controller);
    try{
      const {action,role,...roleOpts}=opts;
      const method=command==='role'?'role.'+action:command;
      const inv=await invocation(method,ctx,(command==='role'?role:target) as string|undefined,
        (command==='role'?roleOpts:opts) as Opts,extra as string[]|undefined);
      const r=await peer.call(replyOnly?'reply.worker':method,inv,requestTimeout(method,inv.opts),controller.signal);
      return result({content:[{type:'text',text:JSON.stringify(r.data??r.error)}],isError:!!r.error,structuredContent:{...r,id:undefined}});
    }catch{return rpcError(id,-32602,'Invalid or cancelled tool operation');}
    finally{calls.delete(id);}
  }
  const send=(v:unknown)=>{if(v!==undefined&&!ended)process.stdout.write(JSON.stringify(v)+'\n');};
  lines.on('line',line=>{
    if(Buffer.byteLength(line)>MAX_LINE)return send(rpcError(null,-32700,'Request too large'));
    const msg=json(line);
    if(msg===undefined)return send(rpcError(null,-32700,'Parse error'));
    if(Array.isArray(msg)){
      if(!msg.length)return send(rpcError(null,-32600,'Invalid Request'));
      void Promise.all(msg.map(request)).then(rs=>{const out=rs.filter(v=>v!==undefined);if(out.length)send(out);});
    }else void request(msg).then(send);
  });
  process.stdout.on('error',close);
  await new Promise<void>(ok=>lines.once('close',()=>{close();ok();}));
}

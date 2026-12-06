export const DAG_JS = String.raw`
const LANE_HEADER_CLEARANCE = 78;
const LANE_PAD_X = 24;
const LANE_PAD_BOTTOM = 24;
const POOL_HEAD=56;
const columnX=depth=>depth===0?24:depth===1?476:936+(depth-2)*430;

function poolBounds(group){
  const x=Math.min(...group.members.map(n=>n.x))-10;
  const y=Math.min(...group.members.map(n=>n.y))-POOL_HEAD;
  return {x,y,w:Math.max(...group.members.map(n=>n.x+n.w))+10-x,h:Math.max(...group.members.map(n=>n.y+n.h))+10-y};
}
function updatePoolBounds(lane){
  for (const group of lane.groups) Object.assign(group,poolBounds(group));
}
function nodeWidth(w){return w.slot?320:332;}


function computeLaneBounds(lane, laneNodes){
  updatePoolBounds(lane);
  const custom = state.dag.laneSizes[lane.id];
  const minW = Math.max(lane.defaultW, custom?.w || 0);
  const minH = Math.max(lane.defaultH, custom?.h || 0);
  let maxRight = lane.x + minW;
  let maxBottom = lane.y + minH;
  for (const n of laneNodes){
    if (n.x + n.w + LANE_PAD_X > maxRight) maxRight = n.x + n.w + LANE_PAD_X;
    maxBottom = Math.max(maxBottom,n.y+n.h+LANE_PAD_BOTTOM+lane.observedHeight);
  }
  for (const group of lane.groups){
    maxRight=Math.max(maxRight,group.x+group.w+LANE_PAD_X);
    maxBottom=Math.max(maxBottom,group.y+group.h+LANE_PAD_BOTTOM+lane.observedHeight);
  }
  lane.w = Math.round(maxRight - lane.x);
  lane.h = Math.round(maxBottom - lane.y);
}

function workerGraph(workers){
  const byTask=new Map(),byPane=new Map(),parents=new Map(),depths=new Map();
  for (const worker of workers){
    for (const task of worker.linkedTasks || []) byTask.set(task.task,worker.nodeId);
    const route=worker.role?.route || worker.pane?.route || worker.task?.route;
    const panes=worker.slot?[worker.slot]:worker.sessions?.length?worker.sessions:[{pane_id:worker.paneId,terminal_id:worker.pane?.terminal_id || worker.task?.terminal,route}];
    for (const pane of panes){
      if (!pane.pane_id) continue;
      const entries=byPane.get(pane.pane_id) || [];
      entries.push({worker,pane});
      byPane.set(pane.pane_id,entries);
    }
  }
  for (const worker of workers){
    const tasks=worker.task?[worker.task,...(worker.linkedTasks || [])]:worker.linkedTasks || [];
    let parent=tasks.map(t=>byTask.get(t.parent_task)).find(id=>id&&id!==worker.nodeId);
    if (!parent && worker.controllerPane){
      const ref=worker.controller;
      parent=(byPane.get(worker.controllerPane) || []).find(({worker:other,pane})=>
        other!==worker&&(!ref?.terminal||!pane.terminal_id||ref.terminal===pane.terminal_id)&&
        (!ref?.route||!pane.route||sameUiRoute(ref.route,pane.route)))?.worker.nodeId;
    }
    if (parent) parents.set(worker.nodeId,parent);
  }
  const slots=new Set(workers.filter(w=>w.slot||w.poolAnchor).map(w=>w.nodeId));
  const depth=(id,visiting)=>{
    if (depths.has(id)) return depths.get(id);
    visiting.add(id);
    let parent=parents.get(id);
    if (visiting.has(parent)){parents.delete(id); parent=undefined;}
    const value=parent&&!slots.has(id)?depth(parent,visiting)+1:1;
    visiting.delete(id);
    depths.set(id,value);
    return value;
  };
  for (const worker of workers) depth(worker.nodeId,new Set());
  return {parents,depths};
}

function workerNodeHeight(w){
  if(w.slot)return w.quota||w.status==='blocked'?212:w.task?176:148;
  return w.quota?224:w.status==='blocked'?210:w.task?198:w.status==='unbound'?154:162;
}

function computeDagLayout(measured=new Map()){
  const lanes=[],nodes=[],edges=[];
  let cursorY=18;
  for(const project of visibleProjects()){
    const pid=project.project_id;
    const roles=buildProjectWorkers(pid);
    const ctrls=buildProjectControllers(project,roles);
    const observedCount=observedSessions(pid).length;
    const observedHeight=observedCount?(state.observedOpen.has(pid)?176:44):0;
    if(!roles.length&&!ctrls.length&&!observedCount)continue;
    const rank=new Map(ctrls.map((c,i)=>[c.paneId,i]));
    const localController=w=>!w.controller?.route||!getSnap().route||sameUiRoute(w.controller.route,getSnap().route);
    const ctrlRank=w=>localController(w)?(rank.get(w.controllerPane)??99):99;
    const unitRank=u=>{
      const ranks=u.workers.map(ctrlRank).filter(r=>r<99);
      return ranks.length?ranks.reduce((sum,r)=>sum+r,0)/ranks.length:99;
    };
    const units=roles.map(w=>{
      if(!isRolePool(w))return {workers:[w]};
      const slots=(w.sessions||[]).map(s=>slotWorker(w,s)).sort((a,b)=>ctrlRank(a)-ctrlRank(b)||a.slot.slot-b.slot.slot);
      return {pool:w,workers:slots.length?slots:[{...w,poolAnchor:true}]};
    }).sort((a,b)=>unitRank(a)-unitRank(b)||Math.min(...a.workers.map(ctrlRank))-Math.min(...b.workers.map(ctrlRank)));
    const workers=units.flatMap(unit=>unit.workers);
    const {parents,depths}=workerGraph(workers);

    const maxDepth=Math.max(1,...depths.values());
    const fallbackX=columnX(maxDepth)+420;
    const hasFallback=workers.some(w=>['retrying','scheduled_retry'].includes(w.status)&&w.task?.fallback?.length);
    const laneOff=state.dag.laneOffsets[pid]||{dx:0,dy:0};
    const baseX=20,baseY=cursorY,x=baseX+laneOff.dx,y=baseY+laneOff.dy;
    const groups=[],laneNodes=[],workerNodes=new Map();
    const place=(w,d,top,indent=0)=>{
      const h=Math.max(workerNodeHeight(w),measured.get(w.nodeId)||0);
      const off=state.dag.offsets[w.nodeId]||{dx:0,dy:0};
      const baseRelX=columnX(d)+indent;
      const n={kind:'worker',id:w.nodeId,laneId:pid,depth:d,data:w,h,w:nodeWidth(w),baseRelX,baseRelY:top,
        x:Math.max(x+20,x+baseRelX+off.dx),y:Math.max(y+LANE_HEADER_CLEARANCE,y+top+off.dy)};
      workerNodes.set(n.id,n);
      laneNodes.push(n);
      return n;
    };
    let nextL1=84;
    for(const unit of units){
      const direct=unit.workers.filter(w=>depths.get(w.nodeId)===1);
      if(!direct.length)continue;
      if(unit.pool){
        let top=nextL1+POOL_HEAD;
        const members=direct.map(w=>{
          const n=place(w,1,top,12);
          top+=n.h+12;
          return n;
        });
        groups.push({id:'pool:'+pid+':'+unit.pool.role.role,role:unit.pool.role,worker:unit.pool,members});
        nextL1=top+12;
      } else nextL1+=place(direct[0],1,nextL1).h+16;
    }
    for(let d=2;d<=maxDepth;d++){
      let top=84;
      const nested=workers.filter(w=>depths.get(w.nodeId)===d).sort((a,b)=>
        (workerNodes.get(parents.get(a.nodeId))?.y??y)-(workerNodes.get(parents.get(b.nodeId))?.y??y));
      for(const w of nested){
        const parent=workerNodes.get(parents.get(w.nodeId));
        top=Math.max(top,parent?parent.baseRelY:84);
        top+=place(w,d,top).h+16;
      }
    }

    const ctlNodes=new Map();
    let ctrlBottom=84;
    for(const c of ctrls){
      const owned=[...workerNodes.values()].filter(n=>!parents.has(n.id)&&localController(n.data)&&n.data.controllerPane===c.paneId);
      const h=Math.max(152,measured.get(c.nodeId)||0);
      const centers=owned.map(n=>n.y-y+n.h/2);
      const top=Math.max(ctrlBottom,centers.length?(Math.min(...centers)+Math.max(...centers)-h)/2:84);
      ctrlBottom=top+h+16;
      const off=state.dag.offsets[c.nodeId]||{dx:0,dy:0};
      const n={kind:'ctrl',id:c.nodeId,laneId:pid,data:c,w:308,h,baseRelX:columnX(0),baseRelY:top,
        x:Math.max(x+20,x+columnX(0)+off.dx),y:Math.max(y+LANE_HEADER_CLEARANCE,y+top+off.dy)};
      laneNodes.push(n);
      ctlNodes.set(c.paneId,n.id);
    }

    let fallbackTop=84;
    const outgoing=new Map();
    for(const n of [...workerNodes.values()].sort((a,b)=>a.y-b.y)){
      const w=n.data;
      const source=parents.get(n.id)||(localController(w)?ctlNodes.get(w.controllerPane):undefined);
      if(source){
        const cls=w.status==='blocked'?'blocked':w.status==='working'?'working':(['retrying','scheduled_retry'].includes(w.status)?'retry':'idle');
        const perm=w.perm==='auto-workspace'?'auto-ws':w.perm;
        const i=outgoing.get(source)||0;
        outgoing.set(source,i+1);
        edges.push({id:source+'->'+n.id,from:source,to:n.id,cls,t:0.40+(i%3)*0.10,
          label:(w.slot?'#'+w.slot.slot+' · ':'')+perm+(w.task?.turn?' · '+w.task.turn:'')});
      }
      if(!['retrying','scheduled_retry'].includes(w.status)||!w.task?.fallback?.length)continue;
      const id='fb:'+n.id,off=state.dag.offsets[id]||{dx:0,dy:0};
      const chain=w.task.fallback.map(f=>f.channel||harnessName(f.kind));
      const top=Math.max(fallbackTop,n.y-y+12),h=Math.max(124,measured.get(id)||0);
      fallbackTop=top+h+16;
      laneNodes.push({kind:'fallback',laneId:pid,id,workerId:w.drawerNodeId||w.nodeId,slot:w.slot?.slot,
        x:Math.max(x+20,x+fallbackX+off.dx),y:Math.max(y+LANE_HEADER_CLEARANCE,y+top+off.dy),w:252,h,baseRelX:fallbackX,baseRelY:top,
        data:{title:'回退 · '+chain[0],chain,retries:w.task.retries||1,eta:fmtEta(w.task.nextAt,getSnap().now)}});
      edges.push({id:n.id+'->'+id,from:n.id,to:id,cls:'fallback',label:'回退',t:0.58});
    }
    const defaultW=hasFallback?fallbackX+288:columnX(maxDepth)+372;
    const defaultH=Math.max(84,nextL1,ctrlBottom-16,fallbackTop-16)+24+observedHeight;
    const lane={id:pid,project,baseX,baseY,x,y,w:defaultW,h:defaultH,defaultW,defaultH,groups,hasFallback,fallbackX,
      nestedCols:Array.from({length:maxDepth-1},(_,i)=>({level:i+2,x:columnX(i+2)})),
      observedHeight,ctrlCount:ctrls.length,roleCount:roles.length};
    computeLaneBounds(lane,laneNodes);
    lanes.push(lane);
    nodes.push(...laneNodes.filter(n=>n.kind==='ctrl'),...laneNodes.filter(n=>n.kind!=='ctrl'));
    cursorY+=lane.h+22;
  }
  const maxRight=Math.max(...lanes.map(l=>l.x+l.w),960);
  const maxBottom=Math.max(...lanes.map(l=>l.y+l.h),cursorY);
  return { lanes, nodes, edges, totalH: Math.max(maxBottom + 28, 300), totalW: maxRight + 40 };
}

function buildEdgeGeometry(a,b,t=0.5){
  const y1=a.y+a.h/2,y2=b.y+b.h/2,u=1-t;
  if(b.x<a.x+a.w+8){
    const x1=a.x+a.w,x2=b.x+b.w,bow=Math.max(48,Math.min(96,Math.abs(y2-y1)*0.28+32));
    const cx1=Math.max(x1,x2)+bow,cx2=cx1;
    const mx=u*u*u*x1+3*u*u*t*cx1+3*u*t*t*cx2+t*t*t*x2;
    const my=(u*u*u+3*u*u*t)*y1+(3*u*t*t+t*t*t)*y2;
    return {x1,y1,x2,y2,mx,my,d:'M '+x1+' '+y1+' C '+cx1+' '+y1+', '+cx2+' '+y2+', '+x2+' '+y2};
  }
  const x1=a.x+a.w,x2=b.x;
  const d=Math.max(38,Math.abs(x2-x1)*0.43);
  const cx1=x1+d,cx2=x2-d;
  const mx=u*u*u*x1+3*u*u*t*cx1+3*u*t*t*cx2+t*t*t*x2;
  const my=(u*u*u+3*u*u*t)*y1+(3*u*t*t+t*t*t)*y2;
  return {x1,y1,x2,y2,mx,my,d:'M '+x1+' '+y1+' C '+cx1+' '+y1+', '+cx2+' '+y2+', '+x2+' '+y2};
}

function poolGroupMarkup(group){
  const {id,x,y,w,h,role,worker}=group;
  const owns=['pool-head-'+id,...group.members.map(n=>'dag-node-'+n.id)].join(' ');
  const capacity=role.max_sessions || role.sessions?.length || 1;
  const count=role.sessions?.length || 0;
  const strategy=({'idle-first':'空闲优先','least-context':'上下文最少','round-robin':'轮询'})[role.pool_strategy] || '空闲优先';
  return '<div class="dag-pool-group" data-pool-group="'+esc(id)+'" role="group" aria-label="槽位池 '+esc(role.role)+'" aria-owns="'+esc(owns)+'" style="left:'+x+'px;top:'+y+'px;width:'+w+'px;height:'+h+'px"></div>'+
    '<div class="dag-pool-head" id="pool-head-'+esc(id)+'" data-pool-head="'+esc(id)+'" role="button" tabindex="0" data-action="openWorker" data-id="'+esc(worker.nodeId)+'" style="left:'+x+'px;top:'+y+'px;width:'+w+'px">'+
    '<div class="dag-pool-title">'+ic('role','sm')+'<span>@'+esc(role.role)+'</span><span class="tag dag-pool-meta">'+count+'/'+capacity+' · '+esc(strategy)+'</span></div>'+
    (count<capacity&&role.binding_mode!=='headless'?'<button class="btn sm tonal" data-action="openSwap" data-add="1" data-role="'+esc(role.role)+'" data-proj="'+esc(role.project_id)+'">'+ic('plus','sm')+'加槽</button>':'')+'</div>';
}

function openDagNode(el){
  const n=state.lastLayout?.nodes.find(node=>node.id===el.dataset.nodeId);
  if(!n)return;
  if(n.kind==='ctrl')showDrawer({kind:'ctrl',nodeId:n.id},el);
  else if(n.kind==='fallback')showDrawer({kind:'worker',nodeId:n.workerId,slot:n.slot},el);
  else showDrawer({kind:'worker',nodeId:n.data.drawerNodeId||n.id,slot:n.data.slot?.slot},el);
}

function renderDagView(measured){
  const snap = getSnap();
  const layout = computeDagLayout(measured);
  state.lastLayout = layout;
  const nodeMap = new Map(layout.nodes.map(n => [n.id, n]));

  let svgPaths = '', edgeBadges = '';
  for (const e of layout.edges){
    const a = nodeMap.get(e.from), b = nodeMap.get(e.to);
    if (!a || !b) continue;
    const g = buildEdgeGeometry(a,b,e.t);
    const stroke = e.cls === 'blocked' ? 'var(--warn)' : e.cls === 'working' ? 'var(--accent)' : (e.cls === 'retry' || e.cls === 'fallback') ? 'var(--retry)' : 'var(--border-strong)';
    svgPaths += '<path class="edge-path ' + e.cls + '" data-edge-id="' + esc(e.id) + '" d="' + g.d + '"/>';
    svgPaths += '<circle data-edge-start="' + esc(e.id) + '" cx="' + g.x1 + '" cy="' + g.y1 + '" r="3.5" fill="var(--surface)" stroke="' + stroke + '" stroke-width="2"/>';
    svgPaths += '<circle data-edge-end="' + esc(e.id) + '" cx="' + g.x2 + '" cy="' + g.y2 + '" r="3.5" fill="' + stroke + '"/>';
    edgeBadges += '<div class="edge-badge ' + e.cls + '" data-edge-badge="' + esc(e.id) + '" style="left:' + g.mx + 'px;top:' + g.my + 'px">' + esc(e.label) + '</div>';
  }

  const lanesHtml = layout.lanes.map(l =>
    '<div class="dag-lane" data-lane-id="' + esc(l.id) + '" style="left:' + l.x + 'px;top:' + l.y + 'px;width:' + l.w + 'px;height:' + l.h + 'px">' +
      '<div class="dag-lane-head" data-lane-drag="' + esc(l.id) + '" title="按住拖动可移动整个项目容器">' +
        '<div class="dag-lane-title"><span class="dag-lane-grip">' + ic('grip','sm') + '</span>' + ic('folder') + '<span>' + esc(l.project.name) + '</span><span class="tag mono">' + esc(l.project.source === 'config' ? '已持久化' : (l.project.source || 'folder')) + '</span></div>' +
        '<div class="dag-lane-meta"><span>' + l.ctrlCount + ' 主控</span><span>·</span><span>' + l.roleCount + ' 角色/工位</span><span class="mono">' + esc(shortPath(l.project.root)) + '</span>' +
          (l.project.source !== 'config' && l.project.root ? '<button class="btn sm ghost" data-action="openPersistProject" data-proj="' + esc(l.project.project_id) + '" data-cwd="' + esc(l.project.root) + '" title="写入 .chflow/project.yaml 持久化项目归属与角色定义">持久化</button>' : '') +
        '</div>' +
      '</div>' +
      (l.ctrlCount || l.roleCount ? '<div class="dag-col-labels">' +
        (l.ctrlCount?'<span class="dag-col-label" style="left:24px">'+ic('compass','sm')+'L0 主控</span>':'')+
        (l.roleCount?'<span class="dag-col-label" style="left:476px">'+ic('layers','sm')+'L1 角色与槽位</span>':'')+
        l.nestedCols.map(c=>'<span class="dag-col-label" style="left:'+c.x+'px">'+ic('role','sm')+'L'+c.level+' 子代理'+'</span>').join('')+
        (l.hasFallback?'<span class="dag-col-label" style="left:'+l.fallbackX+'px">'+ic('refresh','sm')+'回退链</span>':'')+
      '</div>' : '') + renderObserved(l.id) +
      '<div class="dag-lane-resize" data-lane-resize="' + esc(l.id) + '" title="调整项目尺寸">' + ic('resize','sm') + '</div>' +
    '</div>'
  ).join('');

  const nodesHtml = layout.nodes.map(n => {
    const chosen=state.drawer?.nodeId===(n.data.drawerNodeId||n.id);
    const sel=chosen&&(!n.data.slot||n.data.slot.slot===state.drawer.slot)?'selected':'';
    const keyboard=' id="dag-node-'+esc(n.id)+'" role="button" tabindex="0" aria-label="'+
      esc(n.kind==='fallback'?'回退详情':(n.kind==='ctrl'?'主控 ':'详情 ')+n.data.name)+'"';
    if (n.kind === 'ctrl'){
      const c = n.data;
      const stInfo = controllerStatus(c);
      const cPermMeta = c.managed && c.perm ? permModeMeta(c.kind, c.perm, c.nativePerm, c.permMode) : null;
      const permShort = c.perm === 'auto-workspace' ? 'auto-ws' : (c.perm || '');
      const ownSummary='管辖 '+c.managedRolesCount+' 角色'+(c.managedWorkersCount?' · '+c.managedWorkersCount+' 工位':'')+' · 活跃 '+c.activeTasksCount;
      const chNote=!c.live?'主控会话已退出':c.paused?'免打扰暂停中':c.blockedTasksCount?c.blockedTasksCount+' 个下辖任务阻塞':'';
      return '<div class="dag-node ctrl ' + (!c.live ? 'st-offline ' : c.status === 'blocked' ? 'st-blocked ' : '') + sel + '"' + keyboard + ' data-node-id="' + esc(c.nodeId) + '" data-lane-id="' + esc(n.laneId) + '" data-node-kind="ctrl" title="Herdr 窗格: ' + esc(c.paneId) + '" style="left:' + n.x + 'px;top:' + n.y + 'px;min-height:' + n.h + 'px">' +
        '<div class="dn-head"><div class="dn-title">' + ic('compass') + '<span>' + esc(c.name) + '</span></div><span class="pill ' + stInfo.c + '"><span class="dot ' + stInfo.c + '"></span>' + stInfo.label + '</span></div>' +
        '<div class="dn-sub"><span>' + esc(harnessName(c.kind)) + (c.model ? ' · ' + esc(c.model) : '') + '</span>' + '' + '</div>' +
        '<div class="ops-row">'+coordBadge(c.coordinate)+'</div><div class="dn-task"><div class="dn-task-top"><span>' + esc(ownSummary) + '</span>' + '</div>' + controllerQueue(c) + (chNote?'<div class="dn-task-note">'+esc(chNote)+'</div>':'') + '</div>' +
        '<div class="dn-foot"><span class="dn-foot-left">' + (cPermMeta ? '<span class="tag" title="' + esc(cPermMeta.note) + '">' + ic('shield','sm') + esc(cPermMeta.short + permShort) + '</span>' : '<span class="tag">仅观测</span>') + (c.overriddenProject ? ' <span class="tag">已指派</span>' : '') + '</span><div style="display:flex;align-items:center;gap:4px">' +
          (c.live ? '<button class="btn icon sm ghost" data-action="' + (c.paused ? 'resumeRecipient' : 'pauseRecipient') + '" data-pane="' + esc(c.paneId) + '" title="' + (c.paused ? '恢复自动投递回执' : '开启免打扰暂停投递') + '">' + ic(c.paused ? 'play' : 'pause','sm') + '</button>' : '') +
          (c.live ? '<button class="btn icon sm ghost" data-action="focusPane" data-pane="' + esc(c.paneId) + '" title="定位窗格" aria-label="定位窗格">' + ic('locate','sm') + '</button>' : '') +
        '</div></div>' +
      '</div>';
    }
    if (n.kind === 'fallback'){
      const fb = n.data;
      return '<div class="dag-node fallback"'+keyboard+' data-node-id="' + esc(n.id) + '" data-lane-id="' + esc(n.laneId) + '" data-node-kind="fallback" data-worker-id="' + esc(n.workerId) + '" style="left:' + n.x + 'px;top:' + n.y + 'px;min-height:' + n.h + 'px">' +
        '<div class="dn-head"><div class="dn-title">' + ic('refresh') + '<span>' + esc(fb.title) + '</span></div><span class="pill retry">#' + esc(fb.retries) + '</span></div>' +
        '<div class="dn-sub" style="margin-top:6px">回退顺序：' + esc(fb.chain.join(' → ')) + '</div>' +
        '<div class="dn-foot"><span>' + esc(fb.eta) + '</span><span style="color:var(--retry);font-weight:600">自动接管</span></div>' +
      '</div>';
    }
    const w = n.data;
    const st = workerStatus(w);
    const stCls = w.status === 'blocked' ? 'st-blocked' : w.status === 'working' ? 'st-working' : (w.status === 'retrying' || w.status === 'scheduled_retry') ? 'st-retry' : w.status === 'offline' ? 'st-offline' : w.status === 'unbound' ? 'st-unbound' : '';
    const bindText = w.bindingMode === 'unbound'
      ? ic('link','sm') + '待命 · 默认 ' + esc(harnessName(w.kind))
      : w.bindingMode === 'headless'
        ? ic('cpu','sm') + '无头 · ' + esc(harnessName(w.kind)) + (w.model ? ' · ' + esc(w.model) : '')
        : ic('monitor','sm') + esc(harnessName(w.kind)) + (w.location ? ' · ' + esc(w.location) : '');

    let mid = '';
    if (w.quota){
      mid='<div class="dn-alert quota-time">'+ic('clock','sm')+quotaResetMarkup(w.quota)+'</div>'+
        '<div class="dn-task-note">等待重置 / 手工接力</div>';
    } else if (w.status === 'blocked' && w.task){
      mid = '<div class="dn-alert">' + ic('shield','sm') + '<span>' + esc(w.task.block?.reason || 'permission_prompt') + '</span></div>' +
        '<div class="dn-actions"><button class="btn sm warn" data-action="openWorker" data-id="' + esc(w.drawerNodeId || w.nodeId) + '" data-slot="'+esc(w.slot?.slot)+'">' + ic('terminal','sm') + '查看现场</button><button class="btn sm" data-action="approveTask" data-id="' + esc(w.task.task) + '">' + ic('check','sm') + '批准</button></div>';
    } else if ((w.status === 'scheduled_retry' || w.status === 'retrying') && w.task){
      mid = '<div class="dn-task"><div class="dn-task-top">' + copyButton(w.task.task,'复制任务 ID') + '<span class="menu-meta">#' + esc(w.task.turn || 1) + '</span></div></div>' +
        '<div class="dn-retry">' + ic('clock','sm') + '<span>' + esc(fmtEta(w.task.nextAt, snap.now)) + (w.task.reason ? ' · ' + esc(w.task.reason) : '') + '</span></div>';
    } else if (w.status === 'unbound' && w.role){
      mid = renderBindAction(w.role,'绑定或启动');
    } else if (w.task){
      mid = '<div class="dn-task"><div class="dn-task-top">' + copyButton(w.task.task,'复制任务 ID') + '<span class="menu-meta">第 ' + esc(w.task.turn || 1) + ' 轮</span></div>' +
        '<div class="dn-task-note">' + esc(w.task.note || w.task.reason || st.label) + '</div></div>';
    } else {
      mid = '<div class="dn-task"><div class="dn-task-note">' + (w.status === 'offline' ? '离线' : '空闲') + '</div></div>';
    }

    const wPermMeta = w.bindingMode !== 'unbound' ? permModeMeta(w.kind, w.perm, w.nativePerm, w.permMode) : null;
    const wPermLabel = (wPermMeta ? wPermMeta.short : '') + (w.perm === 'auto-workspace' ? 'auto-ws' : w.perm);
    return '<div class="dag-node role '+(w.slot?'slot-node ':'')+stCls+' '+sel+'"'+keyboard+' data-node-id="' + esc(w.nodeId) + '" data-lane-id="' + esc(n.laneId) + '" data-node-kind="worker" data-depth="'+n.depth+'"' + (w.paneId ? ' title="Herdr 窗格: ' + esc(w.paneId) + '"' : '') + ' style="left:' + n.x + 'px;top:' + n.y + 'px;min-height:' + n.h + 'px">' +
      '<div class="dn-head"><div class="dn-title">' + (w.slot?'<span class="slot-badge">#'+esc(w.slot.slot)+'</span>':w.isRole?ic('role','role-ic'):ic('monitor','sm')) + '<span>' + esc(w.name) + '</span></div><span class="pill ' + st.c + '"><span class="dot ' + st.c + '"></span>' + st.label + '</span></div>' +
      '<div class="dn-sub">' + esc(w.slot?harnessName(w.kind):w.desc) + '</div>' +
      renderWorkerOps(w,false)+mid+
      '<div class="dn-foot"><span class="dn-foot-left">' + bindText + '</span><div style="display:flex;align-items:center;gap:4px">' +
        (w.paneId && w.status !== 'offline' && (!(w.slot?.route||w.role?.route)||!snap.route||sameUiRoute(w.slot?.route||w.role.route,snap.route)) ? '<button class="btn icon sm ghost" data-action="focusPane" data-pane="' + esc(w.paneId) + '" title="定位窗格" aria-label="定位窗格">' + ic('locate','sm') + '</button>' : '') +
        '<span class="tag" title="' + esc(wPermMeta ? wPermMeta.note : '') + '">' + ic('shield','sm') + esc(wPermLabel) + '</span>' +
      '</div></div>' +
    '</div>';
  }).join('');

  const emptyHtml = layout.lanes.length ? '' :
    '<div class="empty-canvas"><div class="empty-card"><div style="margin-bottom:10px;color:var(--accent)">' + ic('dag','lg') + '</div><div style="font-size:16px;font-weight:700;margin-bottom:6px">当前暂无在线会话或活跃项目</div><div style="font-size:13.5px;color:var(--text-3);margin-bottom:16px">从项目菜单打开已配置项目，或在 Herdr 启动一个会话。</div><div style="display:flex;justify-content:center;gap:8px"><button class="btn" data-action="openNewRole">' + ic('user-plus','sm') + '新建角色</button><button class="btn primary" data-action="openDispatch">' + ic('send','sm') + '派发任务</button></div></div></div>';

  return '<div class="dag-shell ' + (state.dag.expanded ? 'expanded' : '') + '" id="dag-shell">' +
    emptyHtml +
    '<div class="dag-stage" id="dag-stage" style="transform:translate(' + state.dag.tx + 'px,' + state.dag.ty + 'px) scale(' + state.dag.scale + ')">' +
      lanesHtml + layout.lanes.flatMap(l=>l.groups).map(poolGroupMarkup).join('') + '<svg class="dag-svg" aria-hidden="true">' + svgPaths + '</svg>' + edgeBadges + nodesHtml +
    '</div>' +
    '<div class="dag-hint">拖动移位 · 点卡片看详情 · Esc 关闭</div>' +
    '<div class="dag-controls">' +
      '<button data-action="dagZoomOut" title="缩小" aria-label="缩小">−</button>' +
      '<span class="dag-zoom-val" id="dag-zoom-val">' + Math.round(state.dag.scale * 100) + '%</span>' +
      '<button data-action="dagZoomIn" title="放大" aria-label="放大">+</button>' +
      '<button data-action="dagFit">适配</button>' +
      '<button data-action="dagReset">重置</button>' +
      '<button data-action="dagExpand" title="' + (state.dag.expanded ? '退出全屏画布' : '全屏展开画布') + '">' + ic(state.dag.expanded ? 'minimize' : 'maximize','sm') + '</button>' +
    '</div>' +
  '</div>';
}

function updateDraggedEdges(stage, layout){
  const nodeMap = new Map(layout.nodes.map(n => [n.id, n]));
  for (const e of layout.edges){
    const a = nodeMap.get(e.from), b = nodeMap.get(e.to);
    if (!a || !b) continue;
    const g = buildEdgeGeometry(a,b,e.t);
    const pathEl = stage.querySelector('[data-edge-id="' + CSS.escape(e.id) + '"]');
    if (pathEl) pathEl.setAttribute('d', g.d);
    const c1 = stage.querySelector('[data-edge-start="' + CSS.escape(e.id) + '"]');
    if (c1){ c1.setAttribute('cx', String(g.x1)); c1.setAttribute('cy', String(g.y1)); }
    const c2 = stage.querySelector('[data-edge-end="' + CSS.escape(e.id) + '"]');
    if (c2){ c2.setAttribute('cx', String(g.x2)); c2.setAttribute('cy', String(g.y2)); }
    const badge = stage.querySelector('[data-edge-badge="' + CSS.escape(e.id) + '"]');
    if (badge){ badge.style.left = g.mx + 'px'; badge.style.top = g.my + 'px'; }
  }
}

function syncLaneDom(stage, layout, laneId){
  const lane = layout.lanes.find(l => l.id === laneId);
  if (!lane) return;
  const laneNodes = layout.nodes.filter(n => n.laneId === laneId);
  computeLaneBounds(lane, laneNodes);
  const laneEl = stage.querySelector('.dag-lane[data-lane-id="' + CSS.escape(laneId) + '"]');
  for(const g of lane.groups){
    const key=CSS.escape(g.id);
    for(const part of stage.querySelectorAll('[data-pool-group="'+key+'"],[data-pool-head="'+key+'"]')){
      part.style.left=g.x+'px';part.style.top=g.y+'px';part.style.width=g.w+'px';
      if(part.hasAttribute('data-pool-group'))part.style.height=g.h+'px';
    }
  }
  if (laneEl){
    laneEl.style.left = lane.x + 'px';
    laneEl.style.top = lane.y + 'px';
    laneEl.style.width = lane.w + 'px';
    laneEl.style.height = lane.h + 'px';
  }
}

function bindDagInteractions(){
  const shell = document.getElementById('dag-shell'), stage = document.getElementById('dag-stage');
  if (!shell || !stage) return;

  const applyTransform = () => {
    stage.style.transform = 'translate(' + state.dag.tx + 'px,' + state.dag.ty + 'px) scale(' + state.dag.scale + ')';
    const zv = document.getElementById('dag-zoom-val');
    if (zv) zv.textContent = Math.round(state.dag.scale * 100) + '%';
  };

  shell.onwheel = ev => {
    if (ev.target.closest('.observed-list')) return;
    ev.preventDefault();
    state.dag.scale = Math.min(1.6, Math.max(0.3, state.dag.scale * (ev.deltaY < 0 ? 1.08 : 0.92)));
    applyTransform();
  };

  let lastTouchAt = 0;
  let touchState = null;

  shell.addEventListener('touchstart', ev => {
    lastTouchAt = Date.now();
    if (ev.target.closest('button, .dag-controls, .observed-tray, .dag-pool-head')) return;
    const touches = ev.touches;
    if (touches.length === 2){
      ev.preventDefault();
      if (touchState?.el) touchState.el.classList.remove('dragging');
      shell.classList.remove('panning');
      const [t0, t1] = [touches[0], touches[1]];
      const rect = shell.getBoundingClientRect();
      const midX = (t0.clientX + t1.clientX) / 2 - rect.left;
      const midY = (t0.clientY + t1.clientY) / 2 - rect.top;
      touchState = {
        mode: 'pinch',
        dist: Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)),
        scale: state.dag.scale,
        worldX: (midX - state.dag.tx) / state.dag.scale,
        worldY: (midY - state.dag.ty) / state.dag.scale
      };
      return;
    }
    if (touches.length !== 1) return;
    const t = touches[0];
    const layout = state.lastLayout;
    const resizeEl = ev.target.closest('[data-lane-resize]');
    if (resizeEl){
      const laneId = resizeEl.dataset.laneResize;
      const lane = layout?.lanes.find(l => l.id === laneId);
      const laneEl = stage.querySelector('.dag-lane[data-lane-id="' + CSS.escape(laneId) + '"]');
      if (lane && laneEl){
        const laneNodes = layout.nodes.filter(n => n.laneId === laneId);
        laneEl.classList.add('dragging');
        touchState = {
          mode: 'resize', laneId, lane, el: laneEl, sx: t.clientX, sy: t.clientY, startW: lane.w, startH: lane.h,
          minW: Math.max(420, ...laneNodes.map(n => (n.x - lane.x) + n.w + LANE_PAD_X)),
          minH: Math.max(220, ...laneNodes.map(n => (n.y - lane.y) + n.h + LANE_PAD_BOTTOM))
        };
        return;
      }
    }
    const laneDragEl = ev.target.closest('[data-lane-drag]');
    if (laneDragEl){
      const laneId = laneDragEl.dataset.laneDrag;
      const lane = layout?.lanes.find(l => l.id === laneId);
      const laneEl = stage.querySelector('.dag-lane[data-lane-id="' + CSS.escape(laneId) + '"]');
      if (lane && laneEl){
        const laneNodes = layout.nodes.filter(n => n.laneId === laneId);
        laneEl.classList.add('dragging');
        touchState = {
          mode: 'lane', laneId, lane, el: laneEl, sx: t.clientX, sy: t.clientY,
          orig: state.dag.laneOffsets[laneId] || { dx: 0, dy: 0 },
          laneStartX: lane.x, laneStartY: lane.y,
          nodeStart: laneNodes.map(n => ({ n, el: stage.querySelector('.dag-node[data-node-id="' + CSS.escape(n.id) + '"]'), x: n.x, y: n.y }))
        };
        return;
      }
    }
    const nodeEl = ev.target.closest('.dag-node');
    if (nodeEl){
      const id = nodeEl.dataset.nodeId;
      const nodeObj = layout?.nodes.find(n => n.id === id);
      const lane = nodeObj ? layout?.lanes.find(l => l.id === nodeObj.laneId) : null;
      const startX = nodeObj ? nodeObj.x : 0;
      const startY = nodeObj ? nodeObj.y : 0;
      touchState = {
        mode: 'node', id, el: nodeEl, nodeObj, lane, sx: t.clientX, sy: t.clientY,
        startX, startY,
        baseAbsX: lane && nodeObj ? (lane.x + nodeObj.baseRelX) : startX,
        baseAbsY: lane && nodeObj ? (lane.y + nodeObj.baseRelY) : startY,
        moved: false
      };
      return;
    }
    shell.classList.add('panning');
    touchState = { mode: 'pan', px: t.clientX - state.dag.tx, py: t.clientY - state.dag.ty };
  }, { passive: false });

  shell.addEventListener('touchmove', ev => {
    if (!touchState) return;
    lastTouchAt = Date.now();
    const touches = ev.touches;
    if (touchState.mode === 'pinch' && touches.length >= 2){
      ev.preventDefault();
      const [t0, t1] = [touches[0], touches[1]];
      const rect = shell.getBoundingClientRect();
      const midX = (t0.clientX + t1.clientX) / 2 - rect.left;
      const midY = (t0.clientY + t1.clientY) / 2 - rect.top;
      const dist = Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      state.dag.scale = Math.min(1.8, Math.max(0.3, touchState.scale * (dist / touchState.dist)));
      state.dag.tx = Math.round(midX - touchState.worldX * state.dag.scale);
      state.dag.ty = Math.round(midY - touchState.worldY * state.dag.scale);
      applyTransform();
      return;
    }
    if (touches.length !== 1) return;
    const t = touches[0];
    const layout = state.lastLayout;
    if (touchState.mode === 'pan'){
      ev.preventDefault();
      state.dag.tx = Math.round(t.clientX - touchState.px);
      state.dag.ty = Math.round(t.clientY - touchState.py);
      applyTransform();
    } else if (touchState.mode === 'resize'){
      ev.preventDefault();
      const nw = Math.max(touchState.minW, Math.round(touchState.startW + (t.clientX - touchState.sx) / state.dag.scale));
      const nh = Math.max(touchState.minH, Math.round(touchState.startH + (t.clientY - touchState.sy) / state.dag.scale));
      state.dag.laneSizes[touchState.laneId] = { w: nw, h: nh };
      touchState.lane.w = nw; touchState.lane.h = nh;
      touchState.el.style.width = nw + 'px'; touchState.el.style.height = nh + 'px';
    } else if (touchState.mode === 'lane'){
      ev.preventDefault();
      const ddx = (t.clientX - touchState.sx) / state.dag.scale;
      const ddy = (t.clientY - touchState.sy) / state.dag.scale;
      state.dag.laneOffsets[touchState.laneId] = { dx: Math.round(touchState.orig.dx + ddx), dy: Math.round(touchState.orig.dy + ddy) };
      touchState.lane.x = Math.round(touchState.laneStartX + ddx);
      touchState.lane.y = Math.round(touchState.laneStartY + ddy);
      touchState.el.style.left = touchState.lane.x + 'px';
      touchState.el.style.top = touchState.lane.y + 'px';
      for (const item of touchState.nodeStart){
        item.n.x = Math.round(item.x + ddx); item.n.y = Math.round(item.y + ddy);
        if (item.el){ item.el.style.left = item.n.x + 'px'; item.el.style.top = item.n.y + 'px'; }
      }
      if (layout){syncLaneDom(stage,layout,touchState.laneId);updateDraggedEdges(stage,layout);}
    } else if (touchState.mode === 'node'){
      const ddx = (t.clientX - touchState.sx) / state.dag.scale;
      const ddy = (t.clientY - touchState.sy) / state.dag.scale;
      if (!touchState.moved && Math.hypot(t.clientX - touchState.sx, t.clientY - touchState.sy) > 8){
        touchState.moved = true;
        touchState.el.classList.add('dragging');
      }
      if (touchState.moved && touchState.nodeObj){
        ev.preventDefault();
        const minX = touchState.lane ? touchState.lane.x + 20 : -Infinity;
        const minY = touchState.lane ? touchState.lane.y + LANE_HEADER_CLEARANCE : -Infinity;
        touchState.nodeObj.x = Math.round(Math.max(minX, touchState.startX + ddx));
        touchState.nodeObj.y = Math.round(Math.max(minY, touchState.startY + ddy));
        state.dag.offsets[touchState.id] = { dx: touchState.nodeObj.x - touchState.baseAbsX, dy: touchState.nodeObj.y - touchState.baseAbsY };
        touchState.el.style.left = touchState.nodeObj.x + 'px';
        touchState.el.style.top = touchState.nodeObj.y + 'px';
        if (touchState.lane && layout) syncLaneDom(stage, layout, touchState.lane.id);
        if (layout) updateDraggedEdges(stage, layout);
      }
    }
  }, { passive: false });

  const endTouch = ev => {
    if (!touchState) return;
    lastTouchAt = Date.now();
    const ts = touchState;
    touchState = null;
    shell.classList.remove('panning');
    if (ts.el) ts.el.classList.remove('dragging');
    if (ts.mode === 'resize' || ts.mode === 'lane'){
      saveDagPersist();
    } else if (ts.mode === 'node'){
      if (ts.moved) saveDagPersist();
      else if (ev.type === 'touchend'){ ev.preventDefault(); openDagNode(ts.el); }
    }
  };
  shell.addEventListener('touchend', endTouch, { passive: false });
  shell.addEventListener('touchcancel', endTouch);

  shell.onmousedown = ev => {
    if (ev.button !== 0 || Date.now() - lastTouchAt < 500) return;
    if (ev.target.closest('button, .dag-controls, .observed-tray, .dag-pool-head')) return;

    const resizeEl = ev.target.closest('[data-lane-resize]');
    if (resizeEl){
      const laneId = resizeEl.dataset.laneResize;
      const layout = state.lastLayout;
      const lane = layout?.lanes.find(l => l.id === laneId);
      const laneEl = stage.querySelector('.dag-lane[data-lane-id="' + CSS.escape(laneId) + '"]');
      if (lane && laneEl){
        const sx = ev.clientX, sy = ev.clientY;
        const startW = lane.w, startH = lane.h;
        const laneNodes = layout.nodes.filter(n => n.laneId === laneId);
        const minNodeW = Math.max(420, ...laneNodes.map(n => (n.x - lane.x) + n.w + LANE_PAD_X));
        const minNodeH = Math.max(220, ...laneNodes.map(n => (n.y - lane.y) + n.h + LANE_PAD_BOTTOM + lane.observedHeight));
        laneEl.classList.add('dragging');
        const onMove = me => {
          const nw = Math.max(minNodeW, Math.round(startW + (me.clientX - sx) / state.dag.scale));
          const nh = Math.max(minNodeH, Math.round(startH + (me.clientY - sy) / state.dag.scale));
          state.dag.laneSizes[laneId] = { w: nw, h: nh };
          lane.w = nw; lane.h = nh;
          laneEl.style.width = nw + 'px';
          laneEl.style.height = nh + 'px';
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          laneEl.classList.remove('dragging');
          saveDagPersist();
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return;
      }
    }

    const laneDragEl = ev.target.closest('[data-lane-drag]');
    if (laneDragEl){
      const laneId = laneDragEl.dataset.laneDrag;
      const layout = state.lastLayout;
      const lane = layout?.lanes.find(l => l.id === laneId);
      const laneEl = stage.querySelector('.dag-lane[data-lane-id="' + CSS.escape(laneId) + '"]');
      if (lane && laneEl){
        const sx = ev.clientX, sy = ev.clientY;
        const orig = state.dag.laneOffsets[laneId] || { dx: 0, dy: 0 };
        const laneNodes = layout.nodes.filter(n => n.laneId === laneId);
        const nodeStart = laneNodes.map(n => ({ n, el: stage.querySelector('.dag-node[data-node-id="' + CSS.escape(n.id) + '"]'), x: n.x, y: n.y }));
        const laneStartX = lane.x, laneStartY = lane.y;
        laneEl.classList.add('dragging');
        const onMove = me => {
          const ddx = (me.clientX - sx) / state.dag.scale;
          const ddy = (me.clientY - sy) / state.dag.scale;
          state.dag.laneOffsets[laneId] = { dx: Math.round(orig.dx + ddx), dy: Math.round(orig.dy + ddy) };
          lane.x = Math.round(laneStartX + ddx);
          lane.y = Math.round(laneStartY + ddy);
          laneEl.style.left = lane.x + 'px';
          laneEl.style.top = lane.y + 'px';
          for (const item of nodeStart){
            item.n.x = Math.round(item.x + ddx);
            item.n.y = Math.round(item.y + ddy);
            if (item.el){ item.el.style.left = item.n.x + 'px'; item.el.style.top = item.n.y + 'px'; }
          }
          syncLaneDom(stage,layout,laneId);
          updateDraggedEdges(stage, layout);
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          laneEl.classList.remove('dragging');
          saveDagPersist();
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return;
      }
    }

    const nodeEl = ev.target.closest('.dag-node');
    if (nodeEl){
      const id = nodeEl.dataset.nodeId;
      const sx = ev.clientX, sy = ev.clientY;
      const layout = state.lastLayout;
      const nodeObj = layout?.nodes.find(n => n.id === id);
      const lane = nodeObj ? layout?.lanes.find(l => l.id === nodeObj.laneId) : null;
      const startX = nodeObj ? nodeObj.x : 0;
      const startY = nodeObj ? nodeObj.y : 0;
      const baseAbsX = lane && nodeObj ? (lane.x + nodeObj.baseRelX) : startX;
      const baseAbsY = lane && nodeObj ? (lane.y + nodeObj.baseRelY) : startY;
      let moved = false;
      const onMove = me => {
        const ddx = (me.clientX - sx) / state.dag.scale, ddy = (me.clientY - sy) / state.dag.scale;
        if (!moved && Math.hypot(ddx, ddy) > 4){ moved = true; nodeEl.classList.add('dragging'); }
        if (moved && nodeObj){
          const minX = lane ? lane.x + 20 : -Infinity;
          const minY = lane ? lane.y + LANE_HEADER_CLEARANCE : -Infinity;
          nodeObj.x = Math.round(Math.max(minX, startX + ddx));
          nodeObj.y = Math.round(Math.max(minY, startY + ddy));
          state.dag.offsets[id] = { dx: nodeObj.x - baseAbsX, dy: nodeObj.y - baseAbsY };
          nodeEl.style.left = nodeObj.x + 'px';
          nodeEl.style.top = nodeObj.y + 'px';
          if (lane) syncLaneDom(stage, layout, lane.id);
          updateDraggedEdges(stage, layout);
        }
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        nodeEl.classList.remove('dragging');
        if (moved){
          saveDagPersist();
        } else {
          const kind = nodeEl.dataset.nodeKind;
          if (kind === 'worker') { state.drawer = { kind: 'worker', nodeId: id, tab: 'overview' }; render(); }
          else if (kind === 'ctrl') { state.drawer = { kind: 'ctrl', nodeId: id }; render(); }
          else if (kind === 'fallback') { state.drawer = { kind: 'worker', nodeId: nodeEl.dataset.workerId, tab: 'overview' }; render(); }
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      return;
    }

    const px = ev.clientX - state.dag.tx, py = ev.clientY - state.dag.ty;
    shell.classList.add('panning');
    const onMove = me => {
      state.dag.tx = me.clientX - px; state.dag.ty = me.clientY - py;
      stage.style.transform = 'translate(' + state.dag.tx + 'px,' + state.dag.ty + 'px) scale(' + state.dag.scale + ')';
    };
    const onUp = () => {
      shell.classList.remove('panning');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  shell.oncontextmenu = ev => {
    const ctrlEl = ev.target.closest('.dag-node[data-node-kind="ctrl"]');
    if (ctrlEl){
      ev.preventDefault();
      const c = findCtrlByNodeId(ctrlEl.dataset.nodeId);
      if (!c) return;
      const managedEntry = (getSnap().managed_panes || []).find(p => p.pane_id === c.paneId && !p.role);
      const hasCtrlWorkerTask = Boolean(managedEntry && taskForPane(managedEntry));
      document.getElementById('ctx-root').innerHTML = '<div class="ctx-menu" style="left:' + Math.max(12, Math.min(ev.clientX, window.innerWidth - 236)) + 'px;top:' + Math.max(12, Math.min(ev.clientY, window.innerHeight - 310)) + 'px">' +
        '<button class="ctx-item" data-action="openCtrl" data-id="' + esc(c.nodeId) + '">' + ic('eye','sm') + '查看主控详情</button>' +
        (c.live ? '<button class="ctx-item" data-action="focusPane" data-pane="' + esc(c.paneId) + '">' + ic('locate','sm') + '跳转 Herdr 窗格</button>' : '') +
        (c.live ? '<button class="ctx-item" data-action="openProjectModal" data-pane="' + esc(c.paneId) + '" data-proj="' + esc(c.projectId) + '" data-cwd="' + esc(c.cwd || '') + '">' + ic('folder','sm') + '切换所属项目...</button>' : '') +
        (c.live ? '<button class="ctx-item" data-action="openBindPane" data-pane="' + esc(c.paneId) + '" data-proj="' + esc(c.projectId) + '">' + ic('link','sm') + '绑定为项目角色...</button>' : '') +
        (c.live ? '<button class="ctx-item" data-action="convertToWorker" data-pane="' + esc(c.paneId) + '" data-kind="' + esc(c.kind) + '" data-proj="' + esc(c.projectId) + '">' + ic('monitor','sm') + '转为临时受管工位</button>' : '') +
        (c.live && !c.managed ? '<button class="ctx-item" data-action="adoptAsController" data-pane="' + esc(c.paneId) + '" data-kind="' + esc(c.kind) + '">' + ic('shield','sm') + '接入管控（保留主控位）</button>' : '') +
        (c.live ? '<button class="ctx-item" data-action="' + (c.paused ? 'resumeRecipient' : 'pauseRecipient') + '" data-pane="' + esc(c.paneId) + '">' + ic(c.paused ? 'play' : 'pause','sm') + (c.paused ? '恢复自动投递回执' : '开启免打扰暂停') + '</button>' : '') +
        (managedEntry && !hasCtrlWorkerTask ? '<button class="ctx-item danger" data-action="releasePane" data-pane="' + esc(c.paneId) + '">' + ic('x','sm') + '移出管控（退回仅观测）</button>' : '') +
      '</div>';
      return;
    }
    const nodeEl = ev.target.closest('.dag-node[data-node-kind="worker"]');
    if (!nodeEl) return;
    ev.preventDefault();
    const w=state.lastLayout?.nodes.find(n=>n.id===nodeEl.dataset.nodeId)?.data || findWorkerByNodeId(nodeEl.dataset.nodeId);
    if (!w) return;
    document.getElementById('ctx-root').innerHTML = '<div class="ctx-menu" style="left:' + Math.max(12, Math.min(ev.clientX, window.innerWidth - 226)) + 'px;top:' + Math.max(12, Math.min(ev.clientY, window.innerHeight - 290)) + 'px">' +
      '<button class="ctx-item" data-action="openWorker" data-id="' + esc(w.drawerNodeId || w.nodeId) + '" data-slot="'+esc(w.slot?.slot)+'">' + ic('eye','sm') + '详情</button>' +
      (w.paneId && w.status !== 'offline' ? '<button class="ctx-item" data-action="focusPane" data-pane="' + esc(w.paneId) + '">' + ic('locate','sm') + '跳转 Herdr 窗格</button>' : '') +
      (w.status === 'blocked' && w.task && !w.quota ? '<button class="ctx-item" data-action="approveTask" data-id="' + esc(w.task.task) + '">' + ic('check','sm') + '一键批准放行</button>' : '') +
      (w.role ? '<button class="ctx-item" data-action="openSwap" data-role="' + esc(w.role.role) + '" data-proj="' + esc(w.role.project_id) + '">' + ic('swap','sm') + '热替换会话 / 模型</button>' : '') +
      (!w.role && w.paneId && w.status !== 'offline' ? '<button class="ctx-item" data-action="openProjectModal" data-pane="' + esc(w.paneId) + '" data-proj="' + esc(w.projectId) + '" data-cwd="' + esc(w.pane?.cwd || '') + '">' + ic('folder','sm') + '切换所属项目...</button>' : '') +
      (!w.role && w.paneId ? '<button class="ctx-item" data-action="openBindPane" data-pane="' + esc(w.paneId) + '" data-proj="' + esc(w.projectId) + '">' + ic('link','sm') + '绑定为项目角色</button>' : '') +
      (w.bindingMode !== 'unbound' ? '<button class="ctx-item" data-action="setPerm" data-target="' + esc(w.task?.task || w.paneId || w.rawRole || w.name) + '" data-perm="auto-workspace" data-kind="' + esc(w.kind) + '">' + ic('shield','sm') + '切为工作区自动</button>' : '') +
      (!w.role && w.paneId && !w.task ? '<button class="ctx-item danger" data-action="releasePane" data-pane="' + esc(w.paneId) + '">' + ic('x','sm') + '移出管控（退回仅观测）</button>' : '') +
      (w.role && w.bindingMode !== 'unbound' && !isRolePool(w) ? '<button class="ctx-item danger" data-action="unbindRole" data-role="' + esc(w.role.role) + '" data-proj="' + esc(w.role.project_id) + '">' + ic('x','sm') + '解绑当前会话</button>' : '') +
    '</div>';
  };
}
`;

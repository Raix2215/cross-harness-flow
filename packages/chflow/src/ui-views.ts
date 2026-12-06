export const VIEWS_JS = String.raw`
function waitingLabel(reason){
  return ({recipient_busy:'等待主控空闲',operator_paused:'免打扰',user_typing:'正在输入',
    recipient_unreachable:'收件会话离线',debounce:'等待合并投递'})[reason] || '';
}

function controllerStatus(c){
  if (!c.live) return {label:'已离线',c:'danger'};
  if (c.status==='working') return {label:'运行中',c:'ok'};
  if (c.status==='blocked') return c.quota?{label:'额度阻塞',c:'warn'}:{label:'待授权',c:'warn'};
  if (c.typing) return {label:'输入中',c:'warn'};
  if (c.paused) return {label:'已暂停投递',c:'warn'};
  return {label:'就绪',c:'ok'};
}

function controllerQueue(c){
  return c.queuedCount ? '<span class="pill warn">'+c.queuedCount+' 条候投'+
    (c.waitingReason?' · '+esc(waitingLabel(c.waitingReason)):'')+'</span>' : '';
}

function quotaInfo(t){
  return t?.quota_block || (t?.block?.kind==='quota'?t.block:null);
}

function quotaReset(info){
  const reset=Date.parse(info.reset_at || '');
  if (!Number.isFinite(reset)) return '重置时间未知';
  const now=Date.now();
  const utc=new Date(reset).toISOString().slice(0,16).replace('T',' ')+' UTC';
  return (reset>now?fmtEta(reset,now)+'重置':'已到预计重置时间')+' · '+utc;
}

function quotaResetMarkup(info){
  return '<span data-quota-reset="'+esc(info.reset_at || '')+'">'+esc(quotaReset(info))+'</span>';
}

function workerStatus(w){
  return w.quota?{label:'额度阻塞',c:'warn'}:(ST[w.status] || ST.idle);
}

function isRolePool(w){
  return Boolean(w.role && (w.role.max_sessions>1 || w.sessions?.length>1));
}

function paneLocator(p){
  if (!p) return '';
  if (p.pane_locator) return p.pane_locator;
  const id=p.pane_id || p.paneId || p.pane;
  const label=p.alias&&p.alias!==id&&!AUTO_ALIAS_RX.test(p.alias)?p.alias:p.role || p.name || p.kind;
  const path=[p.workspace_label,p.tab_label].filter(Boolean);
  return path.length?[...path,label || id].filter(Boolean).join(':'):id || '';
}

function coordBadge(p){
  if (!p) return '';
  const native=p.pane_id || p.paneId || p.pane;
  if (!native) return '';
  const match=findPaneMeta(native,p.route,p.terminal_id || p.terminal);
  const human=paneLocator({...match,...p,pane_locator:p.pane_locator || match?.pane_locator,pane_id:native});
  return '<span class="loc-pair">'+(human&&human!==native?'<span class="loc-human" title="'+esc(human)+'">'+esc(human)+'</span>':'')+
    '<button type="button" class="loc-id" data-action="copyText" data-text="'+esc(native)+'" aria-label="复制窗格 ID '+esc(native)+'" title="复制 '+esc(native)+'">'+
    ic('copy','sm')+'<span>['+esc(native)+']</span></button></span>';
}

function workerCoordinate(w){
  return {...w.pane,...w.slot,pane_locator:w.slot?.pane_locator || w.pane?.pane_locator ||
      w.task?.pane_locator || (!w.slot?w.role?.pane_locator:undefined),
    route:w.slot?.route || w.pane?.route || w.role?.route,
    pane_id:w.paneId,role:w.role?.role,kind:w.kind};
}

function recipientCoordinate(q){
  return {...q.recipient,pane_locator:q.recipient_locator || q.recipient?.pane_locator};
}

function tabButton(scope,id,selected,action,label){
  return '<button type="button" id="'+scope+'-tab-'+id+'" role="tab" aria-selected="'+selected+'" aria-controls="'+
    (scope==='main'?'view':'drawer-panel')+'" tabindex="'+(selected?'0':'-1')+'" class="'+
    (scope==='main'?'tab ':'')+(selected?'active':'')+'" data-action="'+action+'" '+(scope==='main'?'data-id':'data-tab')+
    '="'+id+'">'+label+'</button>';
}

function drawerTabs(tab,tabs){
  return '<div class="dr-tabs" role="tablist" aria-label="会话详情">'+tabs.map(([id,label])=>
    tabButton('drawer',id,tab===id,'drawerTab',label)).join('')+'</div></div>';
}

function copyButton(value,label){
  if (!value) return '';
  return '<button class="tech-id" data-action="copyText" data-text="'+esc(value)+'" title="'+esc(label+' '+value)+'" aria-label="'+esc(label+' '+value)+'">'+
    ic('copy','sm')+'<span>'+esc(value)+'</span></button>';
}

function contextMeter(value){
  if (typeof value!=='number'||!Number.isFinite(value)) return '';
  const pct=Math.max(0,Math.min(100,value));
  const tier=pct<60?'low':pct<=80?'medium':'high';
  return '<div class="context-meter '+tier+'"><span>上下文 '+pct+'%</span><progress value="'+pct+'" max="100" aria-label="已用上下文">'+pct+'%</progress></div>';
}

function renderWorkerOps(w,showTask=true){
  const runtime=[w.model,w.effort].filter(Boolean).join(' · ');
  const config=[
    w.configuredModel&&w.configuredModel!==w.model?w.configuredModel:'',
    w.configuredEffort&&w.configuredEffort!==w.effort?w.configuredEffort:'',
  ].filter(Boolean).join(' · ');
  const elapsed=w.task?.startedAt&&!TERMINAL_STATES.has(w.task.state)
    ? '<span class="ops-elapsed">'+ic('clock','sm')+'<span data-task-started="'+esc(w.task.startedAt)+'">'+esc(fmtElapsed(w.task.startedAt,getSnap().now))+'</span></span>' : '';
  const pane=isRolePool(w)&&!w.slot?'':coordBadge(workerCoordinate(w));
  const task=showTask?copyButton(w.task?.task,'复制任务 ID'):'';
  if (!runtime&&!config&&w.contextPct==null&&!pane&&!task) return '';
  return '<div class="worker-ops">'+(runtime?'<div class="ops-model" title="'+esc(runtime)+'">'+esc(runtime)+'</div>':'')+
    (config?'<div class="ops-config" title="'+esc(config)+'">配置 '+esc(config)+'</div>':'')+
    contextMeter(w.contextPct)+(pane?'<div class="ops-row">'+pane+'</div>':'')+
    ((task||elapsed)?'<div class="ops-ids">'+task+elapsed+'</div>':'')+'</div>';
}

function paneActionData(p,w){
  const {machine,session}=p.route || {};
  return ' data-pane="'+esc(p.pane_id)+'" data-proj="'+esc(w.projectId)+'" data-kind="'+esc(p.kind || w.kind)+'"'+
    (machine?' data-machine="'+esc(machine)+'"':'')+(session?' data-session="'+esc(session)+'"':'');
}

function maintenanceButtons(p,w){
  if (!p?.pane_id || !p.live || p.active_task || !['idle','done'].includes(p.agent_status)||
      (p.route?.socket&&getSnap().route?.socket&&p.route.socket!==getSnap().route.socket)) return '';
  const attrs=paneActionData(p,w);
  return '<button class="btn sm" data-action="compactPane"'+attrs+'>压缩上下文</button>'+
    '<button class="btn sm" data-action="openResetPane"'+attrs+'>新开会话</button>';
}

function renderPoolSlots(w,actions=false){
  if (!isRolePool(w)) return '';
  const slots=w.sessions || [];
  const max=w.role.max_sessions || slots.length;
  return '<div class="role-pool'+(actions?' pool-detail':'')+'"><div class="pool-head"><span>会话槽位 '+slots.length+'/'+max+'</span>'+
    (actions&&slots.length<max?'<button class="btn sm" data-action="openSwap" data-add="1" data-role="'+esc(w.role.role)+'" data-proj="'+esc(w.projectId)+'">'+ic('plus','sm')+'加槽</button>':'')+
    '</div>'+slots.map(slot=>{
      const st=slot.quota_block?{label:'额度阻塞',c:'warn'}:(ST[slot.agent_status] || ST.idle);
      const bind=coordBadge({...slot,role:w.role.role});
      const task=copyButton(slot.active_task,'复制任务 ID');
      const place=shortPath(slot.cwd || '') || slot.location_label || '';
      const model=[slot.model,slot.effort].filter(Boolean).join(' · ');
      const uniquePane=slots.filter(s=>s.pane_id===slot.pane_id).length===1;
      return '<div class="pool-slot'+(actions&&state.drawer?.slot===slot.slot?' slot-selected':'')+'" data-pool-slot="'+esc(slot.slot)+'"'+(actions&&state.drawer?.slot===slot.slot?' aria-current="true"':'')+'><div class="pool-line"><b>#'+esc(slot.slot)+'</b>'+bind+
        '<span class="pool-place" title="'+esc(slot.cwd || place)+'">'+esc(place)+'</span><span class="pool-status"><span class="dot '+st.c+'"></span>'+st.label+'</span></div>'+
        '<div class="pool-line pool-secondary">'+(model?'<span class="pool-model" title="'+esc(model)+'">'+esc(model)+'</span>':'')+task+'</div>'+
        (actions?(contextMeter(slot.context_pct)+(slot.quota_block?'<div class="quota-time">'+quotaResetMarkup(slot.quota_block)+'</div>':'')+
          '<div class="pool-actions">'+maintenanceButtons(slot,w)+(uniquePane?'<button class="btn sm danger-ghost" data-action="unbindRole" data-role="'+esc(w.role.role)+'" data-proj="'+esc(w.projectId)+'" data-pane="'+esc(slot.pane_id)+'"'+(slot.active_task?' disabled':'')+'>解绑槽位 #'+esc(slot.slot)+'</button>':'')+'</div>'):'')+'</div>';
    }).join('')+'</div>';
}

function renderBindAction(role,label){
  const pane=role.matched_unmanaged_pane;
  if (!pane) return '<div class="dn-actions"><button class="btn sm primary" data-action="openSwap" data-role="'+esc(role.role)+'" data-proj="'+esc(role.project_id)+'">'+ic('plus','sm')+esc(label)+'</button></div>';
  return '<div class="matched-pane"><span class="tag">'+ic('link','sm')+'发现匹配在线窗格</span>'+
    '<button class="btn sm primary" data-action="bindMatchedPane" data-role="'+esc(role.role)+'" data-proj="'+esc(role.project_id)+'" data-pane="'+esc(pane.pane_id)+'" data-kind="'+esc(pane.kind)+'">重绑 '+esc(paneLocator({...findPaneMeta(pane.pane_id),...pane}))+'</button></div>';
}

function renderTopbar(){
  const snap = getSnap();
  const projs = snap.projects || [];
  document.getElementById('proj-label').textContent = state.project === 'all' ? '全部项目' : projectName(state.project);

  const menu = document.getElementById('proj-menu');
  document.getElementById('proj-btn').setAttribute('aria-expanded',String(state.projMenuOpen));
  menu.style.display = state.projMenuOpen ? 'block' : 'none';
  if (state.projMenuOpen){
    menu.innerHTML = [
      '<button class="menu-item ' + (state.project==='all'?'active':'') + '" role="menuitem" tabindex="-1" data-action="selectProject" data-id="all"><span>全部活跃项目</span><span class="menu-meta">' + projs.length + ' 项目</span></button>',
      ...projs.map(p => {
        const meta = p.blocked_count ? (p.blocked_count + ' 阻塞')
          : p.active_tasks ? (p.active_tasks + ' 活跃')
          : p.live_panes ? (p.live_panes + ' 在线')
          : p.source === 'config' ? '已配置 · 离线'
          : '空闲';
        return '<button class="menu-item ' + (state.project===p.project_id?'active':'') + '" role="menuitem" tabindex="-1" data-action="selectProject" data-id="' + esc(p.project_id) + '"><span>' + esc(p.name) + '</span><span class="menu-meta">' + esc(meta) + '</span></button>';
      })
    ].join('');
  }

  const isDark = document.documentElement.dataset.theme === 'dark';
  const themeBtn = document.getElementById('theme-btn');
  themeBtn.innerHTML = ic(isDark ? 'sun' : 'moon');
  themeBtn.title=isDark?'浅色模式':'深色模式';
  themeBtn.setAttribute('aria-label',themeBtn.title);

  const d = snap.daemon || {};
  document.body.classList.toggle('daemon-off', state.daemonStopped);
  const statusEl = document.getElementById('daemon');
  if (state.daemonStopped){
    statusEl.innerHTML = '<span class="dot-live off"></span><span class="d-txt">Daemon 已停止</span><button class="btn sm primary" data-action="reconnect">重新连接</button>';
  } else if (!state.connected && BOOT.mode === 'live'){
    statusEl.innerHTML = '<span class="dot-live warn"></span><span class="d-txt">连接中...</span><button class="btn sm ghost" data-action="reconnect">重试</button>';
  } else {
    const up = fmtUptime(d.started_at, snap.now);
    statusEl.innerHTML = '<span class="dot-live ok"></span><span class="d-txt">' + (BOOT.mode === 'preview' ? '离线预览' : 'Daemon 运行中') + '</span><span class="d-meta">pid ' + esc(d.pid || '—') + (up ? ' · ' + esc(up) : '') + '</span><button class="btn sm danger-ghost" data-action="openStopModal" title="停止服务" aria-label="停止服务">' + ic('power','sm') + '<span class="btn-txt">停止</span></button>';
  }

  document.getElementById('offbanner').innerHTML = !state.daemonStopped ? '' :
    '<div class="off-banner">' + ic('power','lg') + '<div class="t"><b>后台 Daemon 已' + (state.stopReason === 'idle' ? '空闲自动退出' : '手动停止') + '</b><div style="font-size:13px;color:var(--text-2);margin-top:2px">已停止自动重连循环，避免在后台无故唤醒服务。需要继续使用时可点击右侧重新连接，或在终端运行任意 chflow 命令。</div></div><button class="btn primary" data-action="reconnect">重新连接</button></div>';
}

function renderFocus(){
  const snap = getSnap();
  const blocked = (snap.tasks || []).filter(t => t.state === 'blocked' && (state.project === 'all' || t.project_id === state.project));
  const deferred = (snap.queue || []).filter(q => (q.state === 'deferred_user_typing' || q.state === 'paused_by_operator') && (state.project === 'all' || q.project_id === state.project || (snap.tasks || []).some(t => t.task === q.task && t.project_id === state.project)));
  const total = blocked.length + deferred.length;
  const el = document.getElementById('focus');
  if (!total){ el.innerHTML = ''; return; }

  el.innerHTML = '<div class="focus"><div class="focus-head"><div class="fh-l">' + ic('alert') + '<b>待处理</b><span class="fh-count">' + total + ' 项</span></div><div class="fh-r"><button class="btn sm ghost" data-action="toggleFocus">' + (state.focusCollapsed ? '展开待办' : '收起') + '</button></div></div>' +
    (state.focusCollapsed ? '' : '<div class="focus-grid">' +
      blocked.map(t => {
        const whoHtml = t.role ? (ic('role','sm role-ic') + '<b>' + esc(t.role) + '</b>') : ('<b>' + esc(paneTitle(findPaneMeta(t.pane_id || t.pane)) || t.name || t.task) + '</b>');
        const coords=coordBadge(t);
        const quota=quotaInfo(t);
        if (quota) return '<div class="fi"><div class="fi-icon">'+ic('clock')+'</div><div class="fi-body"><div class="fi-title">'+whoHtml+
          ' 额度阻塞 <span class="tag">'+esc(projectName(t.project_id))+'</span></div>'+coords+'<div class="fi-code quota-time">'+quotaResetMarkup(quota)+
          '</div><div class="fi-sub">等待重置 / 手工接力</div></div><div class="fi-actions"><button class="btn sm" data-action="openTask" data-id="'+esc(t.task)+'">查看任务</button></div></div>';
        return '<div class="fi"><div class="fi-icon">' + ic('shield') + '</div><div class="fi-body"><div class="fi-title">' + whoHtml + ' 等待授权 <span class="tag">' + esc(projectName(t.project_id)) + '</span></div>'+coords+'<div class="fi-code">' + esc(t.block?.reason || t.block?.kind || 'permission_prompt') + '</div></div><div class="fi-actions"><button class="btn sm ghost" data-action="openTask" data-id="' + esc(t.task) + '">' + ic('terminal','sm') + '现场</button><button class="btn sm danger-ghost" data-action="denyTask" data-id="' + esc(t.task) + '">拒绝</button><button class="btn sm primary" data-action="approveTask" data-id="' + esc(t.task) + '">' + ic('check','sm') + '批准</button></div></div>';
      }).join('') +
      deferred.map(q => {
        const coords=coordBadge(recipientCoordinate(q));
        const qWorker = String(q.worker || q.task || '').replace(/^@/, '');
        return '<div class="fi"><div class="fi-icon">' + ic('keyboard') + '</div><div class="fi-body"><div class="fi-title"><b>' + esc(qWorker) + '</b> 回执暂缓 ' + coords + '</div><div class="fi-sub">' + esc([waitingLabel(q.waiting_reason),q.note || q.status || q.state].filter(Boolean).join(' · ')) + '</div></div><div class="fi-actions"><button class="btn sm" data-action="consumeQueue" data-id="' + esc(q.event_id) + '">' + ic('eye','sm') + '仅阅</button><button class="btn sm primary" data-action="pushQueue" data-id="' + esc(q.event_id) + '">' + ic('zap','sm') + '强推</button></div></div>';
      }).join('') +
    '</div>') + '</div>';
}

function renderToolbar(){
  const snap = getSnap();
  const qCount = (snap.queue || []).filter(q => PENDING_QUEUE.has(q.state)).length + (snap.scheduled_retries || []).filter(r => r.state === 'pending' || r.state === 'running').length;
  document.getElementById('tabs').innerHTML = [
    tabButton('main','work',state.tab==='work','goTab',ic('layers')+'工作台'),
    tabButton('main','queue',state.tab==='queue','goTab',ic('inbox')+'队列与重试'+(qCount?'<span class="tab-badge warn">'+qCount+'</span>':'')),
    tabButton('main','audit',state.tab==='audit','goTab',ic('activity')+'审计'),
  ].join('');

  const workers = allVisibleWorkers();
  const cWorking = workers.filter(w => w.status === 'working').length;
  const cBlocked = workers.filter(w => w.status === 'blocked' || w.quota).length;
  const cRetry = workers.filter(w => w.status === 'retrying' || w.status === 'scheduled_retry').length;
  const cUnbound = workers.filter(w => w.status === 'unbound').length;

  document.getElementById('toolbar-right').innerHTML = state.tab !== 'work' ? '' :
    '<div class="summary-inline">' +
      '<span class="s-item"><span class="dot ok"></span>运行中 <b>' + cWorking + '</b></span>' +
      '<span class="s-item"><span class="dot warn"></span>阻塞 <b>' + cBlocked + '</b></span>' +
      '<span class="s-item"><span class="dot retry"></span>重试 <b>' + cRetry + '</b></span>' +
      '<span class="s-item"><span class="dot unbound"></span>待命 <b>' + cUnbound + '</b></span>' +
    '</div>' +
    '<div class="seg" role="group">' +
      '<button class="' + (state.workMode==='dag'?'active':'') + '" aria-pressed="' + (state.workMode==='dag') + '" data-action="setWorkMode" data-id="dag">' + ic('dag','sm') + '画布</button>' +
      '<button class="' + (state.workMode==='cards'?'active':'') + '" aria-pressed="' + (state.workMode==='cards') + '" data-action="setWorkMode" data-id="cards">' + ic('grid','sm') + '卡片</button>' +
    '</div>';
}

function observedSessions(project){
  return (getSnap().observed_sessions || []).filter(p=>p.project_id===project);
}

function renderObserved(project){
  const panes=observedSessions(project);
  if (!panes.length) return '';
  const expanded=state.observedOpen.has(project);
  return '<section class="observed-tray list-band"><button class="observed-toggle" data-action="toggleObserved" data-id="'+esc(project)+'" aria-expanded="'+expanded+'">'+
    ic('monitor','sm')+'<span>未纳管</span><span class="tag">'+panes.length+'</span></button>'+
    (expanded?'<ul class="observed-list">'+panes.map(p=>{
      const attrs=' data-pane="'+esc(p.pane_id)+'" data-proj="'+esc(p.project_id)+'"';
      const status=ST[p.agent_status] || ST.idle;
      return '<li class="observed-row"><div class="observed-info"><b>'+esc(p.display_name)+'</b>'+coordBadge(p)+''+
        '<span class="pill '+status.c+'">'+status.label+'</span><small>'+esc(p.location_label || shortPath(p.cwd))+'</small></div>'+
        '<div class="observed-actions"><button class="btn sm tonal" data-action="adoptAsController"'+attrs+' data-kind="'+esc(p.kind)+'">设为主控</button>'+
        '<button class="btn sm ghost" data-action="openBindPane"'+attrs+'>绑角色</button>'+
        '<button class="btn sm ghost" data-action="openProjectModal"'+attrs+' data-cwd="'+esc(p.cwd || '')+'">换项目</button></div></li>';
    }).join('')+'</ul>':'')+'</section>';
}

function renderCardsView(){
  const projs = visibleProjects();
  const sections = projs.map(p => {
    const workers = buildProjectWorkers(p.project_id);
    const ctrls = buildProjectControllers(p, workers);
    return '<div class="proj-section">' +
      '<div class="proj-head"><div class="proj-title">' + ic('folder','lg') + '<span>' + esc(p.name) + '</span><span class="tag mono">' + esc(p.source === 'config' ? '已持久化' : (p.source || 'folder')) + '</span><span class="proj-meta mono">' + esc(shortPath(p.root)) + '</span></div><div class="proj-actions">' +
        (p.source !== 'config' && p.root ? '<button class="btn sm ghost" data-action="openPersistProject" data-proj="' + esc(p.project_id) + '" data-cwd="' + esc(p.root) + '">持久化项目</button>' : '') +
        '<button class="btn sm" data-action="openNewRole">' + ic('plus','sm') + '新建角色</button><button class="btn sm" data-action="openDispatch">' + ic('send','sm') + '派发任务</button></div></div>' +
      (ctrls.length ? '<div class="ctrl-row">' + ctrls.map(c => {
        const stInfo = controllerStatus(c);
        const pm = c.managed && c.perm ? permModeMeta(c.kind, c.perm, c.nativePerm, c.permMode) : null;
        return '<div class="ctrl-card ' + (!c.live ? 'st-offline' : '') + '" role="button" tabindex="0" data-action="openCtrl" data-id="' + esc(c.nodeId) + '">' +
          '<div class="dn-head"><div class="dn-title">' + ic('compass') + '<span>' + esc(c.name) + '</span><span class="tag">' + (c.managed ? '主控' : '手动主控') + '</span></div><span class="pill ' + stInfo.c + '"><span class="dot ' + stInfo.c + '"></span>' + stInfo.label + '</span></div>' +
          coordBadge(c.coordinate)+contextMeter(c.contextPct)+'<div class="dn-sub"><span>' + esc(harnessName(c.kind)) + '</span>' + '' + '<span class="mono">' + esc(shortPath(c.cwd)) + '</span></div>' +
          '<div class="dn-foot" style="padding-top:6px"><span>管辖 ' + c.managedRolesCount + ' 角色 · 活跃 ' + c.activeTasksCount + '</span><div style="display:flex;align-items:center;gap:4px">' + controllerQueue(c) +
            (pm ? '<span class="tag">' + esc(pm.short + (c.perm === 'auto-workspace' ? 'auto-ws' : c.perm)) + '</span>' : '<span class="tag">仅观测</span>') +
            (c.live ? '<button class="btn icon sm ghost" data-action="focusPane" data-pane="' + esc(c.paneId) + '" title="在 Herdr 中定位此窗格">' + ic('locate','sm') + '</button>' : '') +
          '</div></div></div>';
      }).join('') + '</div>' : '') +
      '<div class="role-grid">' + (workers.length ? workers.map(w => {
        const st = workerStatus(w);
        return '<div class="role-card ' + (w.status==='blocked'?'st-blocked':w.status==='unbound'?'st-unbound':w.status==='offline'?'st-offline':'') + '" role="button" tabindex="0" data-action="openWorker" data-id="' + esc(w.nodeId) + '">' +
          '<div class="dn-head"><div class="dn-title">' + (w.isRole ? ic('role','role-ic') : ic('monitor','sm')) + '<span>' + esc(w.name) + '</span></div><span class="pill ' + st.c + '"><span class="dot ' + st.c + '"></span>' + st.label + '</span></div>' +
          '<div class="dn-sub">' + esc(w.desc) + '</div>' + renderWorkerOps(w) +
          (w.task ? '<div class="dn-task"><div class="dn-task-top"><span>' + esc(w.task.task) + '</span><span class="menu-meta">第 ' + esc(w.task.turn || 1) + ' 轮</span></div><div class="dn-task-note">' + (w.quota?quotaResetMarkup(w.quota):esc(w.task.block?.reason || w.task.note || w.task.reason || st.label)) + '</div></div>'
            : w.quota ? '<div class="dn-alert quota-time">'+quotaResetMarkup(w.quota)+'</div>' : w.status==='unbound'&&w.role?renderBindAction(w.role,'绑定或启动'):'') + renderPoolSlots(w) +
          '<div class="dn-foot" style="margin-top:auto"><span>' + (w.bindingMode==='unbound'?'未绑定':esc(harnessName(w.kind) + (w.location ? ' · ' + w.location : ''))) + '</span><span class="tag">' + esc(w.perm === 'auto-workspace' ? 'auto-ws' : w.perm) + '</span></div>' +
        '</div>';
      }).join('') : '<div class="box section-panel" style="color:var(--text-3)">该项目尚未配置角色。</div>') + '</div>'+renderObserved(p.project_id)+'</div>';
  }).join('');
  return sections || '<div class="box section-panel" style="color:var(--text-3)">暂无在线工位。</div>';
}

function renderQueueView(){
  const snap = getSnap();
  const pending = (snap.queue || []).filter(q => PENDING_QUEUE.has(q.state));
  const retries = (snap.scheduled_retries || []).filter(r => r.state === 'pending' || r.state === 'running');
  const paused = snap.paused_recipients || [];
  const history=historyRows(queueUrl,'queue').filter(q=>!PENDING_QUEUE.has(q.state)).sort((a,b)=>b.created-a.created).slice(0,30);
  return '<h2 class="section-h">队列与重试</h2>' +
    '<p class="section-sub">强推会写入终端。仅阅会消费回执。</p>' +
    (paused.length ? '<div class="box section-panel warn" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap"><div><b>免打扰</b>' + paused.map(p => { const pm = findPaneMeta(p); return '<span class="tag">' + esc(pm ? paneTitle(pm) : p) + '</span>'; }).join(' ') + '</div><div style="display:flex;gap:6px">' + paused.map(p => '<button class="btn sm" data-action="resumeRecipient" data-pane="' + esc(p) + '">恢复投递</button>').join('') + '</div></div>' : '') +
    '<div class="q-group list-band"><div class="q-group-title">' + ic('keyboard','sm') + '候投 · ' + pending.length + '</div>' +
    (pending.length ? pending.map(q => {
      const receiver=coordBadge(recipientCoordinate(q));
      const qWorker = String(q.worker || q.task || '').replace(/^@/, '');
      return '<div class="q-card"><div class="q-left"><div class="q-icon warn">' + ic('keyboard') + '</div><div><div class="q-title">' + esc(qWorker) + ' → ' + receiver + ' <span class="tag">' + esc(q.task) + '#' + esc(q.turn || 1) + '</span></div><div class="q-desc">' + esc([waitingLabel(q.waiting_reason),q.note || q.status || q.type].filter(Boolean).join(' · ')) + '</div><div class="q-meta"><span>状态：' + esc(q.state) + '</span><span>入队 ' + esc(fmtClock(q.created)) + '</span>'+(typeof q.waiting_sec==='number'?'<span>已等待 '+q.waiting_sec+' 秒</span>':'')+'</div></div></div><div class="q-right"><span class="pill warn">' + esc(q.state) + '</span><div class="q-btns"><button class="btn sm danger-ghost" data-action="dropQueue" data-id="' + esc(q.event_id) + '">' + ic('trash','sm') + '丢弃</button><button class="btn sm" data-action="consumeQueue" data-id="' + esc(q.event_id) + '">' + ic('eye','sm') + '仅阅</button><button class="btn sm primary" data-action="pushQueue" data-id="' + esc(q.event_id) + '">' + ic('zap','sm') + '强推</button></div></div></div>';
    }).join('') : '<div class="box section-panel" style="color:var(--text-3)">暂无候投</div>') +
    '</div>' +
    '<div class="q-group list-band"><div class="q-group-title">' + ic('refresh','sm') + '重试 · ' + retries.length + '</div>' +
    (retries.length ? retries.map(r => '<div class="q-card"><div class="q-left"><div class="q-icon retry">' + ic('clock') + '</div><div><div class="q-title">' + esc(r.task) + '</div><div class="q-desc">' + esc(r.reason || '按计划重试') + '</div><div class="q-meta"><span>预计 ' + esc(fmtEta(r.nextAt, snap.now)) + '</span><span>状态：' + esc(r.state) + '</span></div></div></div><div class="q-right"><span class="pill retry">' + esc(r.state) + '</span><div class="q-btns"><button class="btn sm danger-ghost" data-action="cancelRetry" data-id="' + esc(r.task) + '">' + ic('trash','sm') + '取消重试</button></div></div></div>').join('') : '<div class="box section-panel" style="color:var(--text-3)">暂无重试</div>') +
    '</div><div class="q-group list-band"><div class="q-group-title">'+ic('activity','sm')+'投递记录</div>'+
    (history.length&&state.history.get(queueUrl)?.error?historyStatus(queueUrl,''):'')+
    (history.length?'<div class="audit-list list-band">'+history.map(q=>'<div class="audit-row"><span class="audit-time mono">'+esc(fmtClock(q.created))+
      '</span><span class="pill idle">'+esc(q.state)+'</span><span class="audit-detail">'+esc(q.task)+' → '+coordBadge(recipientCoordinate(q))+
      '</span></div>').join('')+'</div>':'<div class="box section-panel">'+historyStatus(queueUrl,'暂无投递记录')+'</div>')+'</div>';
}

function renderAuditView(){
  const logs = historyRows(auditUrl,'audit').slice(0,80);
  return '<div class="audit-head"><div><h2 class="section-h">审计</h2><p class="section-sub" style="margin-bottom:0">已脱敏。</p></div><button class="btn sm" data-action="pruneNow">' + ic('refresh','sm') + '清理记录</button></div>' +
    (logs.length && state.history.get(auditUrl)?.error ? historyStatus(auditUrl,'') : '')+
    (logs.length ? '<div class="audit-list list-band">' + logs.map(e => {
      const cls = /block|error|fail|offline/.test(e.event || '') ? 'warn' : /retry/.test(e.event || '') ? 'retry' : /succeed|submit/.test(e.event || '') ? 'ok' : 'idle';
      return '<div class="audit-row"><span class="audit-time mono">' + esc(fmtClock(e.at)) + '</span><span class="pill ' + cls + '">' + esc(e.event) + '</span><span class="audit-detail">' + (e.task ? '<b>' + esc(e.task) + '</b> · ' : '') + esc(e.pane_ref || e.detail || '') + '</span></div>';
    }).join('') + '</div>' : '<div class="box section-panel" style="color:var(--text-3)">'+historyStatus(auditUrl,'暂无审计记录')+'</div>');
}

function findWorkerByNodeId(nodeId){
  return allVisibleWorkers().find(w => w.nodeId === nodeId) || (getSnap().projects || []).flatMap(p => buildProjectWorkers(p.project_id)).find(w => w.nodeId === nodeId);
}
function findCtrlByNodeId(nodeId){
  for (const p of (getSnap().projects || [])){
    const c = buildProjectControllers(p, buildProjectWorkers(p.project_id)).find(x => x.nodeId === nodeId);
    if (c) return c;
  }
  return null;
}

function renderPermPanel(opts){
  const { kind, perm, nativePerm, workspaceMode, nativeWorkspaceMode, permMode, target, paneId, isIdle, managed, adoptFirst, asController, isHeadless, pendingRestart, restarting, lastRestartError, hasActiveTask } = opts;
  const activePerm = perm || 'ask';
  const nat = isHeadless ? activePerm : (nativePerm || 'unknown');
  const wsMode = workspaceMode || defaultWorkspaceMode(kind);
  const natWs = isHeadless ? wsMode : nativeWorkspaceMode;
  const pm = isHeadless
    ? { mode: 'native', label: '下轮原生生效', cls: 'ok', short: '', note: '无头执行器每次派发都会以当前目标权限原生启动，无需手动重启。', needsRestart: false }
    : permModeMeta(kind, activePerm, nat, permMode, wsMode, natWs);
  const permInfo = PERMS.find(p => p.id === activePerm) || PERMS[1];
  const natLabel = isHeadless ? '每轮原生启动' : (nat === 'unknown' ? '未知（外部启动）' : (nat === 'auto-workspace' && natWs ? nat + ' · ' + natWs : nat));
  const curLabel = !managed ? '未接入管控' : (activePerm === 'auto-workspace' && wsMode ? activePerm + ' · ' + wsMode : activePerm);
  const wsOpts = workspaceModeOptions(kind);
  const showWsBase = Boolean(managed && activePerm === 'auto-workspace' && wsOpts.length > 1);
  const showRestart = Boolean(!isHeadless && paneId && managed && (pm.needsRestart || pendingRestart || restarting));
  const pendingLabel = pendingRestart ? (pendingRestart.perm + (pendingRestart.perm === 'auto-workspace' && pendingRestart.workspace_mode ? ' · ' + pendingRestart.workspace_mode : '')) : '';

  let restartHtml = '';
  if (showRestart){
    if (restarting){
      restartHtml = '<div class="perm-restart-bar"><span>正在安全重启会话并保留上下文（支持分级退出与失败自动回退）...</span><div class="perm-restart-actions"><button class="btn sm" disabled>' + ic('refresh','sm') + '重启中...</button></div></div>';
    } else if (pendingRestart){
      restartHtml = '<div class="perm-restart-bar warn"><span>已预约空闲后自动重启 → <b class="mono">' + esc(pendingLabel) + '</b>（窗格一进入空闲即自动执行，失败自动回退）。</span><div class="perm-restart-actions">' +
        '<button class="btn sm" data-action="cancelRestart" data-pane="' + esc(paneId) + '">取消预约</button>' +
        '<button class="btn sm danger-ghost" data-action="forceRestartApplyPerm" data-pane="' + esc(paneId) + '" data-perm="' + esc(pendingRestart.perm || activePerm) + '" data-kind="' + esc(kind) + '" data-ws-mode="' + esc(pendingRestart.workspace_mode || wsMode) + '"' + (hasActiveTask ? ' disabled title="该工位存在进行中任务，请先结单/取消或等待空闲后自动重启"' : '') + '>强制中断立即重启</button>' +
      '</div></div>';
    } else if (isIdle){
      restartHtml = '<div class="perm-restart-bar ' + (pm.mode==='restart_required'?'warn':'') + '"><span>空闲，可重启并应用权限。</span><div class="perm-restart-actions">' +
        '<button class="btn sm ' + (pm.mode==='restart_required'?'warn':'primary') + '" data-action="restartApplyPerm" data-pane="' + esc(paneId) + '" data-perm="' + esc(activePerm) + '" data-kind="' + esc(kind) + '" data-ws-mode="' + esc(wsMode) + '">' + ic('refresh','sm') + '保留上下文重启</button>' +
        '<button class="btn sm ghost" data-action="forceRestartApplyPerm" data-pane="' + esc(paneId) + '" data-perm="' + esc(activePerm) + '" data-kind="' + esc(kind) + '" data-ws-mode="' + esc(wsMode) + '" title="若优雅退出卡住，可强制中断进程后重启">强制重启</button>' +
      '</div></div>';
    } else {
      restartHtml = '<div class="perm-restart-bar ' + (pm.mode==='restart_required'?'warn':'') + '"><span>可预约空闲后重启。</span><div class="perm-restart-actions">' +
        '<button class="btn sm ' + (pm.mode==='restart_required'?'warn':'primary') + '" data-action="scheduleAutoRestart" data-pane="' + esc(paneId) + '" data-perm="' + esc(activePerm) + '" data-kind="' + esc(kind) + '" data-ws-mode="' + esc(wsMode) + '">' + ic('clock','sm') + '空闲后自动重启</button>' +
        '<button class="btn sm danger-ghost" data-action="forceRestartApplyPerm" data-pane="' + esc(paneId) + '" data-perm="' + esc(activePerm) + '" data-kind="' + esc(kind) + '" data-ws-mode="' + esc(wsMode) + '"' + (hasActiveTask ? ' disabled title="该工位存在进行中任务，请先结单/取消或等待空闲后自动重启"' : '') + '>强制中断并重启</button>' +
      '</div></div>';
    }
  }

  return '<div class="box section-panel">' +
    '<div class="box-h"><span>权限策略</span><div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
      (!isHeadless && paneId ? '<button class="perm-auto-toggle ' + (state.autoRestartPerm?'on':'') + '" aria-pressed="' + state.autoRestartPerm + '" data-action="toggleAutoRestartPerm" title="切权限时自动重启，忙碌则预约">' + ic('refresh','sm') + '自动重启 ' + (state.autoRestartPerm?'开':'关') + '</button>' : '') +
      '<span class="pill ' + pm.cls + '">' + esc(pm.label) + '</span>' +
    '</div></div>' +
    '<div class="perm-meta-row"><span>原生启动权限：<b class="mono">' + esc(natLabel) + '</b></span><span>当前目标：<b class="mono">' + esc(curLabel) + '</b></span></div>' +
    '<div class="perm-grid">' +
      PERMS.map(p => '<button class="perm-btn ' + (managed && activePerm===p.id?'active':'') + '" aria-pressed="' + (managed && activePerm===p.id) + '" data-action="setPerm" data-target="' + esc(target) + '" data-pane="' + esc(paneId || '') + '" data-perm="' + p.id + '" data-kind="' + esc(kind) + '" data-native="' + esc(nat) + '" data-cur-ws="' + esc(wsMode) + '" data-native-ws="' + esc(natWs || '') + '"' + (adoptFirst ? ' data-adopt-first="1"' : '') + (asController ? ' data-as-controller="1"' : '') + (isHeadless ? ' data-headless="1"' : '') + '><span>' + p.zh + '</span><span class="perm-flag">' + esc(nativeFlagHint(kind, p.id, wsMode)) + '</span></button>').join('') +
    '</div>' +
    (showWsBase ? '<div class="ws-base-row"><span>工作区原生底座：</span><div class="ws-base-opts">' +
      wsOpts.map(o => '<button class="ws-base-btn ' + (wsMode===o.id?'active':'') + '" aria-pressed="' + (wsMode===o.id) + '" data-action="setWorkspaceMode" data-target="' + esc(target) + '" data-pane="' + esc(paneId || '') + '" data-ws-mode="' + o.id + '" data-kind="' + esc(kind) + '" data-native="' + esc(nat) + '" data-native-ws="' + esc(natWs || '') + '"' + (isHeadless ? ' data-headless="1"' : '') + '>' + esc(o.label) + '</button>').join('') +
    '</div></div>' : '') +
    '<div style="font-size:13px;color:var(--text-2);margin-top:4px">' + esc(pm.note) + '</div>' +
    '<div style="font-size:12.5px;color:var(--text-3);margin-top:3px">' + esc(permInfo.desc) + '</div>' +
    (lastRestartError ? '<div class="perm-restart-err">上次重启异常（原会话已保留或自动回退）：' + esc(lastRestartError) + '</div>' : '') +
    restartHtml +
  '</div>';
}

function renderDrawer(){
  const scrim = document.getElementById('scrim'), drawer = document.getElementById('drawer');
  if (!state.drawer){ scrim.classList.remove('open'); drawer.classList.remove('open'); syncOverlayLock(); return; }
  const activeEl = document.activeElement;
  if (activeEl && drawer.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) return;

  scrim.classList.add('open'); drawer.classList.add('open'); syncOverlayLock();

  if (state.drawer.kind === 'ctrl'){
    const c = findCtrlByNodeId(state.drawer.nodeId);
    if (!c){ state.drawer = null; return renderDrawer(); }
    const tab = state.drawer.tab || 'overview';
    const managedEntry = (getSnap().managed_panes || []).find(p => p.pane_id === c.paneId && !p.role);
    const hasCtrlWorkerTask = Boolean(managedEntry && taskForPane(managedEntry));
    const subWorkers = buildProjectWorkers(c.projectId).filter(w => w.controllerPane === c.paneId);
    const stInfo = controllerStatus(c);
    const isCtrlIdle = c.live && (c.status === 'idle' || c.status === 'done');

    let ctrlBody = '';
    const curProj = (getSnap().projects || []).find(p => p.project_id === c.projectId);
    if (tab === 'overview'){
      ctrlBody = '<div class="ctrl-kpi-grid">' +
        '<div class="ctrl-kpi"><b>' + c.managedRolesCount + '</b><span>管辖角色</span></div>' +
        '<div class="ctrl-kpi"><b>' + c.activeTasksCount + '</b><span>活跃任务</span></div>' +
        '<div class="ctrl-kpi"><b style="' + (c.blockedTasksCount?'color:var(--warn)':'') + '">' + c.blockedTasksCount + '</b><span>待授权</span></div>' +
        '<div class="ctrl-kpi"><b style="' + (c.queuedCount?'color:var(--accent)':'') + '">' + c.queuedCount + '</b><span>候投回执</span></div>' +
      '</div>' +
      '<div class="box section-panel"><div class="box-h"><span>会话</span>' + (c.live ? '<button class="btn sm" data-action="focusPane" data-pane="' + esc(c.paneId) + '">' + ic('locate','sm') + '定位</button>' : '') + '</div>' +
        '<div style="font-size:13.5px;color:var(--text-2);display:grid;gap:6px">' +
          '<div>所属项目：<b>' + esc(projectName(c.projectId)) + '</b> <span class="tag">' + (c.overriddenProject ? '临时指派' : curProj?.source === 'config' ? '已持久化' : '按目录识别') + '</span></div>' +
          '<div>Harness / 模型：<b>' + esc(harnessName(c.kind)) + (c.model ? ' · ' + esc(c.model) : '') + '</b></div>' + contextMeter(c.contextPct) +

          '<div>工作目录：<span class="mono" style="font-size:12.5px">' + esc(shortPath(c.cwd) || '—') + '</span></div>' +
          '<div>'+coordBadge(c.coordinate)+'</div>'+
        '</div>' +
        (c.live ? '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">' +
          '<button class="btn sm" data-action="openProjectModal" data-pane="' + esc(c.paneId) + '" data-proj="' + esc(c.projectId) + '" data-cwd="' + esc(c.cwd || '') + '">' + ic('folder','sm') + '换项目</button>' +
          (c.overriddenProject ? '<button class="btn sm ghost" data-action="resetPaneProject" data-pane="' + esc(c.paneId) + '">恢复目录默认</button>' : '') +
          (curProj?.source !== 'config' && (c.cwd || curProj?.root) ? '<button class="btn sm ghost" data-action="openPersistProject" data-proj="' + esc(c.projectId) + '" data-cwd="' + esc(curProj?.root || c.cwd || '') + '">持久化项目配置</button>' : '') +
        '</div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
          (!c.managed ? '<button class="btn sm primary" data-action="adoptAsController" data-pane="' + esc(c.paneId) + '" data-kind="' + esc(c.kind) + '">' + ic('shield','sm') + '接入管控（保留主控）</button>' : '') +
          '<button class="btn sm" data-action="openBindPane" data-pane="' + esc(c.paneId) + '" data-proj="' + esc(c.projectId) + '">' + ic('link','sm') + '绑定为角色</button>' +
          '<button class="btn sm" data-action="convertToWorker" data-pane="' + esc(c.paneId) + '" data-kind="' + esc(c.kind) + '" data-proj="' + esc(c.projectId) + '">' + ic('monitor','sm') + '转为临时工位</button>' +
        '</div>' : '') +
      '</div>' +
      '<div class="box section-panel"><div class="box-h"><span>回执</span>' + (controllerQueue(c) || '<span class="pill ok">通道畅通</span>') + '</div><p style="margin:0 0 12px;color:var(--text-2);font-size:13.5px">' + (!c.live ? '该主控窗格已退出，但仍有挂起回执或活跃任务关联。可在终端使用 handoff 移交控制权。' : '输入时暂缓回执。') + '</p><div style="display:flex;gap:8px;flex-wrap:wrap">' +
        (c.paused ? '<button class="btn sm primary" data-action="resumeRecipient" data-pane="' + esc(c.paneId) + '">恢复投递</button>' : '<button class="btn sm" data-action="pauseRecipient" data-pane="' + esc(c.paneId) + '">免打扰</button>') +
        '<button class="btn sm" data-action="flushPane" data-pane="' + esc(c.paneId) + '">消费队列</button>' +
        (managedEntry && !hasCtrlWorkerTask ? '<button class="btn sm danger-ghost" data-action="releasePane" data-pane="' + esc(c.paneId) + '" title="移出受管登记并关闭自动守卫，终端继续运行">移出管控</button>' : '') +
      '</div></div>' +
      (c.live ? renderPermPanel({ kind: c.kind, perm: c.perm || 'ask', nativePerm: c.nativePerm || 'unknown', workspaceMode: c.workspaceMode, nativeWorkspaceMode: c.nativeWorkspaceMode, permMode: c.permMode, target: c.paneId, paneId: c.paneId, isIdle: isCtrlIdle, managed: c.managed, adoptFirst: !c.managed, asController: true, pendingRestart: c.pendingRestart, restarting: c.restarting, lastRestartError: c.lastRestartError, hasActiveTask: hasCtrlWorkerTask }) : '');
    } else if (tab === 'managed'){
      ctrlBody = subWorkers.length ? subWorkers.map(w => {
        const wst = workerStatus(w);
        return '<div class="sub-worker-row" role="button" tabindex="0" data-action="openWorker" data-id="' + esc(w.nodeId) + '">' +
          '<div style="min-width:0;flex:1"><div style="font-weight:600;display:flex;align-items:center;gap:7px">' + (w.isRole ? ic('role','sm role-ic') : ic('monitor','sm')) + '<span>' + esc(w.name) + '</span><span class="tag">' + esc(harnessName(w.kind)) + '</span></div>' +
          '<div style="font-size:12.5px;color:var(--text-3);margin-top:2px">' + esc(w.task ? (w.task.task + ' · 第 ' + (w.task.turn || 1) + ' 轮') : w.desc) + '</div></div>' +
          '<span class="pill ' + wst.c + '"><span class="dot ' + wst.c + '"></span>' + wst.label + '</span></div>';
      }).join('') : '<div class="box section-panel" style="color:var(--text-3)">暂无下辖工位</div>';
    } else {
      const taskIds = new Set(projectTasks(c.projectId).filter(t=>t.controller?.pane===c.paneId).map(t=>t.task));
      const logs = historyRows(auditUrl,'audit').filter(e => ((e.pane_ref || e.detail) && String(e.pane_ref || e.detail).includes(c.paneId)) || (e.task && taskIds.has(e.task))).slice(0,25);
      ctrlBody = (logs.length&&state.history.get(auditUrl)?.error?historyStatus(auditUrl,''):'')+(logs.length ? '<div class="audit-list list-band">' + logs.map(e => '<div class="audit-row"><span class="audit-time mono">' + esc(fmtClock(e.at)) + '</span><span class="pill idle">' + esc(e.event) + '</span><span class="audit-detail">' + (e.task ? '<b>' + esc(e.task) + '</b> · ' : '') + esc(e.pane_ref || e.detail || '') + '</span></div>').join('') + '</div>'
        : '<div class="box section-panel" style="color:var(--text-3)">'+historyStatus(auditUrl,'暂无记录')+'</div>');
    }

    drawer.innerHTML = '<div class="dr-head"><div class="dr-handle" aria-hidden="true"></div><div class="dr-top"><div><div class="dr-crumb">' + ic('folder','sm') + esc(projectName(c.projectId)) + ' · 主控会话' + '' + '</div><div class="dr-name">' + esc(c.name) + ' <span class="pill ' + stInfo.c + '"><span class="dot ' + stInfo.c + '"></span>' + stInfo.label + '</span></div><div class="dr-desc">' + esc(harnessName(c.kind)) + ' · 管辖 ' + c.managedRolesCount + ' 角色 / ' + c.activeTasksCount + ' 活跃任务</div></div><button class="btn icon ghost" data-action="closeDrawer" aria-label="关闭">' + ic('x') + '</button></div>' +
      drawerTabs(tab,[['overview','概览'],['managed','工位 ('+subWorkers.length+')'],['activity','活动']])+
      '<div class="dr-body" id="drawer-panel" role="tabpanel" tabindex="0" aria-labelledby="drawer-tab-'+tab+'">'+ctrlBody+'</div>';
    finalizeDrawer(drawer);
    return;
  }

  const roleWorker=findWorkerByNodeId(state.drawer.nodeId);
  const selected=roleWorker?.sessions?.find(s=>s.slot===state.drawer.slot);
  const w=selected?slotWorker(roleWorker,selected):roleWorker;
  if (!w){ state.drawer = null; return renderDrawer(); }
  const st = workerStatus(w);
  const tab = state.drawer.tab || 'overview';
  const task = w.task;
  const workerTasks = tasksForWorker(w);
  const latestTask = task || workerTasks[0];
  const targetForPerm = task?.task || w.paneId || w.rawRole || w.name;
  const workerRoute=w.slot?.route || w.role?.route;
  const localPane=!workerRoute||!getSnap().route||sameUiRoute(workerRoute,getSnap().route);
  const permInfo = PERMS.find(p => p.id === w.perm) || PERMS[1];

  let bodyHtml = '';
  if (tab === 'overview'){
    if (w.quota){
      bodyHtml += '<div class="box section-panel warn"><div class="box-h"><span>'+ic('clock','sm')+' 额度阻塞</span></div>'+
        '<p>'+esc(w.quota.reason || '额度耗尽')+'</p><p class="mono">'+quotaResetMarkup(w.quota)+'</p><div>等待重置 / 手工接力</div></div>';
    } else if (w.status === 'blocked' && task){
      const diagKey = task.task + ':diag';
      if (state.fileCache[diagKey] === undefined) void loadTaskFile(task.task, 'diag', task.turn || 1);
      const diagText = state.fileCache[diagKey] || '正在加载脱敏终端诊断...';
      bodyHtml += '<div class="box section-panel warn"><div class="box-h"><span style="display:flex;align-items:center;gap:7px;color:var(--warn)">' + ic('alert') + '等待你的授权</span><span class="tag">' + esc(task.block?.kind || 'blocked') + '</span></div>' +
        '<div class="mono" style="font-size:13px">' + esc(task.block?.reason || '') + '</div>' +
        '<div class="term">' + esc(diagText) + '</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="btn primary" data-action="approveTask" data-id="' + esc(task.task) + '">' + ic('check','sm') + '批准</button>' +
          '<button class="btn" data-action="setPerm" data-target="' + esc(targetForPerm) + '" data-perm="auto-workspace">自动放行</button>' +
          '<button class="btn danger-ghost" data-action="denyTask" data-id="' + esc(task.task) + '">' + ic('x','sm') + '拒绝</button>' +
        '</div>' +
        (w.paneId ? '<div class="keybar"><span style="font-size:12.5px;color:var(--text-3);margin-right:4px">直控按键:</span>' +
          [['Enter','enter'],['Esc','esc'],['↑','up'],['↓','down'],['Tab','tab'],['Ctrl+C','ctrl+c']].map(([lbl,k]) => '<button class="keybtn" data-action="sendKey" data-target="' + esc(task.task) + '" data-key="' + k + '">' + lbl + '</button>').join('') +
        '</div><div class="term-input-row"><input id="term-text-input" aria-label="终端文本" placeholder="发送文本并回车"><button class="btn sm primary" data-action="sendTermText" data-target="' + esc(task.task) + '">发送</button></div>' : '') +
      '</div>';
    }

    bodyHtml += '<div class="box section-panel"><div class="box-h"><span>会话</span><div style="display:flex;gap:6px">' +
      (localPane && w.paneId && w.status !== 'offline' ? '<button class="btn sm" data-action="focusPane" data-pane="' + esc(w.paneId) + '">' + ic('locate','sm') + '跳转终端</button>' : '') +
      (w.role ? '<button class="btn sm primary" data-action="openSwap" data-role="' + esc(w.role.role) + '" data-proj="' + esc(w.role.project_id) + '">' + ic('swap','sm') + '换绑</button>' : '') +
      '</div></div><div style="font-size:14px;color:var(--text-2);display:grid;gap:6px">' +
      (w.bindingMode!=='pane'?'<div>'+(w.bindingMode==='headless'?'无头':'未绑定')+'</div>':'')+
      '<div>Harness <b>'+esc(harnessName(w.kind))+'</b></div>'+renderWorkerOps(w)+
      (isRolePool(w)?renderPoolSlots(roleWorker,true):'<div class="pool-actions">'+maintenanceButtons({
        pane_id:w.paneId,live:w.bindingMode==='pane'&&w.status!=='offline',agent_status:w.status,
        active_task:task?.task,route:w.role?.route || w.pane?.route,kind:w.kind,
      },w)+'</div>')+
    '</div></div>';

    if (w.bindingMode !== 'unbound' && localPane){
      const isWorkerIdle = w.bindingMode === 'pane' && (w.status === 'idle' || w.status === 'done');
      bodyHtml += renderPermPanel({
        kind: w.kind, perm: w.perm, nativePerm: w.nativePerm, workspaceMode: w.workspaceMode, nativeWorkspaceMode: w.nativeWorkspaceMode, permMode: w.permMode,
        target: targetForPerm, paneId: w.bindingMode === 'pane' ? w.paneId : '',
        isIdle: isWorkerIdle, managed: true, adoptFirst: false, isHeadless: w.bindingMode === 'headless',
        pendingRestart: w.pendingRestart, restarting: w.restarting, lastRestartError: w.lastRestartError, hasActiveTask: Boolean(task)
      });
    }

    bodyHtml += '<div class="box section-panel"><div class="box-h"><span>' + (task ? '当前任务 · ' + esc(task.task) : latestTask ? '最近任务 · ' + esc(latestTask.task) : '任务') + '</span>' + (latestTask ? '<button class="btn sm ghost" data-action="drawerTab" data-tab="mail">信箱</button>' : '') + '</div>' +
      (task ? '<div style="font-size:13.5px;color:var(--text-2);margin-bottom:10px">状态：<b>' + esc(task.state) + '</b> · 第 ' + esc(task.turn || 1) + ' 轮' + (task.note ? ' · ' + esc(task.note) : '') + '</div>'
        : latestTask ? '<div style="font-size:13.5px;color:var(--text-2);margin-bottom:10px">最近状态：<b>' + esc(latestTask.state) + '</b> · 共 ' + esc(latestTask.turn || 1) + ' 轮' + (workerTasks.length > 1 ? '（共 ' + workerTasks.length + ' 条任务记录）' : '') + '</div>'
        : '<div style="font-size:13.5px;color:var(--text-3);margin-bottom:10px">当前无活跃任务，可直接派发新任务。</div>') +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        (!task && latestTask ? '<button class="btn sm primary" data-action="openDispatch" data-target="' + esc(w.role ? w.role.role : (w.paneId || '')) + '" data-proj="' + esc(w.projectId) + '" data-task="' + esc(latestTask.task) + '">' + ic('send','sm') + '续写第 ' + (Number(latestTask.turn || 1) + 1) + ' 轮</button>' : '') +
        '<button class="btn sm ' + (!task && latestTask ? '' : 'primary') + '" data-action="openDispatch" data-target="' + esc(w.role ? w.role.role : (w.paneId || '')) + '" data-proj="' + esc(w.projectId) + '">' + ic('send','sm') + (task ? '派发新任务' : '派发任务') + '</button>' +
        (task ? '<button class="btn sm" data-action="finishTask" data-id="' + esc(task.task) + '">' + ic('check','sm') + '验收结单</button><button class="btn sm danger-ghost" data-action="cancelTask" data-id="' + esc(task.task) + '">取消任务</button>' : '') +
        (!w.role && w.paneId && w.status !== 'offline' ? '<button class="btn sm" data-action="openProjectModal" data-pane="' + esc(w.paneId) + '" data-proj="' + esc(w.projectId) + '" data-cwd="' + esc(w.pane?.cwd || '') + '">' + ic('folder','sm') + '切换项目</button>' : '') +
        (!w.role && w.paneId && w.pane?.overridden_project ? '<button class="btn sm ghost" data-action="resetPaneProject" data-pane="' + esc(w.paneId) + '">恢复目录默认</button>' : '') +
        (!w.role && w.paneId ? '<button class="btn sm" data-action="openBindPane" data-pane="' + esc(w.paneId) + '" data-proj="' + esc(w.projectId) + '">绑角色</button>' : '') +
        (!w.role && w.paneId && !task ? '<button class="btn sm danger-ghost" data-action="releasePane" data-pane="' + esc(w.paneId) + '" title="移出受管登记，Herdr 终端继续运行">移出管控</button>' : '') +
        (w.role && w.bindingMode !== 'unbound' && !isRolePool(w) ? '<button class="btn sm danger-ghost" data-action="unbindRole" data-role="' + esc(w.role.role) + '" data-proj="' + esc(w.role.project_id) + '">解绑会话</button>' : '') +
        (w.role && (w.role.source !== 'config' || (getSnap().projects || []).find(p => p.project_id === w.role.project_id)?.config_managed) ? '<button class="btn sm danger-ghost" data-action="removeRole" data-role="' + esc(w.role.role) + '" data-proj="' + esc(w.role.project_id) + '">移除角色</button>' : '') +
      '</div></div>';
  } else if (tab === 'mail'){
    const mailTask = workerTasks.find(t => t.task === state.drawer.taskId) || task || workerTasks[0];
    if (!mailTask){
      bodyHtml = '<div class="box section-panel" style="color:var(--text-3)">'+historyStatus(tasksUrl(w.projectId),'暂无信箱')+'</div>';
    } else {
      const maxTurn = Math.max(1, Number(mailTask.turn || 1));
      const curTurn = Math.min(maxTurn, Math.max(1, Number(state.drawer.turn || maxTurn)));
      const bKey = mailTask.task + ':brief:' + curTurn, oKey = mailTask.task + ':out:' + curTurn;
      if (state.fileCache[bKey] === undefined) void loadTaskFile(mailTask.task, 'brief', curTurn);
      if (state.fileCache[oKey] === undefined) void loadTaskFile(mailTask.task, 'out', curTurn);
      let btns = '';
      for (let i = 1; i <= maxTurn; i++) btns += '<button class="btn sm ' + (i===curTurn?'primary':'') + '" data-action="drawerTurn" data-task="' + esc(mailTask.task) + '" data-turn="' + i + '">第 ' + i + ' 轮</button>';
      const taskSel = workerTasks.length > 1
        ? '<select id="mail-task-select" class="mail-select">' + workerTasks.map(t => '<option value="' + esc(t.task) + '"' + (t.task===mailTask.task?' selected':'') + '>' + esc(t.task + ' · ' + t.state + ' (共 ' + (t.turn || 1) + ' 轮)') + '</option>').join('') + '</select>'
        : '<span class="tag mono">' + esc(mailTask.task) + ' · ' + esc(mailTask.state) + '</span>';
      bodyHtml = '<div class="mail-bar">' + taskSel + '<button class="btn sm ghost" data-action="refreshMail" data-task="' + esc(mailTask.task) + '" data-turn="' + curTurn + '">' + ic('refresh','sm') + '刷新</button></div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">' + btns + '</div>' +
        '<div class="box section-panel"><div class="box-h"><span>任务书（' + esc(mailTask.task) + ' · t' + curTurn + '-brief.md）</span></div><div class="mail-pre">' + esc(state.fileCache[bKey] ?? '正在加载...') + '</div></div>' +
        '<div class="box section-panel"><div class="box-h"><span>交付回执（' + esc(mailTask.task) + ' · t' + curTurn + '-reply.md）</span></div><div class="mail-pre">' + esc(state.fileCache[oKey] ?? '正在加载...') + '</div></div>';
    }
  } else {
    const taskIds = new Set(workerTasks.map(t => t.task));
    const logs = historyRows(auditUrl,'audit').filter(e => e.task && taskIds.has(e.task)).slice(0,20);
    bodyHtml = (logs.length&&state.history.get(auditUrl)?.error?historyStatus(auditUrl,''):'')+(logs.length ? '<div class="audit-list list-band">' + logs.map(e => '<div class="audit-row"><span class="audit-time mono">' + esc(fmtClock(e.at)) + '</span><span class="pill idle">' + esc(e.event) + '</span><span class="audit-detail">' + (e.task ? '<b>' + esc(e.task) + '</b> · ' : '') + esc(e.pane_ref || e.detail || '') + '</span></div>').join('') + '</div>'
      : '<div class="box section-panel" style="color:var(--text-3)">'+historyStatus(auditUrl,'暂无记录')+'</div>');
  }

  if(tab==='mail'&&workerTasks.length&&state.history.get(tasksUrl(w.projectId))?.error){
    bodyHtml=historyStatus(tasksUrl(w.projectId),'')+bodyHtml;
  }
  drawer.innerHTML = '<div class="dr-head"><div class="dr-handle" aria-hidden="true"></div><div class="dr-top"><div>' +
    '<div class="dr-crumb">' + ic('folder','sm') + esc(projectName(w.projectId)) + ' · ' + (w.role ? '项目角色' : '受管工位') + '' + '</div>' +
    '<div class="dr-name">' + (w.isRole ? ic('role','role-ic') : ic('monitor','sm')) + '<span>' + esc(w.name) + '</span> <span class="pill ' + st.c + '"><span class="dot ' + st.c + '"></span>' + st.label + '</span></div>' +
    '<div class="dr-desc">' + esc(w.desc) + '</div>' +
    '</div><button class="btn icon ghost" data-action="closeDrawer" aria-label="关闭">' + ic('x') + '</button></div>' +
    drawerTabs(tab,[['overview','概览'],['mail','信箱'+(workerTasks.length?' ('+workerTasks.length+')':'')],['activity','活动']])+
    '<div class="dr-body" id="drawer-panel" role="tabpanel" tabindex="0" aria-labelledby="drawer-tab-'+tab+'">'+bodyHtml+'</div>';
  finalizeDrawer(drawer);
}

function openModal(title, bodyHtml, footerHtml){
  modalOpener=document.activeElement;
  modalOpenerKey=focusKey(modalOpener);
  document.getElementById('modal-root').innerHTML =
    '<div class="modal-back" data-backdrop="modal">' +
      '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">' +
        '<div class="modal-h"><span id="modal-title">' + title + '</span><button class="btn icon ghost" data-action="closeModal" aria-label="关闭">' + ic('x') + '</button></div>' +
        '<div class="modal-b">' + bodyHtml + '</div>' +
        '<div class="modal-f">' + footerHtml + '</div>' +
      '</div>' +
    '</div>';
  syncOverlayLock();
  const modal=document.querySelector('#modal-root .modal');
  enhanceControls(modal);
  (modal.querySelector('input,select,textarea') || modal.querySelector('button'))?.focus();
}
function closeModal(){
  document.getElementById('modal-root').innerHTML='';
  syncOverlayLock();
  if (modalOpener?.isConnected) modalOpener.focus({preventScroll:true});
  else if (modalOpenerKey) focusByKey(modalOpenerKey);
  if (state.drawer&&document.activeElement===document.body) document.querySelector('#drawer [data-action="closeDrawer"]')?.focus();
}

function openForceRestartModal(paneId, permVal, kind, wsMode){
  const targetLabel = permVal + (permVal === 'auto-workspace' && wsMode ? ' · ' + wsMode : '');
  openModal('强制中断并重启会话',
    '<div class="box section-panel warn" style="margin-bottom:14px"><b>将中断目标窗格当前回合，并通过分级退出（Esc / Ctrl+C / ' + (kind === 'pi' ? '/quit' : '/exit') + ' / Ctrl+D）返回 Shell 后以原生参数重启。</b><div style="font-size:13px;color:var(--text-2);margin-top:4px">若新权限启动失败，系统会自动回退并拉回原权限与原对话上下文。</div></div>' +
    '<div style="font-size:13.5px;color:var(--text-2);display:grid;gap:6px"><div>目标窗格：<b class="mono">' + esc(paneId) + '</b>（' + esc(harnessName(kind)) + '）</div><div>目标原生权限：<b class="mono">' + esc(targetLabel) + '</b></div></div>',
    '<button class="btn" data-action="closeModal">取消</button><button class="btn danger" data-action="confirmForceRestart" data-pane="' + esc(paneId) + '" data-perm="' + esc(permVal) + '" data-kind="' + esc(kind) + '" data-ws-mode="' + esc(wsMode || '') + '">' + ic('refresh','sm') + '确认强制中断并重启</button>'
  );
}

function openStopModal(){
  const activeCount = (getSnap().tasks || []).filter(t => !TERMINAL_STATES.has(t.state)).length;
  openModal('停止服务',
    (activeCount ? '<div class="box section-panel warn" style="margin-bottom:14px"><b>注意：当前仍有 ' + activeCount + ' 个活跃任务。</b><div style="font-size:13px;color:var(--text-2);margin-top:4px">停止 Daemon 不会关闭 Herdr 终端窗格，但会中止回执队列投递与本控制台监听。</div></div>' : '<p style="margin:0 0 10px">当前无活跃任务，可以安全停止后台 Daemon。</p>') +
    '<p style="margin:0;font-size:13.5px;color:var(--text-3)">停止后页面将断开连接且不再自动重连；CLI 中也可随时使用 <code>chflow stop</code> 或 <code>chflow quit</code>。</p>',
    '<button class="btn" data-action="closeModal">取消</button><button class="btn danger" data-action="confirmStopDaemon" data-force="' + (activeCount ? '1' : '0') + '">' + ic('power','sm') + (activeCount ? '强制停止服务' : '确认停止服务') + '</button>'
  );
}

function syncSwapModalFields(){
  const mode = document.getElementById('sw-mode')?.value || 'spawn';
  const paneField = document.getElementById('sw-pane-field');
  const kindSel = document.getElementById('sw-kind');
  const closeOldRow = document.getElementById('sw-close-old-row');
  if (paneField) paneField.style.display = mode === 'pane' ? 'block' : 'none';
  if (closeOldRow) closeOldRow.style.display = mode === 'spawn' || mode === 'pane' ? 'flex' : 'none';
  const layout=document.getElementById('sw-layout');
  if (layout) layout.style.display=mode==='spawn'?'block':'none';
  if (kindSel){
    const agyOpt = kindSel.querySelector('option[value="agy"]');
    if (agyOpt) agyOpt.disabled = mode === 'headless';
    if (mode === 'headless' && kindSel.value === 'agy') kindSel.value = 'codex';
  }
}

function openSwapModal(role,projectId,add=false){
  const r=(getSnap().roles || []).find(x=>x.role===role&&x.project_id===projectId);
  const slots=r?.sessions || [];
  const starting=r?.binding_mode==='unbound'||add;
  const title=add?'增加角色槽位':starting?'绑定或启动角色':'热替换角色会话';
  const unm=(getSnap().unmanaged_live_agents || []).filter(p=>!p.is_controller);
  openModal(title+' · '+esc(role),
    '<div class="field"><label for="sw-mode">绑定方式</label><select id="sw-mode"><option value="spawn">新开 Herdr 交互窗格并绑定</option>'+
      (!add&&slots.length<=1?'<option value="headless">切换至无头执行器 (Headless)</option>':'')+
      (unm.length?'<option value="pane">绑定已有在线会话</option>':'')+'</select></div>'+
    (unm.length?'<div class="field" id="sw-pane-field" style="display:none"><label for="sw-pane">选择在线会话</label><select id="sw-pane">'+
      unm.map(a=>'<option value="'+esc(a.pane_id)+'">'+esc(paneTitle(a)+' · '+a.pane_id)+'</option>').join('')+'</select></div>':'')+
    (!starting&&slots.length>1?'<div class="field"><label for="sw-slot">替换槽位</label><select id="sw-slot">'+
      slots.map(s=>'<option value="'+esc(s.slot)+'"'+(s.active_task?' disabled':'')+'>#'+esc(s.slot)+' · '+esc(s.pane_id)+(s.active_task?' · 执行中':'')+'</option>').join('')+'</select></div>':'')+
    (starting?'<div class="field" id="sw-layout"><label for="sw-place">窗格布局</label><select id="sw-place"><option value="">沿用角色默认布局</option><option value="split">分屏</option><option value="tab">新标签</option><option value="workspace">新工作区</option></select></div>':'')+
    '<div class="field-row"><div class="field"><label for="sw-kind">目标 Harness</label><select id="sw-kind"><option value="">沿用角色默认</option>'+
      ['codex','claude','pi','agy'].map(k=>'<option value="'+k+'">'+harnessName(k)+'</option>').join('')+'</select></div>'+
    '<div class="field"><label for="sw-model">模型（可选）</label><input id="sw-model" placeholder="'+esc(r?.default_model || '沿用角色默认')+'"></div></div>'+
    (!starting?'<label class="check-row" id="sw-close-old-row"><input type="checkbox" id="sw-close-old" checked> 替换完成后关闭旧的空闲窗格</label>':''),
    '<button class="btn" data-action="closeModal">取消</button><button class="btn primary" data-action="confirmSwap" data-add="'+(add?'1':'0')+
      '" data-start="'+(starting?'1':'0')+'" data-role="'+esc(role)+'" data-proj="'+esc(projectId)+'">'+esc(title)+'</button>'
  );
  document.getElementById('sw-mode').addEventListener('change',syncSwapModalFields);
  syncSwapModalFields();
}

function openResetModal(btn){
  const {pane,proj,kind,machine,session}=btn.dataset;
  openModal('新开会话 · '+esc(pane),
    '<p>新会话将使用原工位并清除当前上下文。需要保留对话时，可以先压缩上下文。</p>',
    '<button class="btn" data-action="closeModal">取消</button><button class="btn danger" data-action="resetPane"'+
      paneActionData({pane_id:pane,kind,route:{machine,session}},{projectId:proj})+'>清除上下文并重启</button>');
}

function openNewRoleModal(){
  const snap = getSnap();
  const projs = snap.projects || [];
  const globals = snap.global_roles || [];
  const defProj = state.project !== 'all' ? state.project : (projs[0]?.project_id || '');
  const tmplHtml = globals.length ? '<div class="tmpl-strip"><span style="font-size:12.5px;color:var(--text-3);display:inline-flex;align-items:center;gap:5px">' + ic('globe','sm') + '全局模板（点击填充）:</span>' +
    globals.map(g => '<button type="button" class="tmpl-chip" data-action="fillGlobalTemplate" data-role="' + esc(g.role) + '">' + ic('role','sm role-ic') + esc(g.role) + ' <span style="color:var(--text-3)">' + esc(harnessName(g.default_kind || 'codex')) + '</span></button>').join('') + '</div>' : '';

  openModal('新建角色',
    tmplHtml +
    '<div class="field" id="nr-proj-field"><label>所属项目</label><select id="nr-proj">' + (projs.length ? projs.map(p => '<option value="' + esc(p.project_id) + '" ' + (p.project_id===defProj?'selected':'') + '>' + esc(p.name) + '</option>').join('') : '<option value="">当前默认项目</option>') + '</select></div>' +
    '<div class="field-row"><div class="field"><label>角色名（小写字母/数字/-）</label><input id="nr-name" placeholder="implementer"></div><div class="field"><label>默认 Harness</label><select id="nr-kind"><option value="codex">Codex</option><option value="claude">Claude Code</option><option value="pi">Pi</option><option value="agy">Antigravity</option></select></div></div>' +
    '<div class="field"><label>职责说明</label><input id="nr-desc" placeholder="功能实现、重构与回归测试"></div>' +
    '<div class="field-row"><div class="field"><label>默认权限档位</label><select id="nr-perm"><option value="auto-workspace">auto-workspace（工作区自动）</option><option value="auto">auto（Harness 原生 Auto）</option><option value="readonly">readonly（只读）</option><option value="ask">ask（逐项询问）</option><option value="yolo">yolo（完全放行）</option></select></div><div class="field"><label>默认模型（可选）</label><input id="nr-model" placeholder="留空用默认"></div></div>' +
    '<div class="field-row"><div class="field"><label for="nr-slots">会话槽位上限</label><input type="number" id="nr-slots" min="1" max="16" value="1"></div>'+
    '<div class="field"><label for="nr-retries">最大重试次数</label><input type="number" id="nr-retries" min="0" max="100" placeholder="沿用默认"></div></div>'+
    '<div class="field"><label for="nr-attended">出席模式</label><select id="nr-attended"><option value="">沿用默认</option><option value="attended">有人在场</option><option value="unattended">无人值守</option></select></div>'+
    '<label class="check-row"><input type="checkbox" id="nr-wt" checked> 默认启用独立 Worktree</label>' +
    '<label class="check-row"><input type="checkbox" id="nr-global"> 保存为全局模板</label>',
    '<button class="btn" data-action="closeModal">取消</button><button class="btn primary" data-action="confirmNewRole">保存角色</button>'
  );
  const gCheck = document.getElementById('nr-global');
  const pField = document.getElementById('nr-proj-field');
  if (gCheck && pField) gCheck.addEventListener('change', () => { pField.style.display = gCheck.checked ? 'none' : 'block'; });
}

function openDispatchModal(preTarget, preProj, preTask){
  const snap = getSnap();
  const roles = snap.roles || [];
  const globals = snap.global_roles || [];
  const panes = snap.managed_panes || [];
  const unm = snap.unmanaged_live_agents || [];
  const defProj = preProj || (state.project !== 'all' ? state.project : (snap.projects?.[0]?.project_id || ''));

  const encOpt = obj => esc(JSON.stringify(obj));
  const opts = [];
  for (const r of roles){
    const sel = preTarget === r.role && (!preProj || preProj === r.project_id) ? 'selected' : '';
    opts.push('<option value="' + encOpt({ kind: 'role', harness: r.kind || r.default_kind, project: r.project_id, target: r.role }) + '" ' + sel + '>项目角色 · ' + esc(projectName(r.project_id) + ' / ' + r.role + ' (' + (ST[r.agent_status]?.label || r.binding_mode) + ')') + '</option>');
  }
  const existingRoleNames = new Set(roles.filter(r => !defProj || r.project_id === defProj).map(r => r.role));
  for (const g of globals){
    if (existingRoleNames.has(g.role)) continue;
    opts.push('<option value="' + encOpt({ kind: 'global_role', harness: g.default_kind || 'codex', project: defProj, target: g.role }) + '">全局模板 · ' + esc(g.role + ' (' + harnessName(g.default_kind || 'codex') + ' · 自动启用)') + '</option>');
  }
  for (const p of panes.filter(x => !x.role)){
    const sel = preTarget === p.pane_id ? 'selected' : '';
    opts.push('<option value="' + encOpt({ kind: 'pane', harness: p.kind, project: p.project_id, target: p.pane_id }) + '" ' + sel + '>受管工位 · ' + esc(paneTitle(p) + (paneLoc(p) ? ' (' + paneLoc(p) + ')' : '')) + '</option>');
  }
  for (const a of unm){
    const sel = preTarget === a.pane_id ? 'selected' : '';
    opts.push('<option value="' + encOpt({ kind: 'unmanaged', harness: a.kind, project: a.project_id, target: a.pane_id }) + '" ' + sel + '>手动会话 · ' + esc(paneTitle(a) + (paneLoc(a) ? ' (' + paneLoc(a) + ')' : '') + ' · 派发并转为工位') + '</option>');
  }

  openModal(preTask ? ('续写任务 · ' + esc(preTask)) : '派发任务',
    '<div class="field"><label>目标角色、全局模板或在线会话</label><select id="dp-target">' + (opts.length ? opts.join('') : '<option value="">请先创建角色或启动一个在线会话</option>') + '</select></div>' +
    '<div class="field"><label>任务 ID（选填：留空新建第 1 轮；填已有任务 ID 将续写进入下一轮）</label><input id="dp-task" value="' + esc(preTask || '') + '" placeholder="留空自动生成，如 feat-auth"></div>' +
    '<div class="field"><label>任务书正文（将自动写入 .chflow/ 文件信箱）</label><textarea id="dp-brief" placeholder="清晰描述目标、验收标准与可写范围..."></textarea></div>' +
    '<label class="check-row"><input type="checkbox" id="dp-spawn" checked> 若角色处于待命或来自全局模板，自动按预设拉起并绑定</label>',
    '<button class="btn" data-action="closeModal">取消</button><button class="btn primary" data-action="confirmDispatch">' + ic('send','sm') + (preTask ? '发送下一轮' : '立即派发') + '</button>'
  );
}

function openBindPaneModal(paneId, projectId){
  const pm = findPaneMeta(paneId);
  const allRoles = (getSnap().roles || []).slice().sort((a, b) => (a.project_id === projectId ? -1 : b.project_id === projectId ? 1 : a.project_id.localeCompare(b.project_id)));
  const globals = getSnap().global_roles || [];
  const existingNames = new Set(allRoles.filter(r => r.project_id === projectId).map(r => r.role));
  const choices = [
    ...allRoles.map(r => '<option value="' + esc(JSON.stringify({ project: r.project_id, role: r.role })) + '">项目角色 · ' + esc(projectName(r.project_id) + ' / ' + r.role) + '</option>'),
    ...globals.filter(g => !existingNames.has(g.role)).map(g => '<option value="' + esc(JSON.stringify({ project: projectId || '', role: g.role })) + '">全局模板 · ' + esc(g.role + ' (启用至 ' + projectName(projectId) + ')') + '</option>')
  ];
  openModal('绑定会话「' + esc(pm ? paneTitle(pm) : paneId) + '」到角色',
    choices.length
      ? '<div class="field"><label>选择目标项目角色或全局模板</label><select id="bp-role">' + choices.join('') + '</select></div>'
      : '<p style="margin:0;color:var(--text-2)">当前暂无可用角色或全局模板，请先点击「新建角色」。</p>',
    '<button class="btn" data-action="closeModal">取消</button>' + (choices.length ? '<button class="btn primary" data-action="confirmBindPane" data-pane="' + esc(paneId) + '" data-kind="' + esc(pm?.kind || '') + '">确认绑定</button>' : '')
  );
}

function openProjectModal(paneId, curProjId, paneCwd){
  const snap = getSnap();
  const pm = findPaneMeta(paneId);
  const projs = snap.projects || [];
  const dir = paneCwd || pm?.cwd || '';
  const curProj = projs.find(p => p.project_id === curProjId);
  const defaultId = (curProjId || folderBase(dir) || 'project').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const projOpts = [
    ...projs.map(p => '<option value="' + esc(p.project_id) + '"' + (p.project_id === curProjId ? ' selected' : '') + '>' + esc(p.name + ' (' + p.project_id + ')') + (p.source === 'config' ? ' · 已持久化' : '') + '</option>'),
    '<option value="__custom__">+ 新建自定义项目 ID...</option>'
  ].join('');
  openModal('换项目 · ' + esc(pm ? paneTitle(pm) : paneId),
    '<div class="field"><label>目标项目</label><select id="ap-proj">' + projOpts + '</select></div>' +
    '<div class="field" id="ap-custom-field" style="display:none"><label>新项目 ID（字母/数字/.-_）</label><input id="ap-custom" placeholder="例如 my-service" value=""></div>' +
    (dir ? '<label class="check-row"><input type="checkbox" id="ap-persist"> 同时将该目录持久化写入 <span class="mono">.chflow/project.yaml</span>（固化归属与角色配置）</label>' +
      '<div class="field" id="ap-persist-name-field" style="display:none;margin-top:10px"><label>持久化项目显示名</label><input id="ap-persist-name" value="' + esc(curProj?.name || folderBase(dir) || defaultId) + '" placeholder="项目显示名称"><div style="font-size:12.5px;color:var(--text-3);margin-top:4px">将写入 <span class="mono">' + esc(shortPath(dir)) + '/.chflow/project.yaml</span>，并自动排除于 .git/info/exclude；之后启动该目录会话将自动识别并绘制角色。</div></div>' : '') +
    '<p style="margin:10px 0 0;font-size:12.5px;color:var(--text-3)">未勾选持久化时，归属变更仅对当前会话生效；会话退出或同窗格开启新会话后自动失效，绝不污染其他项目。</p>',
    '<button class="btn" data-action="closeModal">取消</button>' +
    '<button class="btn ghost" data-action="resetPaneProject" data-pane="' + esc(paneId) + '">恢复目录默认</button>' +
    '<button class="btn primary" data-action="confirmAssignProject" data-pane="' + esc(paneId) + '" data-cwd="' + esc(dir) + '">应用项目归属</button>'
  );
}

function openPersistProjectModal(cwd, curProjId){
  const snap = getSnap();
  const proj = (snap.projects || []).find(p => p.project_id === curProjId);
  const root = cwd || proj?.root || '';
  const suggestedId = (folderBase(root) || curProjId || 'project').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const suggestedName = proj?.name || folderBase(root) || suggestedId;
  openModal('持久化项目配置（.chflow/project.yaml）',
    '<div class="field"><label>项目根目录</label><input id="pp-cwd" value="' + esc(root) + '" readonly style="opacity:.8"></div>' +
    '<div class="field-row"><div class="field"><label>项目 ID（稳定标识）</label><input id="pp-id" value="' + esc(suggestedId) + '" placeholder="my-project"></div>' +
    '<div class="field"><label>项目显示名称</label><input id="pp-name" value="' + esc(suggestedName) + '" placeholder="My Project"></div></div>' +
    '<p style="margin:4px 0 0;font-size:13px;color:var(--text-2)">将把项目 ID、名称及当前项目已配置角色写入 <span class="mono">.chflow/project.yaml</span>（并自动加入 <span class="mono">.git/info/exclude</span>）。此后在此目录或子目录启动会话将自动确认项目归属并同步绘制角色视图；后续增删改角色也将自动回写。</p>',
    '<button class="btn" data-action="closeModal">取消</button><button class="btn primary" data-action="confirmPersistProject">' + ic('check','sm') + '写入并持久化</button>'
  );
}
`;

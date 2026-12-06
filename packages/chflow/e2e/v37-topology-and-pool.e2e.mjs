import assert from 'node:assert/strict';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFixture, eventually } from './fake-herdr.mjs';

const restartEnv = { CHFLOW_EXIT_GRACE_MS: '70', CHFLOW_EXIT_STEP_MS: '45', CHFLOW_SHELL_SETTLE_MS: '15' };

async function command(fx, args, options, exit = 0) {
  const { code, stdout, stderr, json } = await fx.cli(args, options);
  assert.equal(code, exit, args.join(' ') + ': ' + stdout + stderr);
  return json;
}

async function web(fx) {
  const meta = await command(fx, ['daemon', 'status']);
  const url = (meta.data ?? meta).ui_url;
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const token = (await page.text()).match(/"csrfToken"\s*:\s*"([0-9a-f]{64})"/)?.[1];
  assert.ok(token);
  return {
    async read(path) {
      const response = await fetch(url + path);
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.ok, true);
      return body.data;
    },
    async action(action, target, opts = {}) {
      const response = await fetch(url + '/api/action', {
        method: 'POST',
        headers: { Origin: url, 'X-Chflow-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, target, opts }),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.ok, true);
      return body.data;
    },
  };
}

const health = (fx, ...flags) => command(fx, ['health', ...flags]);
const send = (fx, target, task, ...flags) => command(fx, ['send', target, '--task', task, '--brief', task, ...flags]);
const reply = (fx, task, status = '--ok') => command(fx,
  ['reply', task.task, '--attempt', task.attempt, status, '--body', 'Fixture result'], { pane: task.pane_id });

function database(fx, query) {
  const db = new DatabaseSync(join(fx.stateDir, 'state.sqlite3'), { readOnly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

test('v3.7 unnamed sessions and role names reconcile with live controller labels', { timeout: 20_000 }, async t => {
  const fx = await createFixture(t, { env: { ...restartEnv, CHFLOW_SETTLE_MS: '60000' } });
  const raw = 'w1:p51', reviewer = 'w1:p52', other = 'w1:p53';
  await mkdir(join(fx.workspace, '.chflow'));
  await writeFile(join(fx.workspace, '.chflow', 'project.yaml'),
    'project: topology-app\nroles:\n  inspector:\n    kind: codex\n    model: sample-review\n    effort: high\n    perm: readonly\n');
  fx.herdr.setAgent(fx.caller, { agent: 'codex', name: 'codex-112233', agent_status: 'working' });
  fx.herdr.addAgent(raw, { name: undefined, agent: 'agy', agent_session: { kind: 'id', value: 'fixture-session' } });
  fx.herdr.addAgent(reviewer, { name: 'external-reviewer', agent: 'codex' });
  fx.herdr.addAgent(other);

  const adopted = await command(fx, ['adopt', raw, '--attended']);
  assert.equal(adopted.alias, raw);
  assert.equal(adopted.controller.label, fx.caller);
  assert.ok(!fx.herdr.agents.get(raw).name);
  const restarted = await command(fx, ['switch', raw, '--restart', '--attended', '--timeout', '4']);
  assert.equal(restarted.restarted, true);
  assert.equal(restarted.alias, raw);
  assert.equal(restarted.controller.label, fx.caller);
  assert.ok(!fx.herdr.agents.get(raw).name);

  const bound = await command(fx, ['role', 'bind', 'inspector', '--pane', reviewer]);
  assert.equal(bound.model, 'sample-review');
  assert.equal(bound.effort, 'high');
  assert.equal(bound.perm, 'readonly');
  assert.equal(bound.configured_model, 'sample-review');
  assert.equal(bound.model_source, 'role_default');
  assert.equal(fx.herdr.agents.get(reviewer).name, 'inspector');
  assert.ok(fx.herdr.requests.some(r => r.method === 'agent.rename' && r.pane === reviewer));

  const done = await send(fx, 'inspector', 'review-done');
  await reply(fx, done);
  const active = await send(fx, other, 'review-active');
  const before = await health(fx);
  assert.equal(before.tasks.find(t => t.task === active.task).controller.label, fx.caller);
  assert.equal(before.queue.find(e => e.task === done.task).recipient.label, fx.caller);

  fx.herdr.setAgent(fx.caller, { name: 'review-lead' });
  const after = await health(fx);
  assert.equal(after.managed_panes.find(p => p.pane_id === raw).controller.label, 'review-lead');
  assert.equal(after.roles.find(r => r.role === 'inspector').controller.label, 'review-lead');
  assert.equal(after.tasks.find(t => t.task === active.task).controller.label, 'review-lead');
  assert.equal(after.queue.find(e => e.task === done.task).recipient.label, 'review-lead');
});

test('v3.7 list keeps unclosed work and splits hot snapshots from history', { timeout: 25_000 }, async t => {
  const fx = await createFixture(t, { env: { CHFLOW_UI_PORT: '0', CHFLOW_DEBOUNCE_MS: '20' } });
  fx.herdr.setAgent(fx.caller, { promptStatus: 'idle' });
  const worker = 'w1:p60';
  fx.herdr.addAgent(worker, { name: undefined });
  await command(fx, ['adopt', worker]);
  await command(fx, ['role', 'set', 'reviewer', '--kind', 'pi']);
  await fx.writeExecutable('claude', '#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on("end",()=>console.log(JSON.stringify({type:"result",result:"done"})));\n');
  const run = async task => command(fx, ['run', '--kind', 'claude', '--task', task, '--brief', task, '--controller', fx.caller]);
  const closed = [];
  for (let n = 1; n <= 12; n++) {
    const finished = await run('closed-' + n);
    await command(fx, ['finish', finished.task, '--ok']);
    closed.push(finished.task);
  }
  const open = await run('awaiting-finish');
  const ui = await web(fx);
  await eventually(async () => (await ui.read('/api/snapshot')).queue.length === 0,
    { message: 'Fixture receipts did not drain before measuring the hot payload' });

  const hot = [
    ['status'],
    ['health'],
    ['list', '--panes'],
  ];
  for (const args of hot) {
    const actual = await fx.cli(args);
    assert.equal(actual.code, 0, actual.stderr);
    assert.ok(Buffer.byteLength(actual.stdout) < 8 * 1024, args.join(' ') + ' exceeded the hot JSON budget');
    assert.equal(actual.json.audit, undefined);
    assert.deepEqual(actual.json.tasks.map(row => row.task), [open.task]);
    assert.equal(actual.json.tasks[0].state, 'succeeded');
    assert.notEqual(actual.json.tasks[0].finished, true);
    assert.ok(actual.json.tasks[0].controller);
    assert.ok(!Object.hasOwn(actual.json.tasks[0], 'caller'));
    assert.ok(!Object.hasOwn(actual.json.tasks[0], 'return_route'));
  }
  const all = await command(fx, ['status', '--recent', '12']);
  assert.deepEqual(all.tasks.map(row => row.task), [open.task, ...closed.reverse()]);
  assert.ok(all.tasks.every((row, i) => i === 0 || row.startedAt <= all.tasks[i - 1].startedAt));
  const list = await command(fx, ['list']);
  assert.ok(list.managed_panes.some(p => p.pane_id === worker && p.adopted));
  assert.deepEqual(list.tasks.map(row => row.task), [open.task]);
  const details = await command(fx, ['inspect', open.task]);
  assert.deepEqual(details.caller, details.controller);
  assert.deepEqual(details.return_route, details.controller);

  const { audit } = await command(fx, ['audit', '--limit', '5']);
  assert.equal(audit.length, 5);
  assert.ok(audit.every((row, i) => i === 0 || row.id < audit[i - 1].id));
  assert.equal((await ui.read('/api/snapshot')).audit, undefined);
  assert.deepEqual((await ui.read('/api/audit?limit=5')).audit.map(row => row.id), audit.map(row => row.id));
  const project = encodeURIComponent(list.current_project);
  const history = await ui.read('/api/tasks?state=all&limit=2&project=' + project);
  assert.deepEqual(history.tasks.map(row => row.task), [open.task, closed[0]]);
  const receipts = await ui.read('/api/queue?all=1');
  const lastReceipt = receipts.queue.find(row => row.task === closed[0] && row.type === 'result');
  assert.ok(lastReceipt);
  assert.ok(['delivered', 'superseded_by_terminal'].includes(lastReceipt.state), lastReceipt.state);
  const brief = await health(fx, '--brief');
  assert.equal(brief.tasks[0].task, open.task);
  assert.ok(!Object.hasOwn(brief.tasks[0], 'launch'));
  assert.ok(!Object.hasOwn(brief, 'controller_views'));
  const roles = await command(fx, ['role', 'list', '--brief']);
  assert.deepEqual(roles.roles.map(role => role.role), ['reviewer']);
  assert.ok(!Object.hasOwn(roles.roles[0], 'binding_mode'));
});

test('v3.7 topology separates matched roles and observed panes from real controllers', { timeout: 16_000 }, async t => {
  const fx = await createFixture(t, { env: {
    CHFLOW_UI_PORT: '0', CHFLOW_FOCUS_DEFER: '1', CHFLOW_TYPING_QUIET_MS: '200',
    CHFLOW_DEBOUNCE_MS: '1500', CHFLOW_DEFER_RETRY_MS: '100',
  } });
  const matched = 'w1:p61', ordinary = 'w1:p62', worker = 'w1:p63';
  fx.herdr.addAgent(matched, { name: 'reviewer' });
  fx.herdr.addAgent(ordinary, { name: 'scratch' });
  fx.herdr.addAgent(worker);
  await command(fx, ['role', 'set', 'reviewer', '--kind', 'pi']);
  await command(fx, ['adopt', worker]);
  const ui = await web(fx);
  const snapshot = () => ui.read('/api/snapshot');
  const first = await snapshot();
  const project = first.projects.find(p => p.root === fx.workspace);
  assert.deepEqual(project.controllers, [fx.caller]);
  assert.deepEqual(first.controller_views.filter(c => c.project_id === project.project_id).map(c => c.pane_id), [fx.caller]);
  assert.equal(first.roles.find(r => r.role === 'reviewer').matched_unmanaged_pane.pane_id, matched);
  assert.equal(first.roles.find(r => r.role === 'reviewer').matched_unmanaged_pane.pane_locator?.split(':').length, 3);
  assert.ok(first.roles.find(r => r.role === 'reviewer').matched_unmanaged_pane.pane_locator?.endsWith(':reviewer'));
  assert.ok(first.observed_sessions.some(p => p.pane_id === ordinary && p.project_id === project.project_id && p.pane_locator?.split(':').length === 3 && p.pane_locator.endsWith(':scratch')));
  assert.equal(first.controller_views.find(c => c.pane_id === fx.caller).pane_locator?.split(':').length, 3);
  assert.ok(!first.observed_sessions.some(p => p.pane_id === matched));
  assert.equal(first.unmanaged_live_agents.find(p => p.pane_id === fx.caller).is_controller, true);
  const html = await (await fetch(first.daemon.ui_url + '/')).text();
  assert.ok(html.includes('role="tablist"') && html.includes(':focus-visible') && html.includes('prefers-reduced-motion'));
  assert.ok(!html.includes('.observed-info,.observed-actions,.copy-scratch'));
  assert.ok(html.includes('dag-pool-group'));

  fx.herdr.setAgent(fx.caller, { agent_status: 'working' });
  const task = await send(fx, worker, 'waiting-reason');
  await reply(fx, task);
  const controller = row => row.controller_views.find(c => c.pane_id === fx.caller);
  const receipt = row => row.queue.find(q => q.task === task.task && q.type === 'result');
  const waitsFor = (reason, state) => eventually(async () => {
    const snap = await snapshot(), q = receipt(snap);
    return q?.waiting_reason === reason && (!state || q.state === state) ? snap : undefined;
  }, { message: 'Waiting reason never became ' + reason });
  const busy = await waitsFor('recipient_busy');
  assert.equal(controller(busy).typing, false);
  assert.ok(receipt(busy).waiting_sec >= 0);
  fx.herdr.setAgent(fx.caller, { agent_status: 'idle', focused: true, screen: '❯ unsent draft' });
  const typing = await waitsFor('user_typing', 'deferred_user_typing');
  assert.equal(controller(typing).typing, true);
  fx.herdr.setAgent(fx.caller, { agent_status: 'working' });
  const working = await waitsFor('recipient_busy');
  assert.equal(controller(working).agent_status, 'working');
  assert.equal(controller(working).typing, false);
  await ui.action('queue_pause', fx.caller);
  assert.equal(controller(await waitsFor('operator_paused')).paused, true);
  fx.herdr.setAgent(fx.caller, { agent_status: 'idle', focused: false, screen: '' });
  await snapshot();
  await ui.action('queue_resume', fx.caller);
  const debounce = await waitsFor('debounce', 'queued');
  assert.equal(controller(debounce).typing, false);
  await ui.action('focus_pane', fx.caller);
  const auditRows = (await ui.read('/api/audit?limit=15')).audit;
  for (const event of ['queue_pause', 'pane_focused']) {
    const entry = auditRows.find(row => row.event === event);
    assert.ok(entry, 'Missing audit row for ' + event);
    assert.equal(entry.detail, fx.caller);
    assert.ok(entry.pane_ref?.includes('(' + fx.caller + ')') && entry.pane_ref.split(':').length >= 3, entry.pane_ref);
  }
});

test('v3.7 role pool routes concurrent work and replaces only the requested slot', { timeout: 18_000 }, async t => {
  const fx = await createFixture(t, { env: { CHFLOW_SETTLE_MS: '60000' }, promptDelayMs: 80 });
  const second = 'w1:p66', replacement = 'w1:p67';
  fx.herdr.addAgent(second, { name: 'review-original' });
  fx.herdr.addAgent(replacement, { name: 'review-replacement' });
  await command(fx, ['role', 'set', 'review-fast', '--kind', 'pi', '--max-sessions', '2', '--pool-strategy', 'idle-first']);
  const started = await command(fx, ['role', 'start', 'review-fast']);
  const first = started.pane_id;
  const joined = await command(fx, ['role', 'bind', 'review-fast', '--pane', second, '--add']);
  await t.test('both registered slots use numbered aliases', () => {
    assert.deepEqual(joined.sessions.map(s => [s.slot, s.alias]), [[1, 'review-fast#1'], [2, 'review-fast#2']]);
    assert.equal(fx.herdr.agents.get(first).name, 'review-fast#1');
    assert.equal(fx.herdr.agents.get(second).name, 'review-fast#2');
  });
  const roleSnapshot = (await health(fx)).roles.find(r => r.role === 'review-fast');
  assert.ok(roleSnapshot.sessions.every(s => s.pane_locator?.split(':').length === 3 && s.pane_locator.endsWith(':review-fast#' + s.slot)));
  const aliases = (await health(fx)).managed_panes.map(p => p.alias);
  assert.equal(new Set(aliases).size, aliases.length);
  const tasks = await Promise.all([send(fx, 'review-fast', 'pool-a'), send(fx, 'review-fast', 'pool-b')]);
  assert.deepEqual(new Set(tasks.map(t => t.slot)), new Set([1, 2]));
  assert.deepEqual(new Set(tasks.map(t => t.pane_id)), new Set([first, second]));
  const error = await command(fx, ['send', 'review-fast', '--brief', 'Third attempt'], undefined, 1);
  assert.equal(error.error.code, 'role_busy');
  assert.deepEqual(new Set(error.error.details.slots.map(s => s.active_task)), new Set(tasks.map(t => t.task)));

  const task1 = tasks.find(row => row.slot === 1), task2 = tasks.find(row => row.slot === 2);
  await command(fx, ['cancel', task1.task]);
  const detached = await command(fx, ['role', 'unbind', 'review-fast', '--pane', first]);
  assert.deepEqual(detached.sessions.map(s => [s.slot, s.pane_id, s.active_task]), [[2, second, task2.task]]);
  assert.notEqual((await health(fx)).managed_panes.find(p => p.pane_id === first).alias, 'review-fast#1');

  await command(fx, ['cancel', task2.task]);
  fx.herdr.setAgent(second, { agent_status: 'idle' });
  const replaced = await command(fx, ['role', 'bind', 'review-fast', '--pane', replacement, '--replace', '2']);
  assert.deepEqual(replaced.sessions.map(s => [s.slot, s.pane_id]), [[2, replacement]]);
  assert.equal(fx.herdr.agents.get(second).name, 'review-original');
  assert.equal((await health(fx)).managed_panes.find(p => p.pane_id === second).alias, 'review-original');
  const pinned = await send(fx, 'review-fast', 'pool-pinned', '--slot', '2');
  assert.equal(pinned.slot, 2);
  assert.equal(pinned.pane_id, replacement);
});

test('v3.7 project merge and prune dry run preserve SQLite active records', { timeout: 23_000 }, async t => {
  const fx = await createFixture(t, { env: {
    CHFLOW_UI_PORT: '0', CHFLOW_WAL_CHECKPOINT_TXNS: '10', CHFLOW_MAINTENANCE_MS: '0',
  } });
  fx.herdr.setAgent(fx.caller, { promptStatus: 'idle' });
  const canonical = await realpath(fx.workspace);
  const worker = 'w1:p64', busyWorker = 'w1:p65';
  fx.herdr.addAgent(worker);
  fx.herdr.addAgent(busyWorker);
  const old = (await health(fx)).current_project;
  await command(fx, ['role', 'set', 'preserve', '--kind', 'pi']);
  await command(fx, ['role', 'bind', 'preserve', '--pane', worker]);
  const setupTask = await send(fx, worker, 'project-before-init');
  const project = await command(fx, ['project', 'init', 'canonical-app', '--name', 'Canonical app']);
  assert.equal(project.project.project_id, 'canonical-app');
  const discover = await health(fx);
  assert.equal(discover.current_project, 'canonical-app');
  const aliases = database(fx, db => db.prepare('SELECT id FROM projects WHERE json_extract(data,\'$.root\')=?').all(canonical).map(row => row.id));
  assert.deepEqual(aliases, ['canonical-app']);
  assert.notEqual(old, 'canonical-app');
  assert.equal((await command(fx, ['inspect', setupTask.task])).project_id, 'canonical-app');
  const mergedRole = (await command(fx, ['role', 'list'])).roles.find(r => r.role === 'preserve');
  assert.equal(mergedRole.project_id, 'canonical-app');
  assert.equal(mergedRole.pane_id, worker);
  await reply(fx, setupTask);

  const staleDir = join(fx.root, 'stale-project');
  await mkdir(staleDir);
  const stale = (await command(fx, ['health'], { cwd: staleDir })).current_project;
  const completeRetry = async (pane, task) => {
    fx.herdr.setAgent(pane, { agent_status: 'idle' });
    const failed = await send(fx, pane, task);
    await reply(fx, failed, '--fail');
    fx.herdr.setAgent(pane, { agent_status: 'idle' });
    await command(fx, ['retry', task, '--after', '3600']);
    return command(fx, ['inspect', task]);
  };
  const oldRetry = await completeRetry(worker, 'old-retry');
  assert.equal(oldRetry.state, 'scheduled_retry');
  await command(fx, ['cancel', oldRetry.task]);
  const pendingRetry = await completeRetry(busyWorker, 'pending-retry');
  assert.equal(pendingRetry.state, 'scheduled_retry');
  const ui = await web(fx);
  await eventually(async () => !(await ui.read('/api/snapshot')).queue.length,
    { message: 'Historical receipts did not drain before the prune preview' });
  fx.herdr.setAgent(fx.caller, { agent_status: 'working' });
  fx.herdr.setAgent(worker, { agent_status: 'idle' });
  const protectedTask = await send(fx, worker, 'pending-delivery');
  await reply(fx, protectedTask);

  const state = () => database(fx, db => ({
    project: db.prepare('SELECT id FROM projects WHERE id=?').get(stale)?.id,
    history: db.prepare('SELECT task FROM tasks WHERE task=?').get(setupTask.task)?.task,
    protected: db.prepare('SELECT task FROM tasks WHERE task=?').get(protectedTask.task)?.task,
    deliveries: db.prepare('SELECT event_id,task,state FROM deliveries ORDER BY event_id').all(),
    plans: db.prepare('SELECT task,state FROM scheduled_retries ORDER BY task').all(),
  }));
  const beforeDry = state();
  const dry = await command(fx, ['prune', '--tasks', '--deliveries', '--retries', '--projects', '--audit', '--dry-run']);
  assert.equal(dry.dry_run, true);
  assert.equal(dry.vacuumed, false);
  for (const category of ['tasks', 'deliveries', 'retries', 'projects', 'audit'])
    assert.ok(dry['pruned_' + category] > 0, 'Dry run missed ' + category);
  assert.deepEqual(state(), beforeDry);

  const applied = await command(fx, ['prune', '--all', '--vacuum']);
  assert.equal(applied.dry_run, false);
  assert.equal(applied.vacuumed, true);
  for (const category of ['tasks', 'deliveries', 'retries', 'projects', 'audit'])
    assert.equal(applied['pruned_' + category], dry['pruned_' + category], 'Preview mismatch for ' + category);
  const after = state();
  assert.equal(after.project, undefined);
  assert.equal(after.history, undefined);
  assert.equal(after.protected, protectedTask.task);
  const protectedReceipt = beforeDry.deliveries.find(row => row.task === protectedTask.task && row.state === 'queued');
  assert.ok(protectedReceipt);
  assert.deepEqual(after.deliveries.find(row => row.event_id === protectedReceipt.event_id), protectedReceipt);
  assert.ok(after.deliveries.every(row => ['queued', 'pending_unreachable', 'deferred_user_typing', 'paused_by_operator', 'delivering'].includes(row.state)));
  assert.deepEqual(after.plans.map(row => [row.task, row.state]), [[pendingRetry.task, 'pending']]);
  const wal = join(fx.stateDir, 'state.sqlite3-wal');
  assert.ok((await stat(wal)).size < 512 * 1024, 'Pruned WAL is still large');
});

test('v3.7 ancestors own headless children and can cascade finish', { timeout: 17_000 }, async t => {
  const fx = await createFixture(t, { env: { CHFLOW_SETTLE_MS: '60000' } });
  const worker = 'w1:p50';
  fx.herdr.addAgent(worker);
  await fx.writeExecutable('claude', '#!/usr/bin/env node\nprocess.stdin.resume();\nsetInterval(()=>{},1000);\n');
  const parent = await send(fx, worker, 'parent-job');
  const child = async id => command(fx, ['run', '--kind', 'claude', '--brief', id, '--task', id, '--bg'], { pane: worker });
  const one = await child('nested-one');
  const two = await child('nested-two');
  for (const row of [one, two]) {
    assert.equal(row.mode, 'headless');
    assert.equal(row.parent_task, parent.task);
    assert.equal(row.controller.pane, worker);
    assert.ok(row.ancestor_controllers.some(a => a.pane === fx.caller));
  }
  assert.equal((await health(fx)).tasks.find(row => row.task === parent.task).active_children_count, 2);
  const denied = await command(fx, ['cancel', one.task], { pane: fx.otherCaller }, 1);
  assert.equal(denied.error.code, 'task_owned_by_other');
  assert.doesNotMatch(denied.error.message, /\bpane\b/i);
  const spoofParent = await command(fx, ['run', '--kind', 'claude', '--brief', 'spoof', '--task', 'spoof-child', '--parent-task', parent.task, '--bg'], { pane: fx.otherCaller }, 1);
  assert.equal(spoofParent.error.code, 'task_owned_by_other');
  assert.equal((await command(fx, ['inspect', one.task])).state, 'submitted');
  assert.equal((await command(fx, ['cancel', one.task])).state, 'cancelled');

  const result = await reply(fx, parent);
  assert.deepEqual(result.active_children, [two.task]);
  await command(fx, ['handoff', parent.task, '--to', fx.otherCaller]);
  assert.equal((await command(fx, ['inspect', two.task], { pane: fx.otherCaller })).state, 'submitted');
  await command(fx, ['handoff', parent.task, '--to', fx.caller], { pane: fx.otherCaller });
  const finished = await command(fx, ['finish', parent.task, '--ok']);
  assert.deepEqual(finished.active_children, [two.task]);
  const cascade = await command(fx, ['finish', parent.task, '--ok', '--cascade-cancel']);
  assert.deepEqual(cascade.cancelled_children, [two.task]);
  assert.ok(!cascade.active_children?.length);
  assert.equal((await command(fx, ['inspect', two.task])).state, 'cancelled');
});

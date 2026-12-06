import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createFixture, eventually } from './fake-herdr.mjs';

const timeout = 30_000;
const timings = {
  CHFLOW_SETTLE_MS: '180',
  CHFLOW_AGY_SETTLE_GRACE_MS: '600',
  CHFLOW_QUOTA_SYNC_MS: '200',
  CHFLOW_QUOTA_ASYNC_MS: '250',
  CHFLOW_EXIT_GRACE_MS: '70',
  CHFLOW_EXIT_STEP_MS: '45',
  CHFLOW_SHELL_SETTLE_MS: '15',
};
const pty = String.raw`
import errno, os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
try:
    while True:
        data = os.read(fd, 4096)
        if not data:
            break
        sys.stdout.buffer.write(data)
except OSError as error:
    if error.errno != errno.EIO:
        raise
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
const agyQuota = 'Individual quota reached. Resets in 3h23m';
const codexQuota = "You've hit your usage limit. Try again in 2h 15m";
const permission = 'Would you like to run this command?\n❯ 1. Yes, proceed';

function fixture(t, options = {}) {
  return createFixture(t, { ...options, env: { ...timings, ...options.env } });
}

async function cli(fx, args, code = 0, opts) {
  const result = await fx.cli(args, opts);
  assert.equal(result.code, code, [args.join(' '), result.stdout, result.stderr].join('\n'));
  assert.ok(result.json, result.stdout);
  return result.json;
}

async function approve(fx, id) {
  const result = await promisify(execFile)('python3', ['-c', pty, process.execPath, fx.cliPath, 'approve', id, '--json'], {
    cwd: fx.workspace, env: { ...fx.env, NO_COLOR: '1' }, timeout: 10_000,
  }).then(value => ({ ...value, code: 0 }), error => error);
  assert.equal(result.code, 2, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

const inspect = (fx, task) => cli(fx, ['inspect', task]);
const startsFor = (fx, pane) => fx.herdr.starts.filter(start => start.pane === pane);
const promptsFor = (fx, pane) => fx.herdr.prompts.filter(prompt => prompt.pane === pane);
const keysFor = (fx, pane) => fx.herdr.keys.filter(key => key.pane === pane);

function worker(fx, pane, kind, overrides = {}) {
  fx.herdr.addAgent(pane, {
    agent: kind,
    ...(kind === 'pi' ? {} : { agent_session: { kind: 'id', value: kind + '-' + pane } }),
    ...overrides,
  });
  return pane;
}

function dispatch(fx, pane, task, extra = [], code = 0) {
  return cli(fx, ['send', pane, '--task', task, '--brief', 'Run the runtime fixture.', ...extra], code);
}

function succeed(fx, pane, task, extra = []) {
  return cli(fx, ['reply', task.task, '--attempt', task.attempt, '--ok', ...extra], 0, { pane });
}

function checkQuota(task, resetDelay) {
  assert.equal(task.state, 'blocked');
  assert.equal(task.block.kind, 'quota');
  assert.equal(task.block.reason, 'quota_exhausted');
  assert.ok(Number.isFinite(task.block.observed_at));
  assert.equal(task.block.reset_at, new Date(task.block.observed_at + resetDelay).toISOString());
}

async function writeMatrix(fx) {
  const path = join(fx.root, 'channels.yaml');
  await writeFile(path, [
    'channels:',
    '  - id: agy-attended', '    harness: agy', '    status: available',
    '  - id: codex-api', '    harness: codex', '    status: available',
    '    automation_safe: true', '    auth_type: api-key',
    'routing_rules:', '  fallback_chain:', '    - codex-api', '',
  ].join('\n'));
  return path;
}

test('AGY background work survives settlement and daemon restart within the same attempt', { timeout }, async t => {
  const fx = await fixture(t);
  const pane = worker(fx, 'w1:p70', 'agy');
  const sent = await dispatch(fx, pane, 'agy-background', ['--attended']);
  fx.herdr.setAgent(pane, { agent_status: 'done', screen: '1M 24% · bg:1' });
  const waiting = await eventually(async () => {
    const row = await inspect(fx, sent.task);
    return row.worker_activity === 'background_wait' && row;
  });
  assert.equal(waiting.state, 'submitted');
  assert.ok(Number.isFinite(waiting.backgroundWaitStartedAt));
  await sleep(700);
  assert.equal((await inspect(fx, sent.task)).state, 'submitted');

  await cli(fx, ['daemon', 'stop', '--force']);
  const readsBeforeRestart = fx.herdr.reads.filter(read => read.pane === pane).length;
  await cli(fx, ['daemon', 'start']);
  await eventually(() => fx.herdr.reads.filter(read => read.pane === pane).length > readsBeforeRestart);
  await sleep(700);
  const recovered = await inspect(fx, sent.task);
  assert.equal(recovered.state, 'submitted');
  assert.equal(recovered.worker_activity, 'background_wait');
  assert.equal(recovered.backgroundWaitStartedAt, waiting.backgroundWaitStartedAt);
  assert.equal(recovered.attempt, sent.attempt);
  assert.equal(promptsFor(fx, pane).length, 1);

  fx.herdr.setAgent(pane, { agent_status: 'working', screen: '1M 24% · bg:0' });
  await eventually(async () => (await inspect(fx, sent.task)).worker_activity === null);
  const reply = await succeed(fx, pane, sent, ['--body', 'Background result.']);
  assert.equal(reply.state, 'succeeded');
  assert.equal(reply.attempt, sent.attempt);
});

test('AGY grace expiry accepts one late correction and keeps automatic recovery disabled', { timeout }, async t => {
  const fx = await fixture(t, { env: { CHFLOW_AGY_SETTLE_GRACE_MS: '1000' } });
  const pane = worker(fx, 'w1:p71', 'agy');
  const matrix = await writeMatrix(fx);
  fx.herdr.setAgent(fx.caller, { agent_status: 'working' });
  const refused = await dispatch(fx, pane, 'agy-explicit-fallback', ['--attended', '--matrix', matrix, '--fallback', 'codex-api'], 1);
  assert.equal(refused.error.code, 'compliance_blocked');
  assert.equal(promptsFor(fx, pane).length, 0);

  const sent = await dispatch(fx, pane, 'agy-late', ['--attended', '--matrix', matrix]);
  assert.deepEqual(sent.fallback, []);
  assert.deepEqual(sent.delays, []);
  fx.herdr.setAgent(pane, { agent_status: 'done', screen: '1M 24%' });
  const grace = await eventually(async () => {
    const row = await inspect(fx, sent.task);
    return row.settleWaitStartedAt && row;
  });
  assert.equal(grace.state, 'submitted');
  await sleep(250);
  assert.equal((await inspect(fx, sent.task)).state, 'submitted');
  const failed = await eventually(async () => {
    const row = await inspect(fx, sent.task);
    return row.state === 'failed' && row;
  });
  assert.equal(failed.reason, 'settled_no_reply');
  assert.equal(failed.attempt, sent.attempt);
  assert.equal(failed.retries, 0);
  assert.equal(promptsFor(fx, pane).length, 1);
  assert.equal(fx.herdr.starts.length, 0);

  const artifact = 'The original late result.\n';
  await writeFile(sent.out, artifact);
  const wrongCaller = await cli(fx, ['reply', sent.task, '--attempt', sent.attempt, '--ok'], 1, { pane: 'w1:p99' });
  assert.equal(wrongCaller.error.code, 'identity_changed');
  const wrongAttempt = sent.attempt.replace(/^[0-9a-f]/, first => first === '0' ? '1' : '0');
  const wrong = await cli(fx, ['reply', sent.task, '--attempt', wrongAttempt, '--ok'], 1, { pane });
  assert.equal(wrong.error.code, 'attempt_mismatch');
  const rewrite = await cli(fx, ['reply', sent.task, '--attempt', sent.attempt, '--ok', '--body', 'override'], 1, { pane });
  assert.equal(rewrite.error.code, 'invalid_args');
  assert.equal(await readFile(sent.out, 'utf8'), artifact);

  const corrected = await succeed(fx, pane, sent);
  assert.equal(corrected.state, 'succeeded');
  assert.equal(corrected.late_corrected, true);
  assert.equal(corrected.attempt, sent.attempt);
  assert.equal((await succeed(fx, pane, sent)).attempt, sent.attempt);
  const history = await inspect(fx, sent.task);
  assert.equal(history.audit.filter(event => event.event === 'late_reply_accepted').length, 1);
  assert.equal(history.queue.filter(event => event.status === 'succeeded').length, 1);
  assert.equal(await readFile(sent.out, 'utf8'), artifact);
  fx.herdr.setAgent(fx.caller, { agent_status: 'idle' });
  const wake = await eventually(() => promptsFor(fx, fx.caller).find(prompt => prompt.text.includes('task=agy-late#1')));
  assert.match(wake.text, /status=succeeded/);
  assert.match(wake.text, /同轮状态已修正/);

  const cancelled = await dispatch(fx, pane, 'agy-cancelled', ['--attended']);
  await cli(fx, ['cancel', cancelled.task]);
  await writeFile(cancelled.out, artifact);
  const rejected = await cli(fx, ['reply', cancelled.task, '--attempt', cancelled.attempt, '--ok'], 1, { pane });
  assert.equal(rejected.error.code, 'task_inactive');
});

test('AGY quota present before dispatch blocks without sending the brief', { timeout }, async t => {
  const fx = await fixture(t);
  const pane = worker(fx, 'w1:p72', 'agy', { screen: 'CANARY_RAW_SECRET_LINE\n' + agyQuota });
  const blocked = await dispatch(fx, pane, 'agy-quota-before', ['--attended'], 2);
  checkQuota(blocked, (3 * 60 + 23) * 60_000);
  assert.equal(promptsFor(fx, pane).length, 0);
  const diagFiles = (await readdir(blocked.mail)).filter(name => name.includes('quota'));
  assert.ok(diagFiles.length >= 1);
  const diagText = await readFile(join(blocked.mail, diagFiles[0]), 'utf8');
  assert.ok(!diagText.includes('CANARY_RAW_SECRET_LINE'), 'Quota diagnostic must not leak raw terminal lines');
  await cli(fx, ['cancel', blocked.task]);
  assert.equal((await cli(fx, ['health'])).managed_panes.find(row => row.pane_id === pane).quota_block, null);
});

test('AGY quota appearing during dispatch is returned synchronously and cannot be approved', { timeout }, async t => {
  const fx = await fixture(t, { promptDelayMs: 80 });
  const pane = worker(fx, 'w1:p73', 'agy', { promptStatus: 'idle', screen: '1M 24%' });
  await cli(fx, ['role', 'set', 'agy-quota-worker', '--kind', 'agy', '--attended', '--max-retries', '0']);
  await cli(fx, ['role', 'bind', 'agy-quota-worker', '--pane', pane]);
  // Set the banner before fake Herdr acknowledges the in-flight prompt.
  const sending = dispatch(fx, 'agy-quota-worker', 'agy-quota-after', [], 2);
  await eventually(() => promptsFor(fx, pane).find(prompt => prompt.text.includes('task=agy-quota-after#1')), { intervalMs: 5 });
  fx.herdr.setAgent(pane, { screen: agyQuota });
  const blocked = await sending;
  checkQuota(blocked, (3 * 60 + 23) * 60_000);
  checkQuota(await cli(fx, ['wait', blocked.task, '--timeout', '1'], 2), (3 * 60 + 23) * 60_000);
  const response = await cli(fx, ['respond', blocked.task, '--expect-visible', 'Individual quota reached', '--key', 'enter'], 2);
  assert.equal(response.error.code, 'quota_blocked');
  assert.equal((await approve(fx, blocked.task)).error.code, 'quota_blocked');
  assert.deepEqual(keysFor(fx, pane), []);

  const health = await cli(fx, ['health']);
  const roles = await cli(fx, ['role', 'list']);
  assert.equal(health.managed_panes.find(row => row.pane_id === pane).quota_block.reset_at, blocked.block.reset_at);
  assert.equal(roles.roles.find(row => row.role === 'agy-quota-worker').quota_block.reset_at, blocked.block.reset_at);
  fx.herdr.setAgent(pane, { agent_status: 'working', screen: '1M 24%' });
  await eventually(async () => {
    const row = await inspect(fx, blocked.task);
    return row.state === 'submitted' && row.block === undefined;
  });
  assert.equal((await cli(fx, ['health'])).managed_panes.find(row => row.pane_id === pane).quota_block, null);
  assert.deepEqual(keysFor(fx, pane), []);
});

test('Codex quota in yolo mode blocks without an auto-approval key', { timeout }, async t => {
  const fx = await fixture(t);
  const pane = worker(fx, 'w1:p74', 'codex');
  const task = await dispatch(fx, pane, 'codex-quota', ['--perm', 'yolo']);
  fx.herdr.setAgent(pane, { agent_status: 'blocked', screen: codexQuota });
  const blocked = await cli(fx, ['wait', task.task, '--timeout', '4'], 2);
  checkQuota(blocked, (2 * 60 + 15) * 60_000);
  assert.equal(blocked.attempt, task.attempt);
  assert.deepEqual(keysFor(fx, pane), []);
});

test('Codex TUI work and waiting notices stay active, and a real block clears on reply', { timeout }, async t => {
  const fx = await fixture(t);
  const pane = worker(fx, 'w1:p75', 'codex');
  fx.herdr.setAgent(fx.caller, { agent_status: 'working' });
  const sent = await dispatch(fx, pane, 'codex-work');
  await eventually(async () => (await inspect(fx, sent.task)).working);
  fx.herdr.setAgent(pane, { agent_status: 'idle', screen: '• Working (4m 38s • esc to interrupt)' });
  await sleep(550);
  const working = await inspect(fx, sent.task);
  assert.equal(working.state, 'submitted');
  assert.equal(working.attempt, sent.attempt);
  assert.ok(!working.queue.some(event => event.type === 'settled_no_reply' || event.status === 'failed'));

  fx.herdr.setAgent(pane, { agent_status: 'blocked', screen: [
    'Giving this request a little extra thought', '› 1. Dismiss and keep waiting', '  2. Learn more',
    'No action is required. Codex will keep waiting',
  ].join('\n') });
  const waiting = await cli(fx, ['wait', sent.task, '--timeout', '0.5'], 3);
  assert.equal(waiting.state, 'submitted');
  assert.equal(waiting.attempt, sent.attempt);
  assert.ok(!(await inspect(fx, sent.task)).queue.some(event => event.type === 'blocked'));

  fx.herdr.setAgent(pane, { agent_status: 'working' });
  fx.herdr.setAgent(pane, { agent_status: 'blocked', screen: [
    'Giving this request a little extra thought', permission,
  ].join('\n') });
  const blocked = await cli(fx, ['wait', sent.task, '--timeout', '4'], 2);
  assert.equal(blocked.block.kind, 'permission');
  const replied = await succeed(fx, pane, sent, ['--body', 'Read-only analysis completed.']);
  assert.equal(replied.state, 'succeeded');
  assert.equal(replied.block, undefined);
  fx.herdr.setAgent(fx.caller, { agent_status: 'idle' });
  const wake = await eventually(() => promptsFor(fx, fx.caller).find(prompt => prompt.text.includes('task=codex-work#1')));
  assert.match(wake.text, /status=succeeded/);
});

test('Codex directory trust returns a specific block and readonly MCP exposes only receipts', { timeout }, async t => {
  const fx = await fixture(t);
  // Simulate Herdr reporting agent_not_ready after the named launch appears.
  const pane = worker(fx, 'w1:p76', 'codex', {
    name: 'codex-ro', agent_status: 'blocked', screen: 'Do you trust the contents of this directory?\n› 1. Yes, trust',
  });
  fx.herdr.failNext('agent.start', 'agent_not_ready');
  const denied = await cli(fx, ['start', 'codex-ro', '--kind', 'codex', '--perm', 'readonly', '--place', 'pane', '--pane', pane], 2);
  assert.equal(denied.error.code, 'trust_required');
  assert.equal(denied.error.details.pane_id, pane);
  assert.deepEqual(keysFor(fx, pane), []);

  fx.herdr.removeAgent(pane);
  const readonly = await cli(fx, ['start', 'codex-ro', '--kind', 'codex', '--perm', 'readonly']);
  const start = startsFor(fx, readonly.pane_id).at(-1);
  assert.ok(start.extra.includes('read-only'));
  const config = start.extra.find((arg, i) => start.extra[i - 1] === '-c' && arg.startsWith('mcp_servers.chflow_reply='));
  assert.ok(config?.includes('"mcp","--reply-only"'), JSON.stringify(start.extra));

  const mcp = spawn(process.execPath, [fx.cliPath, 'mcp', '--reply-only'], { cwd: fx.workspace, env: fx.env, stdio: 'pipe' });
  t.after(() => { if (mcp.exitCode === null) mcp.kill(); });
  const ended = once(mcp, 'close');
  const lines = createInterface({ input: mcp.stdout });
  const answer = once(lines, 'line');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const [line] = await answer;
  const { tools } = JSON.parse(line).result;
  assert.deepEqual(tools.map(tool => tool.name), ['flow_reply']);
  assert.ok(tools[0].inputSchema.required.includes('attempt'));
  assert.equal(Object.hasOwn(tools[0].inputSchema.properties, 'out'), false);
  mcp.stdin.end();
  assert.deepEqual(await ended, [0, null]);
});

test('project and global role YAML round-trip policies and role start inherits them', { timeout }, async t => {
  const fx = await fixture(t);
  await cli(fx, ['project', 'init', 'runtime-project']);
  const rolePolicies = [
    ['impl-ui', '--kind', 'agy', '--attended', '--max-retries', '0'],
    ['batch', '--kind', 'codex', '--unattended', '--max-retries', '2', '--model', 'batch-model'],
  ];
  for (const options of rolePolicies) {
    await cli(fx, ['role', 'set', ...options]);
    await cli(fx, ['role', 'set', '--global', ...options]);
  }

  const projectYaml = join(fx.workspace, '.chflow', 'project.yaml');
  const globalYaml = join(fx.env.XDG_CONFIG_HOME, 'chflow', 'roles.yaml');
  for (const path of [projectYaml, globalYaml]) {
    const text = await readFile(path, 'utf8');
    assert.match(text, /impl-ui:\n(?: {4}\S[^\n]*\n)*? {4}attended: true\n {4}max_retries: 0\n/);
    assert.match(text, /batch:\n(?: {4}\S[^\n]*\n)*? {4}attended: false\n {4}max_retries: 2\n/);
  }
  for (const roles of [(await cli(fx, ['role', 'list'])).roles, (await cli(fx, ['role', 'list', '--global'])).global_roles]) {
    const policy = roles.map(({ role, attended, max_retries }) => [role, attended, max_retries]);
    assert.deepEqual(policy, [['batch', false, 2], ['impl-ui', true, 0]]);
  }
  for (const options of [['--unattended'], ['--attended', '--max-retries', '1']]) {
    const rejected = await cli(fx, ['role', 'set', 'agy-disallowed', '--kind', 'agy', ...options], 1);
    assert.equal(rejected.error.code, 'compliance_blocked');
  }

  const started = await cli(fx, ['role', 'start', 'batch', '--matrix', await writeMatrix(fx)]);
  assert.equal(started.binding_mode, 'pane');
  const native = startsFor(fx, started.pane_id).at(-1);
  assert.equal(native.kind, 'codex');
  assert.equal(native.extra[native.extra.indexOf('-m') + 1], 'batch-model');
  assert.deepEqual([started.attended, started.max_retries], [false, 2]);
  const duplicate = await cli(fx, ['role', 'start', 'batch'], 1);
  assert.equal(duplicate.error.code, 'role_already_bound');
  assert.equal(fx.herdr.starts.length, 1);
});

test('zero-turn restart needs no session and fresh restart never resumes the old conversation', { timeout }, async t => {
  const fx = await fixture(t);
  const zero = 'w1:p77';
  fx.herdr.configureRestart(zero, { omitSession: true });
  const initial = await cli(fx, ['start', 'zero-worker', '--kind', 'codex', '--place', 'pane', '--pane', zero]);
  assert.equal(initial.agent_session, null);
  assert.equal(initial.zero_turn, true);
  const restarted = await cli(fx, ['switch', zero, '--model', 'm2', '--restart', '--timeout', '4']);
  assert.equal(restarted.restarted, true);
  assert.equal(restarted.model, 'm2');
  assert.equal(restarted.agent_session, null);
  assert.ok(!startsFor(fx, zero).at(-1).extra.includes('resume'));

  const unknown = worker(fx, 'w1:p78', 'codex', { agent_session: null });
  await cli(fx, ['adopt', unknown]);
  const rejected = await cli(fx, ['switch', unknown, '--restart', '--timeout', '4'], 1);
  assert.equal(rejected.error.code, 'missing_session_id');
  assert.match(rejected.error.message, /--fresh/);
  assert.match(rejected.error.message, /--allow-last/);
  assert.equal(promptsFor(fx, unknown).length, 0);

  const oldSession = { kind: 'id', value: 'previous-codex-session' };
  const used = worker(fx, 'w1:p79', 'codex', { agent_session: oldSession, state_change_seq: 8 });
  await cli(fx, ['adopt', used]);
  fx.herdr.configureRestart(used, { omitSession: true });
  const fresh = await cli(fx, ['switch', used, '--fresh', '--timeout', '4']);
  assert.equal(fresh.restarted, true);
  assert.equal(fresh.agent_session, null);
  assert.equal(fresh.zero_turn, true);
  const args = startsFor(fx, used).at(-1).extra;
  assert.ok(!args.includes('resume') && !args.includes('--last') && !args.includes(oldSession.value));
  const saved = (await cli(fx, ['health'])).managed_panes.find(row => row.pane_id === used);
  assert.equal(saved.agent_session, null);
});

test('context sampling is opt-in and maintenance respects drafts and the Codex menu', { timeout }, async t => {
  const fx = await fixture(t);
  const pane = worker(fx, 'w1:p80', 'codex', { screen: '828.4K 24%/↺97%' });
  await cli(fx, ['adopt', pane]);
  const context = async args => (await cli(fx, args)).managed_panes.find(row => row.pane_id === pane);
  assert.equal((await context(['health'])).context_pct, null);
  assert.equal(fx.herdr.reads.length, 0);
  const sampled = await context(['health', '--context']);
  assert.equal(sampled.context_pct, 24);
  assert.ok(Number.isFinite(sampled.context_sampled_at));
  assert.equal(fx.herdr.reads.length, 1);
  const read = fx.herdr.reads[0];
  assert.equal(read.pane, pane);
  assert.equal(read.argv[read.argv.indexOf('--lines') + 1], '8');
  fx.herdr.setAgent(pane, { screen: '828.4K 80%/↺97%' });
  const cached = await context(['health', '--context']);
  assert.equal(cached.context_pct, 24);
  assert.equal(cached.context_sampled_at, sampled.context_sampled_at);
  assert.equal((await context(['status', '--context'])).context_pct, 24);
  assert.equal(fx.herdr.reads.length, 1);

  fx.herdr.setAgent(pane, { screen: '› Unsubmitted draft.' });
  for (const action of ['compact', 'reset']) {
    const blocked = await cli(fx, [action, pane], 2);
    assert.equal(blocked.error.code, 'input_draft_present');
  }
  assert.deepEqual(promptsFor(fx, pane), []);
  assert.deepEqual(keysFor(fx, pane), []);

  fx.herdr.setAgent(pane, { screen: '' });
  const compact = cli(fx, ['compact', pane, '--timeout', '3']);
  await eventually(() => promptsFor(fx, pane).some(prompt => prompt.text === '/compact'));
  await sleep(100);
  assert.deepEqual(keysFor(fx, pane), []);
  fx.herdr.setAgent(pane, { agent_status: 'blocked', screen: '❯ /compact    Summarize conversation' });
  await eventually(() => keysFor(fx, pane).length === 1);
  assert.deepEqual(keysFor(fx, pane)[0].keys, ['enter']);
  fx.herdr.setAgent(pane, { agent_status: 'idle', screen: '• Conversation compacted' });
  const result = await compact;
  assert.equal(result.compacted, true);
  assert.equal(result.status, 'compacted');
  assert.equal(keysFor(fx, pane).length, 1);

  fx.herdr.configureRestart(pane, { omitSession: true });
  fx.herdr.setAgent(pane, { screen: '' });
  const reset = await cli(fx, ['reset', pane, '--timeout', '4']);
  assert.equal(reset.restarted, true);
  assert.equal(reset.agent_session, null);
  assert.ok(!startsFor(fx, pane).at(-1).extra.includes('resume'));
});

test('headless Pi discards tool preambles on timeout and failure and commits only the final answer', { timeout }, async t => {
  const fx = await fixture(t);
  const ready = join(fx.root, 'pi-ready');
  const preambleMarker = join(fx.root, 'pi-preambles');
  const release = join(fx.root, 'pi-release');
  await fx.writeExecutable('pi', [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const lines = require("node:readline").createInterface({ input: process.stdin });',
    'const emit = event => console.log(JSON.stringify(event));',
    'function delta(text) { emit({type:"message_update", assistantMessageEvent:{type:"text_delta", delta:text}}); }',
    'function end(text, stopReason) { emit({type:"message_end", message:{role:"assistant", content:[{type:"text",text}],stopReason}}); }',
    'lines.once("line", raw => {',
    '  const { message } = JSON.parse(raw);',
    '  lines.close();',
    '  const preamble = "我先读取这份 brief。";',
    '  delta(preamble);',
    '  end(preamble, "toolUse");',
    '  fs.appendFileSync(' + JSON.stringify(preambleMarker) + ', /task=([^#]+)#/.exec(message)[1] + "\\n");',
    '  if (message.includes("task=pi-expired#")) { setInterval(() => {}, 1000); return; }',
    '  if (message.includes("task=pi-failed#")) { process.stdout.end(() => process.exit(7)); return; }',
    '  fs.writeFileSync(' + JSON.stringify(ready) + ', "preamble sent");',
    '  const timer = setInterval(() => {',
    '    if (!fs.existsSync(' + JSON.stringify(release) + ')) return;',
    '    clearInterval(timer);',
    '    delta("Only the final answer.");',
    '    end("Only the final answer.", "stop");',
    '    emit({type:"agent_settled"});',
    '  }, 15);',
    '});',
    '',
  ].join('\n'));

  const run = (task, duration, extra = [], code = 0) => cli(fx, ['run', '--kind', 'pi', '--transport', 'rpc',
    '--task', task, '--brief', 'Exercise atomic output.', '--max-retries', '0', '--timeout', duration, ...extra], code);
  for (const [id, duration, reason] of [['pi-expired', '0.6', 'timeout'], ['pi-failed', '4', 'invalid_output']]) {
    const failure = await run(id, duration, [], 1);
    assert.equal(failure.state, 'failed');
    assert.equal(failure.stop_reason, reason);
    await assert.rejects(access(failure.out), { code: 'ENOENT' });
  }
  assert.deepEqual((await readFile(preambleMarker, 'utf8')).trim().split('\n'), ['pi-expired', 'pi-failed']);

  const success = await run('pi-success', '5', ['--bg']);
  await eventually(() => access(ready).then(() => true, () => false));
  await assert.rejects(access(success.out), { code: 'ENOENT' });
  await writeFile(release, 'release');
  const final = await cli(fx, ['wait', success.task, '--timeout', '6']);
  assert.equal(final.state, 'succeeded');
  assert.equal(await readFile(final.out, 'utf8'), 'Only the final answer.');
  assert.deepEqual((await readdir(dirname(final.out))).sort(), ['t1-brief.md', 't1-reply.md']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectAgyBackgroundTasks, signature } from '../dist/approval.js';
import { compactCommand, isCodexCompactMenu, isCompactCompleted, parseContextUsage } from '../dist/context.js';

for (const [kind, fixtures] of Object.entries({
  codex: [
    ['475K 84%', 84],
    ['│ gpt-5.4 xhigh · ~/work · 828.4K 24%/↺97% │', 24],
    ['828.4K 24%/↺97%', 24],
    ['1.0M 42%', 42],
    ['200K 55% used', 55],
    ['35% context left', 65],
    ['35% left', 65],
    ['0% context left', 100],
    ['· GPT-6.2-Sol high · ▰▰▱▱▱ 828.4K 49%/↺99% · 7d 68%/↑36M↓139.9…', 49],
    ['· GPT-6.2-Sol high · ▰▰▱▱▱ 828.4K 49%/↺99%…', 49],
  ],
  pi: [
    ['71k/1.0M (7%)', 7],
    ['120K/200K (60%)', 60],
    ['71.5k/1.0M (7.2%)', 7],
    ['~/work · 149k/200K', 75],
    ['71k/1.0M', 7],
    ['workbuddy/deepseek-v4.1-flash • xhigh • ░░░░░░░░░░ 29k/1.0M (3%) • ↑43.6k ↓4.3k    󰒓 46 • $0.0096', 3],
  ],
  agy: [
    ['1M 24%', 24],
    ['bg:1 · 1M 41%', 41],
    ['200K 55%', 55],
    ['context 31%', 31],
    ['│ 1.0M · 24% │', 24],
    ['~/…/multi-harness-workflow  main*39 · Gemini 4 Neon xhigh · ▱▱▱▱▱ 1M 6%/↺98%/⏱4m · 5h 42%/7d 11%/↑52M↓123K · 1h10m · a', 6],
  ],
  claude: [
    ['context: 42%', 42],
    ['42% context', 42],
    ['Claude Opus 4.8 · 42% context used', 42],
    ['28% context left', 72],
    ['28% remaining', 72],
    ['100% remaining', 0],
  ],
})) {
  test('context percentage is normalized for ' + kind, () => {
    for (const [screen, expected] of fixtures) assert.equal(parseContextUsage(kind, screen), expected, screen);
  });
}

test('context parsing strips OSC and CSI and only scans the last eight non-empty lines', () => {
  const footer = '\x1b[32m828.4K 24%/↺97%\x1b[0m';
  const hyperlink = '\x1b]8;;https://example.invalid\x1b\\~/work\x1b]8;;\x07';
  assert.equal(parseContextUsage('codex', hyperlink + ' · ' + footer), 24);
  assert.equal(parseContextUsage('codex', ['475K 84%', ...Array(7).fill('ordinary output')].join('\n\n')), 84);
  assert.equal(parseContextUsage('codex', ['475K 84%', ...Array(8).fill('ordinary output')].join('\n\n')), null);
  assert.equal(parseContextUsage('codex', '475K 84%\n828.4K 24%/↺97%'), 24);
});

test('context parsing abstains on prose, unsupported layouts, invalid values, and ambiguity', () => {
  const fixtures = [
    ['codex', '> 50% of requests'],
    ['codex', '- 84% passed'],
    ['codex', 'const pct = "475K 84%";'],
    ['codex', '"475K 84%"'],
    ['codex', 'Look at the result · 475K 84%'],
    ['codex', 'Report · 475K 84%'],
    ['codex', '\x60\x60\x60text\n' + Array(10).fill('line').join('\n') + '\n475K 84%\n\x60\x60\x60'],
    ['codex', '\x60\x60\x60text\n475K 84%\n\x60\x60\x60'],
    ['codex', '475K 120%'],
    ['codex', '120% left'],
    ['codex', '81% · 70%'],
    ['codex', '475K 84% · 35% left'],
    ['codex', '1M 24%/97%'],
    ['pi', 'Ratios used in the report: 71k/1.0M'],
    ['pi', '1.0M/200K'],
    ['pi', '1k/0k'],
    ['pi', '1k/0k (3%)'],
    ['agy', '1M 100.5%'],
    ['claude', '-1% context'],
    ['claude', '28% remaining for deployment'],
    ['claude', '475K 84%'],
    ['unknown', '475K 84%'],
  ];
  for (const [kind, screen] of fixtures) assert.equal(parseContextUsage(kind, screen), null, kind + ': ' + screen);
  assert.equal(detectAgyBackgroundTasks('Reports mention ~/work · bg:1'), 0);
  assert.equal(detectAgyBackgroundTasks('~/work · Gemini 4 Neon xhigh · ▱▱▱▱▱ 1M 6%/↺98%/⏱4m · bg:2'), 2);
});

test('compact commands use the harness-specific Enter count', () => {
  assert.deepEqual(compactCommand('codex'), { supported: true, command: '/compact', needsSecondEnter: true });
  for (const kind of ['claude', 'agy', 'pi'])
    assert.deepEqual(compactCommand(kind), { supported: true, command: '/compact', needsSecondEnter: false });
  assert.deepEqual(compactCommand('unknown'), { supported: false });
});

test('Codex second Enter requires a recognized compact menu entry', () => {
  for (const screen of [
    '› /compact\n  /model   Select a model',
    '│ \x1b[7m❯ /compact\x1b[0m   Summarize conversation │',
    '/compact    Summarize the conversation to free context',
  ]) assert.equal(isCodexCompactMenu(screen), true, screen);
  for (const screen of [
    '› /compact',
    '/compact    compact',
    '/compact',
    'Try /compact to make more room',
    '> /compact    Summarize conversation',
    '❯ /compact --help',
    '› /model    Select a model\n  /compact    Summarize conversation',
    '› /compact\n› Continue?',
    '› /compact\n• Conversation compacted',
    '› /compaction',
    ['❯ /compact', ...Array(16).fill('ordinary output')].join('\n'),
  ]) assert.equal(isCodexCompactMenu(screen), false, screen);
});

test('compact completion requires an explicit visible signal and rejects an unchanged screen', () => {
  for (const [kind, screen] of [
    ['codex', '• Conversation compacted'],
    ['claude', '✻ \x1b[32mCompacted\x1b[0m (ctrl+o to see full summary)'],
    ['agy', '✓ Context compacted.'],
    ['pi', 'Summary created'],
    ['pi', 'Compaction complete.'],
  ]) {
    assert.equal(isCompactCompleted(kind, screen), true, screen);
    assert.equal(isCompactCompleted(kind, screen, signature(screen)), false, screen);
    assert.equal(isCompactCompleted(kind, screen, signature('› /compact')), true, screen);
  }
  for (const screen of [
    '',
    '› /compact',
    '› Conversation compacted',
    'Could not confirm if the conversation compacted.',
    'Conversation compacted\n• Compacting conversation…',
    'const status = "Compaction complete";',
    '\x60\x60\x60\nSummary created\n\x60\x60\x60',
    ['Conversation compacted', ...Array(16).fill('ordinary output')].join('\n'),
  ]) assert.equal(isCompactCompleted('codex', screen), false, screen);
});

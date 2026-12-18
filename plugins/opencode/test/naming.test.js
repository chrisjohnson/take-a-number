import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DESC_MAX,
  KIND,
  bounded,
  clampText,
  cleanTitle,
  composeDescription,
  describeCall,
  genericDescription,
  kindForAgent,
  kindForSession,
  promptSnippet,
  PROMPT_MAX,
} from '../naming.mjs';

// The four cases in dsh-plugins/packages/take-a-number/test/gate.test.mjs: the
// opencode plugin must compose byte-identical descriptions to dsh's.
test('composeDescription matches dsh’s documented examples', () => {
  assert.equal(composeDescription({ kind: 'call' }), 'call');
  assert.equal(
    composeDescription({ kind: 'interactive-chat', turn: 7, title: 'Fix the deploy script' }),
    'interactive-chat · turn 7 · “Fix the deploy script”',
  );
  assert.equal(composeDescription({ kind: 'call', turn: 0, title: 'x' }), 'call · “x”');
  const long = composeDescription({ kind: 'call', title: 'y'.repeat(300) });
  assert.equal(long.length, 160);
  assert.ok(long.endsWith('…'));
});

test('composeDescription: turn below 1 is dropped, title is trimmed', () => {
  assert.equal(composeDescription({ kind: 'subagent', turn: -3, title: '  Hi  ' }), 'subagent · “Hi”');
  assert.equal(composeDescription({ kind: 'subagent', turn: 1.5, title: 'Hi' }), 'subagent · “Hi”');
});

test('composeDescription: a missing kind falls back to the daemon default', () => {
  assert.equal(composeDescription({ turn: 2 }), 'call · turn 2');
});

test('the clamp length agrees with the daemon’s DESC_MAX', () => {
  assert.equal(DESC_MAX, 160);
});

test('genericDescription is today’s label', () => {
  assert.equal(genericDescription('build'), 'opencode · build');
  assert.equal(genericDescription(''), 'opencode');
  assert.equal(genericDescription(), 'opencode');
});

test('describeCall: dsh style once anything is known, generic before', () => {
  assert.equal(describeCall({ kind: 'interactive-chat', agent: 'build' }), 'opencode · build');
  assert.equal(describeCall({ kind: 'interactive-chat', turn: null, title: null, agent: 'build' }), 'opencode · build');
  assert.equal(describeCall({ kind: 'interactive-chat', turn: 4, agent: 'build' }), 'interactive-chat · turn 4');
  assert.equal(
    describeCall({ kind: 'interactive-chat', title: 'Deploy fix', agent: 'build' }),
    'interactive-chat · “Deploy fix”',
  );
  assert.equal(
    describeCall({ kind: 'subagent', turn: 2, title: 'Research codes', agent: 'general' }),
    'subagent · turn 2 · “Research codes”',
  );
});

test('cleanTitle: opencode’s default titles are no title, look-alikes survive', () => {
  // Exactly the two forms opencode generates (its own regex is anchored on the
  // ISO timestamp): "New session - <ISO>" and "Child session - <ISO>".
  assert.equal(cleanTitle('New session - 2026-11-16T16:34:05.580Z'), null);
  assert.equal(cleanTitle('Child session - 2026-11-16T16:34:05.580Z'), null);
  // A real title that merely starts with those words is kept.
  assert.equal(cleanTitle('New session notes from the retreat'), 'New session notes from the retreat');
  assert.equal(cleanTitle('New Session'), 'New Session');
  assert.equal(cleanTitle('new session'), 'new session');
  assert.equal(cleanTitle('Child session handover'), 'Child session handover');
  // A placeholder missing the timestamp is a real title as far as we know.
  assert.equal(cleanTitle('New session - yesterday'), 'New session - yesterday');
  assert.equal(cleanTitle('   '), null);
  assert.equal(cleanTitle(undefined), null);
  assert.equal(cleanTitle(42), null);
  assert.equal(cleanTitle(' Fix the deploy script '), 'Fix the deploy script');
});

test('cleanTitle: control characters collapse to single spaces', () => {
  assert.equal(cleanTitle('line one\nline two'), 'line one line two');
  assert.equal(cleanTitle('tabs\tand\r\nbreaks'), 'tabs and breaks');
  assert.equal(cleanTitle('NUL\0and ESC\u001b'), 'NUL and ESC');
  assert.equal(cleanTitle('\u0000\u0001\u0002'), null);
  assert.equal(/[\u0000-\u001f\u007f]/.test(cleanTitle('a\nb\u007fc\u001bd')), false);
});

test('cleanTitle: an ANSI escape sequence is neutralised', () => {
  const cleaned = cleanTitle('\u001b[31mred\u001b[0m title');
  assert.equal(cleaned.includes('\u001b'), false, 'the escape byte is gone, so nothing reaches a terminal');
  assert.equal(cleaned, '[31mred [0m title');
});

test('cleanTitle: a runaway title is clamped, never split across a surrogate pair', () => {
  const huge = cleanTitle('x'.repeat(5000));
  assert.equal(huge.length, DESC_MAX);
  assert.ok(huge.endsWith('…'));
  const emoji = cleanTitle('🎉'.repeat(500));
  assert.ok(emoji.length <= DESC_MAX, `clamped to ${DESC_MAX} UTF-16 units, got ${emoji.length}`);
  assert.equal(emoji, '🎉'.repeat(79) + '…', 'characters are dropped whole');
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji), false);
});

test('clampText bounds UTF-16 units and keeps characters whole', () => {
  assert.equal(clampText('abc', 10), 'abc');
  assert.equal(clampText('y'.repeat(300), 160).length, 160);
  // 79 emoji = 158 units; the 80th would pass 159, so it is dropped whole.
  assert.equal(clampText('🎉'.repeat(200), 160), '🎉'.repeat(79) + '…');
  assert.equal(clampText('字'.repeat(300), 160), '字'.repeat(159) + '…');
  // An emoji straddling the cut is not split.
  const straddle = 'a'.repeat(158) + '🎉'.repeat(10);
  const cut = clampText(straddle, 160);
  assert.equal(cut, 'a'.repeat(158) + '…');
  assert.equal(cut.length, 159);
});

test('composeDescription clamps without splitting a pair either', () => {
  const text = composeDescription({ kind: 'interactive-chat', turn: 12, title: '🎉'.repeat(400) });
  assert.ok(text.length <= DESC_MAX, `clamped to ${DESC_MAX} UTF-16 units, got ${text.length}`);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text), false);
});

test('kindForSession: dsh vocabulary, opencode only when nothing is known', () => {
  assert.equal(kindForSession({}), KIND.unknown);
  assert.equal(kindForSession({ known: false, parentID: 'p' }), KIND.unknown);
  assert.equal(kindForSession({ known: true }), KIND.chat);
  assert.equal(kindForSession({ known: true, parentID: 'ses_parent' }), KIND.subagent);
  assert.equal(kindForSession({ known: true, compacting: true }), KIND.compaction);
  assert.equal(kindForSession({ known: true, parentID: 'p', compacting: true }), KIND.subagent);
});

test('kindForAgent: opencode’s hidden housekeeping agents name their call', () => {
  assert.equal(kindForAgent('title'), KIND.settitle);
  assert.equal(kindForAgent('compaction'), KIND.compaction);
  // dsh's vocabulary has nothing for opencode's session summary, so it joins
  // the open set of kinds under its own name rather than being mislabelled a
  // chat turn.
  assert.equal(kindForAgent('summary'), 'summary');
  assert.equal(kindForAgent('build'), null);
  assert.equal(kindForAgent('general'), null);
  assert.equal(kindForAgent(undefined), null);
  assert.equal(kindForAgent(42), null);
});

test('bounded: passes a value through', async () => {
  assert.equal(await bounded(Promise.resolve(1), 50, 'fallback'), 1);
});

test('bounded: a rejection yields the fallback, never a throw', async () => {
  assert.equal(await bounded(Promise.reject(new Error('boom')), 50, 'fallback'), 'fallback');
});

test('bounded: a slow promise yields the fallback and fires onTimeout', async () => {
  let aborted = false;
  const started = Date.now();
  const value = await bounded(new Promise(() => {}), 20, 'fallback', () => {
    aborted = true;
  });
  assert.equal(value, 'fallback');
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 500, 'the ceiling actually bounds the wait');
});

test('bounded: a non-positive ceiling does not time out', async () => {
  assert.equal(await bounded(Promise.resolve('x'), 0, 'fallback'), 'x');
});

test('bounded: the losing work keeps running and is not awaited again', async () => {
  let late = null;
  const work = new Promise((resolve) => {
    setTimeout(() => resolve('late'), 10);
  }).then((v) => {
    late = v;
    return v;
  });
  assert.equal(await bounded(work, 2, 'timeout'), 'timeout');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(late, 'late');
});

const pendingTimeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;

test('bounded clears its guard timer when the work wins the race', async () => {
  const baseline = pendingTimeouts();
  // Resolved off a microtask/immediate so the only Timeout in sight is the guard.
  const work = new Promise((resolve) => setImmediate(() => resolve('x')));
  assert.equal(await bounded(work, 5_000, 'fallback'), 'x');
  assert.equal(pendingTimeouts(), baseline, 'a settled lookup leaves no timer behind');
});

test('bounded leaves no timer behind after it times out', async () => {
  const baseline = pendingTimeouts();
  assert.equal(await bounded(new Promise(() => {}), 5, 'fallback'), 'fallback');
  assert.equal(pendingTimeouts(), baseline, 'the fired guard is gone');
});

// --- promptSnippet: the user's words as a stand-in title ------------------------------

test('promptSnippet flattens whitespace and control characters', () => {
  assert.equal(promptSnippet('  fix   the\n\tdeploy\u001b[31m script  '), 'fix the deploy [31m script');
  assert.equal(promptSnippet('short'), 'short');
});

test('promptSnippet is null for nothing usable', () => {
  for (const value of [undefined, null, 42, '', '   ', '\n\t\n']) assert.equal(promptSnippet(value), null, String(value));
});

test('promptSnippet cuts at a word near the end and ellipsises, within PROMPT_MAX', () => {
  const out = promptSnippet('word '.repeat(50));
  assert.ok(out.length <= PROMPT_MAX);
  assert.ok(out.endsWith('word…'), out);
});

test('promptSnippet hard-cuts a long unbroken string, and never splits a surrogate pair', () => {
  const blob = 'x'.repeat(500);
  assert.equal(promptSnippet(blob).length, PROMPT_MAX);
  const astral = '😀'.repeat(200);
  const out = promptSnippet(astral);
  assert.ok(out.length <= PROMPT_MAX);
  assert.doesNotMatch(out, /[\ud800-\udbff](?![\udc00-\udfff])/, 'no lone high surrogate');
  assert.equal(JSON.parse(JSON.stringify(out)), out, 'it survives the wire');
});

test('promptSnippet bounds the work it does on a huge message', () => {
  assert.ok(promptSnippet('a '.repeat(5_000_000)).length <= PROMPT_MAX);
});

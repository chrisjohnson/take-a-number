import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DESC_MAX,
  KIND,
  bounded,
  cleanTitle,
  composeDescription,
  describeCall,
  genericDescription,
  kindForAgent,
  kindForSession,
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

test('cleanTitle: the pre-title placeholder and blanks read as no title', () => {
  assert.equal(cleanTitle('New session - 2026-11-16T16:34:05.580Z'), null);
  assert.equal(cleanTitle('new session - whatever'), null);
  assert.equal(cleanTitle('   '), null);
  assert.equal(cleanTitle(undefined), null);
  assert.equal(cleanTitle(42), null);
  assert.equal(cleanTitle(' Fix the deploy script '), 'Fix the deploy script');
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

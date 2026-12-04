import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSessionMeta } from '../session-meta.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A delay that never keeps the test process alive. */
const stall = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });

/**
 * A stand-in for the opencode SDK client (`input.client`). Records call counts
 * and the signal each call carried, and can be told to stall, fail or answer
 * with junk — every path the plugin has to survive.
 */
function makeClient(overrides = {}) {
  const calls = { get: 0, messages: 0, signals: [] };
  const DEFAULT_SESSION = { id: 'ses_1', title: 'Fix the deploy script' };
  const DEFAULT_MESSAGES = [{ info: { role: 'user', id: 'msg_1' } }];
  const sessionValue = 'session' in overrides ? overrides.session : DEFAULT_SESSION;
  const messagesValue = 'messages' in overrides ? overrides.messages : DEFAULT_MESSAGES;
  const answer = async (value, delayMs, error) => {
    if (delayMs) await stall(delayMs);
    if (error !== undefined) throw error;
    return typeof value === 'function' ? value() : value;
  };
  const session = {
    get: async (options) => {
      calls.get += 1;
      calls.signals.push(options?.signal ?? null);
      return answer({ data: sessionValue }, overrides.getDelayMs, overrides.getError);
    },
    messages: async (options) => {
      calls.messages += 1;
      calls.messagesQuery = options?.query;
      calls.signals.push(options?.signal ?? null);
      return answer({ data: messagesValue }, overrides.messagesDelayMs, overrides.messagesError);
    },
  };
  return { client: { session }, calls };
}

const userMessages = (n) => Array.from({ length: n }, (_, i) => ({ info: { role: 'user', id: `msg_${i + 1}` } }));

test('no client at all: everything unknown, nothing thrown', async () => {
  const meta = createSessionMeta({ client: undefined });
  assert.equal(meta.usable, false);
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }), {
    kind: 'opencode',
    sessionTitle: null,
    turn: null,
  });
});

test('no session id: unknown without touching the client', async () => {
  const { client, calls } = makeClient();
  const meta = createSessionMeta({ client });
  assert.deepEqual(await meta.describe({}), { kind: 'opencode', sessionTitle: null, turn: null });
  assert.equal(calls.get, 0);
  assert.equal(calls.messages, 0);
});

test('title and turn come from opencode’s own session data', async () => {
  const { client } = makeClient({
    session: { id: 'ses_1', title: 'Fix the deploy script' },
    messages: [...userMessages(6), { info: { role: 'assistant', id: 'msg_a' } }],
  });
  const meta = createSessionMeta({ client });
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_6' }), {
    kind: 'interactive-chat',
    sessionTitle: 'Fix the deploy script',
    turn: 6,
  });
});

test('a child session is a subagent call', async () => {
  const { client } = makeClient({ session: { id: 'ses_2', title: 'Research codes (@general subagent)', parentID: 'ses_1' } });
  const meta = createSessionMeta({ client });
  const out = await meta.describe({ sessionID: 'ses_2', messageID: 'msg_1' });
  assert.equal(out.kind, 'subagent');
  assert.equal(out.sessionTitle, 'Research codes (@general subagent)');
  assert.equal(out.turn, 1);
});

test('a session being compacted is a compaction call', async () => {
  const { client } = makeClient({ session: { id: 'ses_3', title: 'Long session', time: { created: 1, updated: 2, compacting: 3 } } });
  const meta = createSessionMeta({ client });
  assert.equal((await meta.describe({ sessionID: 'ses_3', messageID: 'msg_1' })).kind, 'compaction');
});

test('the "New session - …" placeholder is not a title', async () => {
  const { client } = makeClient({
    session: { id: 'ses_4', title: 'New session - 2026-11-16T16:34:05.580Z' },
    messages: userMessages(2),
  });
  const meta = createSessionMeta({ client });
  const out = await meta.describe({ sessionID: 'ses_4', messageID: 'msg_2' });
  assert.equal(out.sessionTitle, null);
  assert.equal(out.turn, 2);
  // The session was read, so the kind is known even without a title.
  assert.equal(out.kind, 'interactive-chat');
});

test('cached per session: one user turn costs one lookup, not one per call', async () => {
  const { client, calls } = makeClient({ messages: userMessages(3) });
  const meta = createSessionMeta({ client });
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_3' })).turn, 3);
  }
  assert.equal(calls.get, 1);
  assert.equal(calls.messages, 1);
});

test('a new user message re-counts and the turn advances', async () => {
  const { client, calls } = makeClient({ messages: userMessages(1) });
  const meta = createSessionMeta({ client });
  assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' })).turn, 1);
  client.session.messages = async () => ({ data: userMessages(2) });
  assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_2' })).turn, 2);
  assert.equal(calls.messages, 1, 'the second turn used the replaced reader');
});

test('without a message id the turn is re-read on a TTL, not per call', async () => {
  const { client, calls } = makeClient({ messages: userMessages(4) });
  const meta = createSessionMeta({ client, turnTtlMs: 60 });
  assert.equal((await meta.describe({ sessionID: 'ses_1' })).turn, 4);
  assert.equal((await meta.describe({ sessionID: 'ses_1' })).turn, 4);
  assert.equal(calls.messages, 1);
  await sleep(90);
  assert.equal((await meta.describe({ sessionID: 'ses_1' })).turn, 4);
  assert.equal(calls.messages, 2);
});

test('a failed lookup is simply unknown (and is not retried instantly)', async () => {
  const { client, calls } = makeClient({ getError: new Error('ECONNREFUSED'), messagesError: new Error('ECONNREFUSED') });
  const meta = createSessionMeta({ client });
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }), {
    kind: 'opencode',
    sessionTitle: null,
    turn: null,
  });
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }), {
    kind: 'opencode',
    sessionTitle: null,
    turn: null,
  });
  assert.equal(calls.get, 1, 'the retry cooldown held');
  assert.equal(calls.messages, 1);
});

test('malformed responses are ignored', async () => {
  const { client } = makeClient({ session: null, messages: { not: 'an array' } });
  const meta = createSessionMeta({ client });
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }), {
    kind: 'opencode',
    sessionTitle: null,
    turn: null,
  });
});

test('a slow server costs at most timeoutMs, then the cache (empty) is used', async () => {
  const { client } = makeClient({ getDelayMs: 5_000, messagesDelayMs: 5_000 });
  const meta = createSessionMeta({ client, timeoutMs: 40 });
  const started = Date.now();
  const out = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `bounded by the ceiling, took ${elapsed}ms`);
  assert.ok(elapsed >= 30, 'it really waited for the ceiling');
  assert.deepEqual(out, { kind: 'opencode', sessionTitle: null, turn: null });
});

test('a timed-out lookup is aborted', async () => {
  const { client, calls } = makeClient({ getDelayMs: 5_000, messagesDelayMs: 5_000 });
  const meta = createSessionMeta({ client, timeoutMs: 20 });
  await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  const signals = calls.signals.filter((s) => s !== null);
  assert.ok(signals.length > 0, 'the calls carried an abort signal');
  await sleep(10);
  assert.ok(signals.every((s) => s.aborted === true), 'every stalled call was aborted');
});

test('a late answer still lands in the cache for the next call', async () => {
  const { client, calls } = makeClient({ getDelayMs: 60, messagesDelayMs: 60, messages: userMessages(2) });
  const meta = createSessionMeta({ client, timeoutMs: 20 });
  assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_2' })).sessionTitle, null);
  await sleep(120);
  const out = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_2' });
  assert.equal(out.sessionTitle, 'Fix the deploy script');
  assert.equal(out.turn, 2);
  assert.equal(calls.get, 1, 'the late answer was reused, not refetched');
});

test('in-flight lookups are shared between concurrent calls', async () => {
  const { client, calls } = makeClient({ getDelayMs: 30, messagesDelayMs: 30 });
  const meta = createSessionMeta({ client });
  const [a, b] = await Promise.all([
    meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }),
    meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }),
  ]);
  assert.equal(a.sessionTitle, 'Fix the deploy script');
  assert.equal(b.sessionTitle, 'Fix the deploy script');
  assert.equal(calls.get, 1);
  assert.equal(calls.messages, 1);
});

test('the messages window is capped, so a huge session is not slurped', async () => {
  const { client, calls } = makeClient();
  const meta = createSessionMeta({ client, messagesLimit: 12 });
  await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  assert.deepEqual(calls.messagesQuery, { limit: 12 });
});

test('observe() folds a pushed session title in without a lookup', async () => {
  const { client, calls } = makeClient({ session: { id: 'ses_1', title: 'New session - 2026-11-16T16:34:05.580Z' } });
  const meta = createSessionMeta({ client });
  assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' })).sessionTitle, null);
  assert.equal(calls.get, 1);
  meta.observe({ type: 'session.updated', properties: { info: { id: 'ses_1', title: 'Deploy script fix' } } });
  const out = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  assert.equal(out.sessionTitle, 'Deploy script fix');
  assert.equal(calls.get, 1, 'the pushed title was used as-is');
});

test('observe() ignores junk and sessions this process is not gating', async () => {
  const { client } = makeClient();
  const meta = createSessionMeta({ client });
  for (const event of [undefined, null, { type: 'message.part.updated' }, { type: 'session.updated' }, { type: 'session.updated', properties: { info: { id: 'ses_other', title: 'Elsewhere' } } }]) {
    meta.observe(event);
  }
  assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' })).sessionTitle, 'Fix the deploy script');
});

test('sessions are bounded: the oldest is evicted first', async () => {
  const { client } = makeClient();
  const meta = createSessionMeta({ client, maxSessions: 2 });
  await meta.describe({ sessionID: 'ses_a', messageID: 'msg_1' });
  await meta.describe({ sessionID: 'ses_b', messageID: 'msg_1' });
  await meta.describe({ sessionID: 'ses_c', messageID: 'msg_1' });
  // 'ses_a' is gone; re-describing it costs a fresh lookup rather than throwing.
  assert.equal((await meta.describe({ sessionID: 'ses_a', messageID: 'msg_1' })).turn, 1);
});

test('a client without a session namespace is inert', async () => {
  const meta = createSessionMeta({ client: {} });
  assert.equal(meta.usable, false);
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }), {
    kind: 'opencode',
    sessionTitle: null,
    turn: null,
  });
});

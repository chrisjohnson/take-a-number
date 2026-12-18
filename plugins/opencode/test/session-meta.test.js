import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSessionMeta } from '../session-meta.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A delay that never keeps the test process alive, and that behaves like fetch:
 * it rejects as soon as the caller's signal aborts.
 */
const stall = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
    signal?.addEventListener?.(
      'abort',
      () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      },
      { once: true },
    );
  });

/**
 * A stand-in for the opencode SDK client (`input.client`). Records call counts
 * and the signal each call carried, and can be told to stall, fail or answer
 * with junk — every path the plugin has to survive. `messages` may be a
 * function of the request options, so a fake can answer the windowed call and
 * the full-history call differently.
 */
function makeClient(overrides = {}) {
  const calls = { get: 0, messages: 0, signals: [] };
  const DEFAULT_SESSION = { id: 'ses_1', title: 'Fix the deploy script' };
  const DEFAULT_MESSAGES = [{ info: { role: 'user', id: 'msg_1' } }];
  const sessionValue = 'session' in overrides ? overrides.session : DEFAULT_SESSION;
  const messagesValue = 'messages' in overrides ? overrides.messages : DEFAULT_MESSAGES;
  const answer = async (data, delayMs, error, signal) => {
    if (delayMs) await stall(delayMs, signal);
    if (error !== undefined) throw error;
    return { data };
  };
  const session = {
    get: async (options) => {
      calls.get += 1;
      calls.signals.push(options?.signal ?? null);
      const value = typeof sessionValue === 'function' ? sessionValue(options) : sessionValue;
      return answer(value, overrides.getDelayMs, overrides.getError, overrides.ignoreSignal ? undefined : options?.signal);
    },
    messages: async (options) => {
      calls.messages += 1;
      calls.messagesQuery = options?.query;
      calls.signals.push(options?.signal ?? null);
      const value = typeof messagesValue === 'function' ? messagesValue(options) : messagesValue;
      return answer(value, overrides.messagesDelayMs, overrides.messagesError, overrides.ignoreSignal ? undefined : options?.signal);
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
    prompt: null,
  });
});

test('no session id: unknown without touching the client', async () => {
  const { client, calls } = makeClient();
  const meta = createSessionMeta({ client });
  assert.deepEqual(await meta.describe({}), { kind: 'opencode', sessionTitle: null, turn: null, prompt: null });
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
    prompt: null,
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
    prompt: null,
  });
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }), {
    kind: 'opencode',
    sessionTitle: null,
    turn: null,
    prompt: null,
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
    prompt: null,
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
  assert.deepEqual(out, { kind: 'opencode', sessionTitle: null, turn: null, prompt: null });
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
  // A client that does not honour the abort (an SDK without signal support):
  // the call is abandoned, but its answer is still folded into the cache.
  const { client, calls } = makeClient({ ignoreSignal: true, getDelayMs: 60, messagesDelayMs: 60, messages: userMessages(2) });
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

test('the oldest session is evicted: it costs a fresh lookup, a retained one does not', async () => {
  const { client, calls } = makeClient();
  const meta = createSessionMeta({ client, maxSessions: 2 });
  await meta.describe({ sessionID: 'ses_a', messageID: 'msg_1' });
  await meta.describe({ sessionID: 'ses_b', messageID: 'msg_1' });
  const afterTwo = calls.get;
  assert.equal(afterTwo, 2, 'both sessions were read once');

  await meta.describe({ sessionID: 'ses_b', messageID: 'msg_1' });
  assert.equal(calls.get, afterTwo, 'a retained session is served from the cache');

  await meta.describe({ sessionID: 'ses_c', messageID: 'msg_1' }); // pushes ses_a out
  const afterThree = calls.get;
  await meta.describe({ sessionID: 'ses_a', messageID: 'msg_1' });
  assert.equal(calls.get, afterThree + 1, 'the evicted session had to be read again');
  await meta.describe({ sessionID: 'ses_c', messageID: 'msg_1' });
  assert.equal(calls.get, afterThree + 1, 'the newest session survived the eviction');
});

test('a describe leaves no pending timer behind once its lookups settle', async () => {
  const { client } = makeClient({ messages: userMessages(1) });
  const meta = createSessionMeta({ client, timeoutMs: 5_000 });
  const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const baseline = timeouts();
  const out = await meta.describe({ sessionID: 's', messageID: 'msg_1' });
  assert.equal(out.sessionTitle, 'Fix the deploy script');
  assert.equal(timeouts(), baseline, 'the naming guard was cleared, not left to burn for 5 s');
});

test('a describe whose lookup was abandoned leaves no pending timer either', async () => {
  let release = null;
  const { client } = makeClient();
  // A get that only settles when the test says so: no timer of its own can be
  // confused with the guard timer under test.
  client.session.get = () => new Promise((resolve) => { release = () => resolve({ data: { id: 's', title: 'Too late' } }); });
  client.session.messages = () => Promise.resolve({ data: userMessages(1) });
  const meta = createSessionMeta({ client, timeoutMs: 20 });
  const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const baseline = timeouts();
  const out = await meta.describe({ sessionID: 's', messageID: 'msg_1' });
  assert.equal(out.sessionTitle, null, 'the ceiling won the race');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timeouts(), baseline, 'the abandoned lookup cleared its guard timer');
});

test('observe() alone makes the kind inferable: read is not the same as titled', async () => {
  const { client } = makeClient({ session: null }); // the get yields nothing usable
  const meta = createSessionMeta({ client });
  assert.equal((await meta.describe({ sessionID: 'ses_o', messageID: 'msg_1' })).kind, 'opencode');
  meta.observe({
    type: 'session.updated',
    properties: { info: { id: 'ses_o', title: 'Child session - 2026-11-16T16:34:05.580Z', parentID: 'ses_root' } },
  });
  const out = await meta.describe({ sessionID: 'ses_o', messageID: 'msg_1' });
  assert.equal(out.kind, 'subagent', 'the pushed session info settled the kind');
  assert.equal(out.sessionTitle, null, 'the placeholder is still not a title');
});

test('a placeholder pushed on the bus does not stall the real title lookup', async () => {
  let clock = 0;
  const PLACEHOLDER = { id: 'ses_p', title: 'New session - 2026-11-16T16:34:05.580Z' };
  const { client } = makeClient({ session: PLACEHOLDER });
  const meta = createSessionMeta({ client, now: () => clock });
  assert.equal((await meta.describe({ sessionID: 'ses_p', messageID: 'msg_1' })).sessionTitle, null);
  // opencode pushes an update that still carries the placeholder (t = 2000).
  clock = 2_000;
  meta.observe({ type: 'session.updated', properties: { info: PLACEHOLDER } });
  // The title model finishes; the next call must be allowed to go and look.
  client.session.get = async () => ({ data: { id: 'ses_p', title: 'Real at last' } });
  clock = 3_100;
  assert.equal((await meta.describe({ sessionID: 'ses_p', messageID: 'msg_1' })).sessionTitle, 'Real at last');
});

test('concurrent describes for different user messages each get their own turn', async () => {
  const { client } = makeClient({ messages: userMessages(2) });
  const meta = createSessionMeta({ client });
  const [first, second] = await Promise.all([
    meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }),
    meta.describe({ sessionID: 'ses_1', messageID: 'msg_2' }),
  ]);
  assert.equal(first.turn, 1, 'the first turn must not be swallowed by the second');
  assert.equal(second.turn, 2);
});

test('the caller’s abort signal cancels the in-flight SDK requests', async () => {
  const { client, calls } = makeClient({ getDelayMs: 5_000, messagesDelayMs: 5_000 });
  const meta = createSessionMeta({ client, timeoutMs: 5_000 });
  const controller = new AbortController();
  const pending = meta.describe({ sessionID: 'ses_1', messageID: 'msg_1', signal: controller.signal });
  await sleep(20);
  assert.equal(calls.get, 1, 'still in flight before the abort');
  controller.abort();
  const out = await pending; // the jobs reject on abort, so describe returns
  assert.equal(out.sessionTitle, null);
  const signals = calls.signals.filter((s) => s !== null);
  assert.ok(signals.length > 0 && signals.every((s) => s.aborted === true), 'every request was aborted');
});

test('a describe given an already-aborted signal does not reach the server', async () => {
  const { client, calls } = makeClient();
  const meta = createSessionMeta({ client });
  const controller = new AbortController();
  controller.abort();
  const out = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1', signal: controller.signal });
  assert.equal(out.sessionTitle, null);
  assert.equal(calls.messages, 0);
});

test('a session longer than the window is counted from the whole history', async () => {
  const full = userMessages(500);
  const { client } = makeClient({
    // opencode returns the tail of the history for a `limit` query and the
    // whole history when unbounded: only the second can prove an ordinal.
    messages: (options) => (options?.query?.limit !== undefined ? full.slice(-200) : full),
  });
  const meta = createSessionMeta({ client });
  const out = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_500' });
  assert.equal(out.turn, 500, 'the window ordinal (200) would be a wrong number');
});

test('a truncated window that cannot be completed yields no turn', async () => {
  const full = userMessages(500);
  const { client } = makeClient({
    messages: (options) => (options?.query?.limit !== undefined ? full.slice(-200) : null),
  });
  const meta = createSessionMeta({ client });
  assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_500' })).turn, null);
});

test('a message id that is not in the history yields no turn', async () => {
  const { client } = makeClient({ messages: userMessages(3) });
  const meta = createSessionMeta({ client });
  const out = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_not_here' });
  assert.equal(out.turn, null, 'the window count is not this call’s turn');
});

test('a client without a session namespace is inert', async () => {
  const meta = createSessionMeta({ client: {} });
  assert.equal(meta.usable, false);
  assert.deepEqual(await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' }), {
    kind: 'opencode',
    sessionTitle: null,
    turn: null,
    prompt: null,
  });
});

// --- the user's instruction, for a call whose session has no title yet --------------------

const withText = (id, ...texts) => ({ info: { role: 'user', id }, parts: texts.map((text) => (typeof text === 'string' ? { type: 'text', text } : text)) });

test('the prompt is a snippet of the user message this call answers', async () => {
  const { client } = makeClient({
    session: { id: 'ses_1', title: 'New session - 2026-12-18T01:02:03.004Z' },
    messages: [withText('msg_1', 'Fix the deploy script'), { info: { role: 'assistant', id: 'msg_a' } }, withText('msg_2', 'now   add\n\na dry-run flag')],
  });
  const meta = createSessionMeta({ client });
  const first = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  assert.equal(first.prompt, 'Fix the deploy script');
  const second = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_2' });
  assert.equal(second.prompt, 'now add a dry-run flag', 'whitespace and newlines collapse');
  assert.equal(second.sessionTitle, null, 'a placeholder title is still no title; the prompt is separate');
});

test('synthetic and ignored text parts are not what the user said', async () => {
  const { client } = makeClient({
    messages: [withText('msg_1', { type: 'text', text: 'Called the Read tool with the following input', synthetic: true }, { type: 'text', text: 'hidden', ignored: true }, { type: 'file', url: 'file:///x' }, 'Summarize this file')],
  });
  const meta = createSessionMeta({ client });
  assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' })).prompt, 'Summarize this file');
});

test('a message with no text (an attachment only) has no prompt, and that is fine', async () => {
  const { client } = makeClient({ messages: [{ info: { role: 'user', id: 'msg_1' }, parts: [{ type: 'file', url: 'file:///x' }] }] });
  const meta = createSessionMeta({ client });
  const out = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  assert.equal(out.prompt, null);
  assert.equal(out.turn, 1);
});

test('a long instruction is cut at a word, once, to the snippet length', async () => {
  const long = 'please '.repeat(60).trim();
  const { client } = makeClient({ messages: [withText('msg_1', long)] });
  const meta = createSessionMeta({ client });
  const { prompt } = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  assert.ok(prompt.length <= 80, `${prompt.length}`);
  assert.ok(prompt.endsWith('please…'), prompt);
});

test('the prompt is cached with the turn: one user message, one lookup', async () => {
  const { client, calls } = makeClient({ messages: [withText('msg_1', 'Fix the deploy script')] });
  const meta = createSessionMeta({ client });
  await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  const again = await meta.describe({ sessionID: 'ses_1', messageID: 'msg_1' });
  assert.equal(again.prompt, 'Fix the deploy script');
  assert.equal(calls.messages, 1);
});

test('without a message id the prompt is the latest user message', async () => {
  const { client } = makeClient({ messages: [withText('msg_1', 'first thing'), withText('msg_2', 'second thing')] });
  const meta = createSessionMeta({ client });
  const out = await meta.describe({ sessionID: 'ses_1' });
  assert.deepEqual([out.turn, out.prompt], [2, 'second thing']);
});

test('prompts are evicted with their turns, so the per-session cache stays bounded', async () => {
  const { client } = makeClient({ messages: Array.from({ length: 8 }, (_, i) => withText(`msg_${i + 1}`, `ask ${i + 1}`)) });
  const meta = createSessionMeta({ client, turnCacheSize: 2 });
  for (let i = 1; i <= 8; i += 1) assert.equal((await meta.describe({ sessionID: 'ses_1', messageID: `msg_${i}` })).prompt, `ask ${i}`);
});

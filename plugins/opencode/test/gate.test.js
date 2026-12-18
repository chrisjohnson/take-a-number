import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createGate } from '../gate.mjs';

const QUEUES = [{ queue: 'apu', models: ['big-moe', 'small-dense'] }];

function fakeTan(overrides = {}) {
  const calls = { acquire: [], waitFor: [], release: [], cancel: [] };
  const tan = {
    calls,
    acquire: async (fields) => {
      calls.acquire.push(fields);
      return overrides.acquire ? overrides.acquire(fields) : { status: 'granted', leaseId: 'L1', queue: 'apu', claimToken: 'tok-1' };
    },
    waitFor: async (fields) => {
      calls.waitFor.push(fields);
      return overrides.waitFor ? overrides.waitFor(fields) : { status: 'granted', leaseId: 'L2', queue: 'apu', claimToken: 'tok-2' };
    },
    release: (leaseId) => calls.release.push(leaseId),
    cancel: (waiterId) => calls.cancel.push(waiterId),
  };
  return tan;
}

function make(overrides = {}, gateOpts = {}) {
  const tan = fakeTan(overrides);
  const { gate } = createGate({ tan, instance: 'oc', queues: QUEUES, ...gateOpts });
  return { tan, gate };
}

test('unmapped model (plugin view) passes through without a daemon round-trip', async () => {
  const { tan, gate } = make();
  const headers = await gate({ model: 'deepseek-flash', sessionID: 's1' });
  assert.deepEqual(headers, {});
  assert.equal(tan.calls.acquire.length, 0);
});

test('empty model passes through', async () => {
  const { tan, gate } = make();
  assert.deepEqual(await gate({ model: '' }), {});
  assert.deepEqual(await gate({}), {});
  assert.equal(tan.calls.acquire.length, 0);
});

test('mapped + immediate grant returns the claim headers and attribution fields', async () => {
  const { tan, gate } = make();
  const headers = await gate({ model: 'big-moe', sessionID: 'ses_123', agent: 'build' });
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-1' });
  assert.equal(tan.calls.acquire.length, 1);
  // No describe injected → the plugin's historical generic naming, with the
  // agent preserved in `meta` (stored verbatim by the daemon).
  assert.deepEqual(tan.calls.acquire[0], {
    model: 'big-moe',
    kind: 'opencode',
    session: 'ses_123',
    description: 'opencode · build',
    meta: { agent: 'build' },
  });
});

test('dsh-style naming: kind, sessionTitle, turn and the composed description', async () => {
  const { tan, gate } = make({}, {
    describe: async () => ({ kind: 'interactive-chat', sessionTitle: 'Fix the deploy script', turn: 7 }),
  });
  await gate({ model: 'big-moe', sessionID: 'ses_123', agent: 'build', messageID: 'msg_7' });
  assert.deepEqual(tan.calls.acquire[0], {
    model: 'big-moe',
    kind: 'interactive-chat',
    session: 'ses_123',
    description: 'interactive-chat · turn 7 · “Fix the deploy script”',
    sessionTitle: 'Fix the deploy script',
    turn: 7,
    meta: { agent: 'build' },
  });
});

test('provider is never sent: it is the daemon’s routing key, not card metadata', async () => {
  const { tan, gate } = make();
  // The hook knows a providerID; the acquire fields must not carry it.
  await gate({ model: 'big-moe', provider: 'apu', sessionID: 'ses_1', agent: 'build' });
  assert.equal('provider' in tan.calls.acquire[0], false, JSON.stringify(tan.calls.acquire[0]));
});

test('a provider id that matches a configured model name does not map an unmapped model', async () => {
  const { tan, gate } = make();
  // 'big-moe' is queued; a cloud model whose providerID happens to equal it must
  // still pass through unmapped, because the gate maps on the model alone.
  const headers = await gate({ model: 'claude-haiku', provider: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.deepEqual(headers, {});
  assert.equal(tan.calls.acquire.length, 0);
});

test('naming reaches the daemon on the queued path too (promoted grant)', async () => {
  const { tan, gate } = make(
    { acquire: () => ({ status: 'queued', waiterId: 'w1', queue: 'apu', position: 1 }) },
    { describe: async () => ({ kind: 'subagent', sessionTitle: 'Research the codes', turn: 2 }) },
  );
  await gate({ model: 'big-moe', sessionID: 'ses_9', agent: 'general' });
  assert.equal(tan.calls.acquire[0].kind, 'subagent');
  assert.equal(tan.calls.acquire[0].sessionTitle, 'Research the codes');
  assert.equal(tan.calls.acquire[0].turn, 2);
  assert.equal(tan.calls.acquire[0].description, 'subagent · turn 2 · “Research the codes”');
});

test('describe that throws falls back to the generic description (fail-open)', async () => {
  const { tan, gate } = make({}, {
    describe: async () => {
      throw new Error('sdk exploded');
    },
  });
  const headers = await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-1' });
  assert.equal(tan.calls.acquire[0].description, 'opencode · build');
  assert.equal(tan.calls.acquire[0].kind, 'opencode');
  assert.equal(tan.calls.acquire[0].sessionTitle, undefined);
  assert.equal(tan.calls.acquire[0].turn, undefined);
});

test('describe that rejects synchronously falls back too', async () => {
  const { tan, gate } = make({}, {
    describe: () => {
      throw new Error('no client');
    },
  });
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.equal(tan.calls.acquire[0].description, 'opencode · build');
});

test('a hung describe is cut off by describeTimeoutMs and the call proceeds', async () => {
  const { tan, gate } = make(
    {},
    {
      describeTimeoutMs: 30,
      describe: () => new Promise(() => {}), // never settles
    },
  );
  const started = Date.now();
  const headers = await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.ok(Date.now() - started < 500, 'the naming ceiling must bound the wait');
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-1' });
  assert.equal(tan.calls.acquire[0].description, 'opencode · build');
});

test('the gate hands describe an abort signal and fires it on overrun', async () => {
  let sawSignal = null;
  let aborted = false;
  const { gate } = make(
    {},
    {
      describeTimeoutMs: 20,
      describe: ({ signal }) =>
        new Promise((resolve) => {
          sawSignal = signal;
          signal?.addEventListener?.('abort', () => {
            aborted = true;
            resolve({});
          });
        }),
    },
  );
  const headers = await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.ok(sawSignal, 'describe must be given an AbortSignal');
  assert.equal(aborted, true, 'the ceiling aborts the lookup it abandoned');
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-1' });
});

test('a describe that rejects when aborted still gates the call', async () => {
  let aborted = false;
  const { tan, gate } = make(
    {},
    {
      describeTimeoutMs: 20,
      describe: ({ signal }) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener?.('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    },
  );
  const headers = await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.equal(aborted, true, 'the abandoned lookup was cancelled, not left running');
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-1' });
  assert.equal(tan.calls.acquire[0].description, 'opencode · build');
});

test('describe receives the session and message ids', async () => {
  const seen = [];
  const { gate } = make({}, { describe: async (args) => { seen.push(args); return {}; } });
  await gate({ model: 'big-moe', sessionID: 'ses_9', agent: 'build', messageID: 'msg_3' });
  assert.equal(seen[0].sessionID, 'ses_9');
  assert.equal(seen[0].messageID, 'msg_3');
});

test('an injected title is re-cleaned: control characters gone, length clamped', async () => {
  const { tan, gate } = make({}, {
    describe: async () => ({
      kind: 'interactive-chat',
      sessionTitle: `Deploy\nfix \u001b[31mred\u001b[0m ${'y'.repeat(500)}`,
      turn: 2,
    }),
  });
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  const fields = tan.calls.acquire[0];
  assert.equal(/[\u0000-\u001f\u007f]/.test(fields.sessionTitle), false, 'no control character reaches the wire');
  assert.ok(fields.sessionTitle.length <= 160, `clamped, got ${fields.sessionTitle.length}`);
  assert.ok(fields.description.length <= 160, `description clamped, got ${fields.description.length}`);
});

test('a placeholder title from describe is treated as no title', async () => {
  const { tan, gate } = make({}, {
    describe: async () => ({ kind: 'interactive-chat', sessionTitle: 'New session - 2026-11-16T16:34:05.580Z', turn: null }),
  });
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.equal(tan.calls.acquire[0].sessionTitle, undefined);
  assert.equal(tan.calls.acquire[0].description, 'opencode · build');
});

test('partial naming composes what it has: title without turn, turn without title', async () => {
  const { tan: titled, gate: gateTitled } = make({}, { describe: async () => ({ kind: 'interactive-chat', sessionTitle: 'Notes', turn: null }) });
  await gateTitled({ model: 'big-moe', sessionID: 's', agent: 'build' });
  const { tan: counted, gate: gateCounted } = make({}, { describe: async () => ({ kind: 'interactive-chat', sessionTitle: null, turn: 3 }) });
  await gateCounted({ model: 'big-moe', sessionID: 's', agent: 'build' });
  assert.equal(titled.calls.acquire[0].description, 'interactive-chat · “Notes”');
  assert.equal(titled.calls.acquire[0].sessionTitle, 'Notes');
  assert.equal(counted.calls.acquire[0].description, 'interactive-chat · turn 3');
  assert.equal(counted.calls.acquire[0].sessionTitle, undefined);
});

test('an opencode housekeeping agent names the call (title → set-title)', async () => {
  const { tan, gate } = make({}, {
    describe: async () => ({ kind: 'interactive-chat', sessionTitle: 'Fix the deploy script', turn: 4 }),
  });
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'title', messageID: 'msg_4' });
  assert.equal(tan.calls.acquire[0].kind, 'set-title');
  assert.equal(tan.calls.acquire[0].description, 'set-title · turn 4 · “Fix the deploy script”');
  assert.deepEqual(tan.calls.acquire[0].meta, { agent: 'title' });
});

test('blank or nonsense naming values are ignored', async () => {
  const { tan, gate } = make({}, { describe: async () => ({ kind: '', sessionTitle: '   ', turn: 0 }) });
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  assert.equal(tan.calls.acquire[0].kind, 'opencode');
  assert.equal(tan.calls.acquire[0].description, 'opencode · build');
  assert.equal(tan.calls.acquire[0].sessionTitle, undefined);
  assert.equal(tan.calls.acquire[0].turn, undefined);
});

test('every client-supplied string is sanitised before it reaches the daemon', async () => {
  const { tan, gate } = make({}, {
    describe: async () => ({ kind: 'interactive\u001bchat', sessionTitle: `Deploy\nfix ${'z'.repeat(400)}`, turn: 2 }),
  });
  await gate({
    model: 'big-moe',
    sessionID: `ses_1
ses_2${'q'.repeat(400)}`,
    agent: 'build\n',
  });
  const fields = tan.calls.acquire[0];
  for (const [key, value] of Object.entries({ ...fields, sessionTitle: fields.sessionTitle ?? '', meta: JSON.stringify(fields.meta) })) {
    assert.equal(/[\u0000-\u001f\u007f]/.test(String(value)), false, `${key} carries a control character`);
    assert.ok(String(value).length <= 160, `${key} is ${String(value).length} long`);
  }
  assert.equal(fields.kind, 'interactive chat', 'the escape byte became a space, inert on any terminal');
  assert.equal(fields.meta.agent, 'build', 'the trailing newline is trimmed away');
  assert.equal(fields.session.length, 160, 'a runaway session id is clamped, not passed through');
});

test('no agent → no meta, generic description is just "opencode"', async () => {
  const { tan, gate } = make();
  await gate({ model: 'big-moe' });
  assert.deepEqual(tan.calls.acquire[0], { model: 'big-moe', kind: 'opencode', description: 'opencode' });
});

test('mapped + queued long-polls to the grant and uses the grant token', async () => {
  const { tan, gate } = make({
    acquire: () => ({ status: 'queued', waiterId: 'w1', queue: 'apu', position: 2 }),
  });
  const headers = await gate({ model: 'big-moe' });
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-2' });
  assert.deepEqual(tan.calls.waitFor, [{ waiterId: 'w1' }]);
  assert.equal(tan.calls.cancel.length, 0);
});

test('still-queued long-poll ticks loop until granted', async () => {
  let ticks = 0;
  const { gate } = make({
    acquire: () => ({ status: 'queued', waiterId: 'w1', queue: 'apu', position: 1 }),
    waitFor: () => {
      ticks += 1;
      return ticks < 3 ? { status: 'still-queued', position: 1 } : { status: 'granted', leaseId: 'L9', queue: 'apu', claimToken: 'tok-9' };
    },
  });
  const headers = await gate({ model: 'big-moe' });
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-9' });
  assert.equal(ticks, 3);
});

test('queued + bounded timeout cancels the waiter and passes through', async () => {
  let t = 0;
  const { tan, gate } = make(
    {
      acquire: () => ({ status: 'queued', waiterId: 'w1', queue: 'apu', position: 1 }),
      waitFor: () => {
        t += 500; // each long-poll tick advances the (fake) clock
        return { status: 'still-queued', position: 1 };
      },
    },
    { acquireTimeoutMs: 1000, now: () => t },
  );
  const headers = await gate({ model: 'big-moe' });
  assert.deepEqual(headers, {});
  assert.deepEqual(tan.calls.cancel, ['w1']);
  assert.equal(tan.calls.release.length, 0);
});

test('degraded acquire passes through without cancel or release', async () => {
  const { tan, gate } = make({ acquire: () => ({ status: 'degraded', leaseId: null, queue: 'big-moe' }) });
  assert.deepEqual(await gate({ model: 'big-moe' }), {});
  assert.equal(tan.calls.cancel.length, 0);
  assert.equal(tan.calls.release.length, 0);
});

test('unlimited (stale map) passes through and releases the synthetic lease', async () => {
  const { tan, gate } = make({ acquire: () => ({ status: 'unlimited', leaseId: 'U1', queue: null }) });
  assert.deepEqual(await gate({ model: 'big-moe' }), {});
  assert.deepEqual(tan.calls.release, ['U1']);
});

test('grant without a claim token passes through (never half-identify)', async () => {
  const { gate } = make({ acquire: () => ({ status: 'granted', leaseId: 'L1', queue: 'apu', claimToken: null }) });
  assert.deepEqual(await gate({ model: 'big-moe' }), {});
});

test('acquire refusal (queue full / reject mode) fails open', async () => {
  const err = new Error('queue "apu" is full');
  err.code = 'QUEUE_FULL';
  const { gate } = make({ acquire: () => { throw err; } });
  assert.deepEqual(await gate({ model: 'big-moe' }), {});
});

test('degraded while queued cancels the waiter and passes through', async () => {
  const { tan, gate } = make({
    acquire: () => ({ status: 'queued', waiterId: 'w1', queue: 'apu', position: 1 }),
    waitFor: () => ({ status: 'degraded' }),
  });
  assert.deepEqual(await gate({ model: 'big-moe' }), {});
  assert.deepEqual(tan.calls.cancel, ['w1']);
});

test('waiter cancelled externally passes through', async () => {
  const { tan, gate } = make({
    acquire: () => ({ status: 'queued', waiterId: 'w1', queue: 'apu', position: 1 }),
    waitFor: () => ({ status: 'cancelled' }),
  });
  assert.deepEqual(await gate({ model: 'big-moe' }), {});
  assert.equal(tan.calls.cancel.length, 0);
});

// --- discovery: no `queues` option means "ask the daemon" ------------------------------

test('without a queues option every model is offered to the daemon (it knows its own map)', async () => {
  const { tan, gate } = make({}, { queues: undefined });
  const headers = await gate({ model: 'anything-at-all', sessionID: 's1', agent: 'build' });
  assert.deepEqual(headers, { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-1' });
  assert.equal(tan.calls.acquire.length, 1);
  assert.equal(tan.calls.acquire[0].model, 'anything-at-all');
});

test('an explicit empty queues array still gates nothing (the old, pinned behaviour)', async () => {
  const { tan, gate } = make({}, { queues: [] });
  assert.deepEqual(await gate({ model: 'big-moe' }), {});
  assert.equal(tan.calls.acquire.length, 0);
});

test('discovery: a model the daemon calls unlimited is left alone for the TTL, then asked about again', async () => {
  let t = 1000;
  const { tan, gate } = make(
    { acquire: () => ({ status: 'unlimited', leaseId: 'U1', queue: null }) },
    { queues: undefined, now: () => t, unmappedTtlMs: 60_000 },
  );
  assert.deepEqual(await gate({ model: 'cloud-model' }), {});
  assert.equal(tan.calls.acquire.length, 1);
  assert.deepEqual(tan.calls.release, ['U1'], 'the synthetic lease is still released at once');
  t += 59_000;
  assert.deepEqual(await gate({ model: 'cloud-model' }), {});
  assert.equal(tan.calls.acquire.length, 1, 'inside the TTL: no round-trip');
  t += 2_000;
  await gate({ model: 'cloud-model' });
  assert.equal(tan.calls.acquire.length, 2, 'after the TTL the daemon is asked again (its map may have changed)');
});

test('discovery: one unmapped model does not stop a mapped one from being gated', async () => {
  const { tan, gate } = make(
    { acquire: (f) => (f.model === 'cloud-model' ? { status: 'unlimited', leaseId: 'U1', queue: null } : { status: 'granted', leaseId: 'L1', queue: 'apu', claimToken: 'tok-1' }) },
    { queues: undefined },
  );
  await gate({ model: 'cloud-model' });
  assert.deepEqual(await gate({ model: 'big-moe' }), { 'x-tan-client': 'oc', 'x-tan-claim': 'tok-1' });
  assert.equal(tan.calls.acquire.length, 2);
});

test('discovery: a daemon in reject mode is asked once per TTL, and every call still fails open', async () => {
  const err = new Error('no queue for model');
  err.code = 'UNMAPPED_REJECTED';
  const { tan, gate } = make({ acquire: () => { throw err; } }, { queues: undefined });
  assert.deepEqual(await gate({ model: 'cloud-model' }), {});
  assert.deepEqual(await gate({ model: 'cloud-model' }), {});
  assert.equal(tan.calls.acquire.length, 1);
});

test('discovery: a transient refusal (queue full) is NOT remembered as "unmapped"', async () => {
  const err = new Error('queue is full');
  err.code = 'QUEUE_FULL';
  const { tan, gate } = make({ acquire: () => { throw err; } }, { queues: undefined });
  await gate({ model: 'big-moe' });
  await gate({ model: 'big-moe' });
  assert.equal(tan.calls.acquire.length, 2);
});

test('discovery: the unmapped memory is bounded', async () => {
  const { tan, gate } = make({ acquire: () => ({ status: 'unlimited', leaseId: 'U', queue: null }) }, { queues: undefined });
  for (let i = 0; i < 400; i += 1) await gate({ model: `m${i}` });
  // the first model was evicted from the 256-entry memory, so it is asked about again
  const before = tan.calls.acquire.length;
  await gate({ model: 'm0' });
  assert.equal(tan.calls.acquire.length, before + 1);
  await gate({ model: 'm399' });
  assert.equal(tan.calls.acquire.length, before + 1, 'a recent one is still remembered');
});

// --- the instruction stands in for a title the session does not have yet -------------------

const describing = (meta) => ({ describe: async () => meta });

test('no session title yet: the user\'s instruction heads the card, and says where it came from', async () => {
  const { tan, gate } = make({}, describing({ kind: 'interactive-chat', sessionTitle: null, turn: 1, prompt: 'Fix the deploy script' }));
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build', messageID: 'm1' });
  const sent = tan.calls.acquire[0];
  assert.equal(sent.sessionTitle, 'Fix the deploy script');
  assert.equal(sent.description, 'interactive-chat · turn 1 · “Fix the deploy script”');
  assert.deepEqual(sent.meta, { agent: 'build', titleFrom: 'prompt' });
});

test('a real session title always wins over the instruction', async () => {
  const { tan, gate } = make({}, describing({ kind: 'interactive-chat', sessionTitle: 'Migrate billing schema', turn: 3, prompt: 'and now the indexes' }));
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build', messageID: 'm1' });
  const sent = tan.calls.acquire[0];
  assert.equal(sent.sessionTitle, 'Migrate billing schema');
  assert.deepEqual(sent.meta, { agent: 'build' }, 'nothing to flag: the title is the session\'s own');
});

test('the housekeeping title call is named by the same instruction', async () => {
  const { tan, gate } = make({}, describing({ kind: 'interactive-chat', sessionTitle: null, turn: 1, prompt: 'Fix the deploy script' }));
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'title', messageID: 'm1' });
  assert.equal(tan.calls.acquire[0].description, 'set-title · turn 1 · “Fix the deploy script”');
});

test('an injected prompt is re-sanitised: control characters and length never reach the wire', async () => {
  const { tan, gate } = make({}, describing({ kind: 'interactive-chat', sessionTitle: null, turn: 1, prompt: `line one\nline two\u0000${'x'.repeat(5000)}` }));
  await gate({ model: 'big-moe', sessionID: 'ses_1', messageID: 'm1' });
  const sent = tan.calls.acquire[0];
  assert.ok(sent.sessionTitle.length <= 80);
  assert.doesNotMatch(sent.sessionTitle, /[\u0000-\u001f]/);
  assert.ok(sent.description.length <= 160);
});

test('no prompt and no title leaves the generic card exactly as before', async () => {
  const { tan, gate } = make({}, describing({ kind: 'opencode', sessionTitle: null, turn: null, prompt: null }));
  await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
  const sent = tan.calls.acquire[0];
  assert.equal(sent.description, 'opencode · build');
  assert.equal('sessionTitle' in sent, false);
  assert.deepEqual(sent.meta, { agent: 'build' });
});

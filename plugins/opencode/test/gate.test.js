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
  await gate({ model: 'big-moe', provider: 'apu', sessionID: 'ses_123', agent: 'build', messageID: 'msg_1' });
  assert.deepEqual(tan.calls.acquire[0], {
    model: 'big-moe',
    kind: 'interactive-chat',
    provider: 'apu',
    session: 'ses_123',
    description: 'interactive-chat · turn 7 · “Fix the deploy script”',
    sessionTitle: 'Fix the deploy script',
    turn: 7,
    meta: { agent: 'build' },
  });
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

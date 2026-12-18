import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Queues } from '../../../daemon/lib/queues.js';
import { Audit } from '../../../daemon/lib/audit.js';
import { EventFeed, handleConnection } from '../../../daemon/lib/protocol.js';
import { TanClient } from '../../../client/index.mjs';
import { createGate } from '../gate.mjs';
import { createSessionMeta } from '../session-meta.mjs';
import { server } from '../index.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const dir = mkdtempSync(join(tmpdir(), 'tan-oc-plugin-'));
const sockPath = join(dir, 'tan.sock');

let udsServer;
let queues;

before(async () => {
  queues = new Queues({
    queues: [{ id: 'apu', limit: 1, models: ['big-moe'] }],
    unmapped: 'unlimited',
    queueLimit: 10,
  });
  const audit = new Audit(join(dir, 'audit'));
  const feed = new EventFeed();
  feed.setFrameBuilder(() => ({ type: 'status', ...queues.snapshot() }));
  udsServer = createServer((socket) => handleConnection(socket, { queues, audit, feed, version: 'test', uptimeMs: () => 1, persistConfig: () => {} }));
  await new Promise((resolve) => udsServer.listen(sockPath, resolve));
});

after(() => {
  udsServer.close();
  rmSync(dir, { recursive: true, force: true });
});

function pluginClient(instance) {
  return new TanClient({ sock: sockPath, harness: 'opencode', instance, capability: 'dynamic', degradedAfterMs: 200 });
}

test('gate acquires a dynamic grant, the proxy claims it by token, release frees the slot', { timeout: 10_000 }, async () => {
  const tan = pluginClient('oc');
  try {
    await tan.connect();
    const { gate } = createGate({ tan, instance: 'oc', queues: [{ queue: 'apu', models: ['big-moe'] }] });
    const headers = await gate({ model: 'big-moe', sessionID: 'ses_1', agent: 'build' });
    assert.equal(headers['x-tan-client'], 'oc');
    assert.ok(headers['x-tan-claim'], 'grant must mint a claim token');
    // Proxy-side claim: exactly what proxy/lib/admit.js does with the headers.
    const claim = await tan.checkout({ model: 'big-moe', instance: 'oc', token: headers['x-tan-claim'] });
    assert.ok(claim.leaseId, 'the token must claim the lease');
    // The token is one-time: a second claim with it misses.
    const again = await tan.checkout({ model: 'big-moe', instance: 'oc', token: headers['x-tan-claim'] });
    assert.equal(again.leaseId, null);
    tan.release(claim.leaseId);
  } finally {
    tan.close();
  }
});

test('gate queues behind a held slot, is granted on release, and claims with a fresh token', { timeout: 10_000 }, async () => {
  const holder = new TanClient({ sock: sockPath, harness: 'dsh', instance: 'web' });
  const tan = pluginClient('oc');
  try {
    await holder.connect();
    await tan.connect();
    const hold = await holder.acquire({ model: 'big-moe' });
    assert.equal(hold.status, 'granted');
    const { gate } = createGate({ tan, instance: 'oc', queues: [{ queue: 'apu', models: ['big-moe'] }] });
    const gatePromise = gate({ model: 'big-moe', sessionID: 'ses_2' });
    // Give the gate a moment to enter the queue, then release the hold.
    await new Promise((r) => setTimeout(r, 150));
    const snap = queues.snapshot();
    const apu = snap.queues.find((q) => q.id === 'apu');
    assert.equal(apu.waiters.length, 1, 'the plugin must be queued behind the hold');
    holder.release(hold.leaseId);
    const headers = await gatePromise;
    assert.ok(headers['x-tan-claim'], 'the promoted grant must carry a claim token');
    const claim = await tan.checkout({ model: 'big-moe', instance: 'oc', token: headers['x-tan-claim'] });
    assert.ok(claim.leaseId);
    tan.release(claim.leaseId);
  } finally {
    holder.close();
    tan.close();
  }
});

test('the gate rides on a grant whose token lapses: sweep frees the unclaimed lease', { timeout: 10_000 }, async () => {
  const tan = pluginClient('oc');
  try {
    await tan.connect();
    const { gate } = createGate({ tan, instance: 'oc', queues: [{ queue: 'apu', models: ['big-moe'] }] });
    const headers = await gate({ model: 'big-moe' });
    assert.ok(headers['x-tan-claim']);
    // Never claim. Force the clock past the grant TTL and sweep.
    const before = queues.snapshot().queues.find((q) => q.id === 'apu').used;
    assert.equal(before, 1);
    // sweepStaleGrants takes an explicit now; push it past the 30 s TTL.
    const swept = queues.sweepStaleGrants(Date.now() + 31_000);
    assert.equal(swept, 1);
    const after = queues.snapshot().queues.find((q) => q.id === 'apu').used;
    assert.equal(after, 0);
  } finally {
    tan.close();
  }
});

// ------------------------------------------------------------------ naming

/** The slice of the opencode SDK client the plugin reads (duck-typed). */
function fakeSdk({ session, messages }) {
  return {
    session: {
      get: async () => ({ data: session }),
      messages: async () => ({ data: messages }),
    },
  };
}

function leaseOf(session) {
  for (const queue of queues.snapshot().queues) {
    const found = queue.active.find((entry) => entry.session === session);
    if (found !== undefined) return found;
  }
  return null;
}

/** release() is fire-and-forget: give the daemon a moment to apply it. */
async function leaseGone(session) {
  for (let i = 0; i < 50; i += 1) {
    if (leaseOf(session) === null) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

const TURN_2 = [
  { info: { role: 'user', id: 'msg_1' } },
  { info: { role: 'assistant', id: 'msg_a' } },
  { info: { role: 'user', id: 'msg_2' } },
];

test('the daemon records dsh-style naming built from opencode session data', { timeout: 10_000 }, async () => {
  const tan = pluginClient('oc');
  try {
    await tan.connect();
    const meta = createSessionMeta({
      client: fakeSdk({ session: { id: 'ses_named', title: 'Fix the deploy script' }, messages: TURN_2 }),
    });
    const { gate } = createGate({
      tan,
      instance: 'oc',
      queues: [{ queue: 'apu', models: ['big-moe'] }],
      describe: (args) => meta.describe(args),
    });
    const headers = await gate({ model: 'big-moe', sessionID: 'ses_named', agent: 'build', messageID: 'msg_2' });
    assert.ok(headers['x-tan-claim'], 'naming must not disturb the claim path');
    const lease = leaseOf('ses_named');
    assert.ok(lease, 'the lease is live in the queue');
    assert.equal(lease.kind, 'interactive-chat');
    assert.equal(lease.sessionTitle, 'Fix the deploy script');
    assert.equal(lease.turn, 2);
    assert.equal(lease.description, 'interactive-chat · turn 2 · “Fix the deploy script”');
    assert.deepEqual(lease.meta, { agent: 'build' });
    // The claim still resolves the very same lease, and release frees the slot.
    const claim = await tan.checkout({ model: 'big-moe', instance: 'oc', token: headers['x-tan-claim'] });
    assert.equal(claim.leaseId, lease.leaseId);
    tan.release(claim.leaseId);
    assert.equal(await leaseGone('ses_named'), true, 'release frees the slot');
  } finally {
    tan.close();
  }
});

test('a child session is recorded as a subagent call', { timeout: 10_000 }, async () => {
  const tan = pluginClient('oc');
  try {
    await tan.connect();
    const meta = createSessionMeta({
      client: fakeSdk({
        session: { id: 'ses_child', title: 'Research the codes (@general subagent)', parentID: 'ses_named' },
        messages: [{ info: { role: 'user', id: 'msg_1' } }],
      }),
    });
    const { gate } = createGate({
      tan,
      instance: 'oc',
      queues: [{ queue: 'apu', models: ['big-moe'] }],
      describe: (args) => meta.describe(args),
    });
    const headers = await gate({ model: 'big-moe', sessionID: 'ses_child', agent: 'general', messageID: 'msg_1' });
    const lease = leaseOf('ses_child');
    assert.equal(lease.kind, 'subagent');
    assert.equal(lease.turn, 1);
    assert.equal(lease.description, 'subagent · turn 1 · “Research the codes (@general subagent)”');
    tan.release((await tan.checkout({ model: 'big-moe', instance: 'oc', token: headers['x-tan-claim'] })).leaseId);
    assert.equal(await leaseGone('ses_child'), true);
  } finally {
    tan.close();
  }
});

test('a broken SDK lookup still gates the call, with the generic description', { timeout: 10_000 }, async () => {
  const tan = pluginClient('oc');
  try {
    await tan.connect();
    const meta = createSessionMeta({
      client: {
        session: {
          get: async () => {
            throw new Error('opencode server went away');
          },
          messages: async () => {
            throw new Error('opencode server went away');
          },
        },
      },
    });
    const { gate } = createGate({
      tan,
      instance: 'oc',
      queues: [{ queue: 'apu', models: ['big-moe'] }],
      describe: (args) => meta.describe(args),
    });
    const headers = await gate({ model: 'big-moe', sessionID: 'ses_broken', agent: 'build', messageID: 'msg_1' });
    const lease = leaseOf('ses_broken');
    assert.ok(lease, 'the call was gated despite the failed lookup');
    assert.equal(lease.kind, 'opencode');
    assert.equal(lease.description, 'opencode · build');
    assert.equal(lease.sessionTitle, null);
    assert.equal(lease.turn, null);
    tan.release((await tan.checkout({ model: 'big-moe', instance: 'oc', token: headers['x-tan-claim'] })).leaseId);
    assert.equal(await leaseGone('ses_broken'), true);
  } finally {
    tan.close();
  }
});

test('a hung SDK lookup is cut off and the call is gated anyway', { timeout: 10_000 }, async () => {
  const tan = pluginClient('oc');
  try {
    await tan.connect();
    const meta = createSessionMeta({
      client: { session: { get: () => new Promise(() => {}), messages: () => new Promise(() => {}) } },
      timeoutMs: 20,
    });
    const { gate } = createGate({
      tan,
      instance: 'oc',
      queues: [{ queue: 'apu', models: ['big-moe'] }],
      describeTimeoutMs: 50,
      describe: (args) => meta.describe(args),
    });
    const started = Date.now();
    const headers = await gate({ model: 'big-moe', sessionID: 'ses_hung', agent: 'build', messageID: 'msg_1' });
    assert.ok(Date.now() - started < 2_000, 'the naming ceiling bounded the call');
    const lease = leaseOf('ses_hung');
    assert.equal(lease.description, 'opencode · build');
    tan.release((await tan.checkout({ model: 'big-moe', instance: 'oc', token: headers['x-tan-claim'] })).leaseId);
    assert.equal(await leaseGone('ses_hung'), true);
  } finally {
    tan.close();
  }
});

test('the plugin entry maps the opencode hook input onto dsh-style fields', { timeout: 10_000 }, async () => {
  const hooks = await server(
    {
      client: fakeSdk({
        session: { id: 'ses_hook', title: 'Wire the hook' },
        messages: [{ info: { role: 'user', id: 'msg_1' } }],
      }),
    },
    { sock: sockPath, tcp: '127.0.0.1:1', instance: 'oc-hook', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const output = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_hook', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } },
      output,
    );
    assert.equal(output.headers['x-tan-client'], 'oc-hook');
    assert.ok(output.headers['x-tan-claim'], 'the hook must carry a claim token');
    const lease = leaseOf('ses_hook');
    assert.equal(lease.kind, 'interactive-chat');
    assert.equal(lease.sessionTitle, 'Wire the hook');
    assert.equal(lease.turn, 1);
    assert.equal(lease.description, 'interactive-chat · turn 1 · “Wire the hook”');
    queues.forceRelease(lease.leaseId);
    assert.equal(await leaseGone('ses_hook'), true);

    // A title pushed on the bus is used without another lookup.
    await hooks.event({ event: { type: 'session.updated', properties: { info: { id: 'ses_hook', title: 'Renamed by the bus' } } } });
    await hooks['chat.headers'](
      { sessionID: 'ses_hook', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } },
      { headers: {} },
    );
    assert.equal(leaseOf('ses_hook').sessionTitle, 'Renamed by the bus');
  } finally {
    queues.snapshot().queues.forEach((q) => q.active.forEach((a) => queues.forceRelease(a.leaseId)));
    hooks.dispose();
  }
});

test('a model whose config key differs from its wire id is gated by the wire id (production: key `default`, id `mana-vault/default`)', { timeout: 10_000 }, async () => {
  const hooks = await server(
    { client: fakeSdk({ session: { id: 'ses_wire', title: 'Wire id' }, messages: [{ info: { role: 'user', id: 'msg_1' } }] }) },
    { sock: sockPath, tcp: '127.0.0.1:1', instance: 'oc-wire', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const keyed = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_wire', agent: 'build', model: { id: 'default', providerID: 'apu', api: { id: 'big-moe' } }, message: { id: 'msg_1' } },
      keyed,
    );
    assert.equal(keyed.headers['x-tan-client'], 'oc-wire', 'gated by api.id, not by the config key');
    assert.equal(leaseOf('ses_wire').model, 'big-moe');
    queues.snapshot().queues.forEach((q) => q.active.forEach((a) => queues.forceRelease(a.leaseId)));

    const plain = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_wire', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } },
      plain,
    );
    assert.equal(plain.headers['x-tan-client'], 'oc-wire', 'no api block: the id is the wire id');
  } finally {
    queues.snapshot().queues.forEach((q) => q.active.forEach((a) => queues.forceRelease(a.leaseId)));
    hooks.dispose();
  }
});

test('with no queues option the plugin asks the daemon: a mapped model is gated and named, an unmapped one is not', { timeout: 10_000 }, async () => {
  const hooks = await server(
    {
      client: fakeSdk({
        session: { id: 'ses_disc', title: 'New session - 2026-12-18T01:02:03.004Z' },
        messages: [{ info: { role: 'user', id: 'msg_1' }, parts: [{ type: 'text', text: 'Fix the   deploy script\nplease' }] }],
      }),
    },
    { sock: sockPath, tcp: '127.0.0.1:1', instance: 'oc-disc' },
  );
  try {
    const mapped = { headers: {} };
    await hooks['chat.headers']({ sessionID: 'ses_disc', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } }, mapped);
    assert.equal(mapped.headers['x-tan-client'], 'oc-disc', 'no queues option, and the daemon still queued it');
    assert.ok(mapped.headers['x-tan-claim']);
    const lease = leaseOf('ses_disc');
    assert.equal(lease.sessionTitle, 'Fix the deploy script please', 'no real title yet: the instruction heads the card');
    assert.equal(lease.description, 'interactive-chat · turn 1 · “Fix the deploy script please”');
    assert.deepEqual(lease.meta, { agent: 'build', titleFrom: 'prompt' });

    const before = queues.snapshot().totals.active;
    const unmapped = { headers: {} };
    await hooks['chat.headers']({ sessionID: 'ses_disc', agent: 'build', model: { id: 'some-cloud-model', providerID: 'cloud' }, message: { id: 'msg_1' } }, unmapped);
    assert.deepEqual(unmapped.headers, {}, 'the daemon calls it unmapped: no claim headers');
    assert.equal(queues.snapshot().totals.active, before, 'and the synthetic lease it handed out was released');
  } finally {
    queues.snapshot().queues.forEach((q) => q.active.forEach((a) => queues.forceRelease(a.leaseId)));
    hooks.dispose();
  }
});

test('metaTimeoutMs raises the naming ceiling above the 250 ms default', { timeout: 10_000 }, async () => {
  const slowSdk = () => ({
    session: {
      get: async () => {
        await sleep(350);
        return { data: { id: 'ses_slow', title: 'Slow but certain' } };
      },
      messages: async () => {
        await sleep(350);
        return { data: [{ info: { role: 'user', id: 'msg_1' } }] };
      },
    },
  });
  const hooks = await server(
    { client: slowSdk() },
    {
      sock: sockPath,
      tcp: '127.0.0.1:1',
      instance: 'oc-slow',
      metaTimeoutMs: 900,
      queues: [{ queue: 'apu', models: ['big-moe'] }],
    },
  );
  try {
    const output = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_slow', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } },
      output,
    );
    const lease = leaseOf('ses_slow');
    assert.ok(lease, 'the call was gated');
    assert.equal(lease.sessionTitle, 'Slow but certain', 'the configured ceiling was honoured, not capped at 250 ms');
    assert.equal(lease.turn, 1);
  } finally {
    for (const q of queues.snapshot().queues) for (const a of q.active) queues.forceRelease(a.leaseId);
    hooks.dispose();
  }
});

test('the default ceiling abandons a lookup slower than 250 ms and still gates', { timeout: 10_000 }, async () => {
  const hooks = await server(
    {
      client: {
        session: {
          get: async () => {
            await sleep(400);
            return { data: { id: 'ses_late', title: 'Too slow' } };
          },
          messages: async () => {
            await sleep(400);
            return { data: [{ info: { role: 'user', id: 'msg_1' } }] };
          },
        },
      },
    },
    { sock: sockPath, tcp: '127.0.0.1:1', instance: 'oc-late', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const started = Date.now();
    const output = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_late', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } },
      output,
    );
    assert.ok(Date.now() - started < 350, 'the call did not wait for the slow lookup');
    const lease = leaseOf('ses_late');
    assert.equal(lease.description, 'opencode · build', 'fail-open to the generic label');
    assert.ok(output.headers['x-tan-claim'], 'the call was gated regardless');
  } finally {
    for (const q of queues.snapshot().queues) for (const a of q.active) queues.forceRelease(a.leaseId);
    hooks.dispose();
  }
});

test('the plugin entry is inert when disabled', async () => {
  assert.deepEqual(await server({}, { enabled: false }), {});
});

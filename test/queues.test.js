import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Queues, TanError } from '../daemon/lib/queues.js';

function make(overrides = {}) {
  const events = [];
  const queues = new Queues({
    queues: [
      { id: 'gpu-a', limit: 1, models: ['small-dense'] },
      { id: 'gpu-b', limit: 2, models: ['medium-dense', 'big-moe'] },
    ],
    unmapped: 'unlimited',
    queueLimit: 5,
    onEvent: (type, payload) => events.push({ type, ...payload }),
    ...overrides,
  });
  return { queues, events };
}

test('admits up to the limit, then queues in FIFO order', () => {
  const { queues } = make();
  const a = queues.acquire({ identityId: 'i1', model: 'small-dense', kind: 'interactive-chat', description: 'turn 1' });
  assert.equal(a.status, 'granted');
  const b = queues.acquire({ identityId: 'i2', model: 'small-dense' });
  assert.equal(b.status, 'queued');
  assert.equal(b.position, 1);
  const c = queues.acquire({ identityId: 'i3', model: 'small-dense' });
  assert.equal(c.position, 2);

  queues.release(a.lease.id);
  const granted = queues.waitersFor('i2').length + queues.waitersFor('i3').length;
  assert.equal(granted, 1); // i2 promoted, i3 still waiting
  assert.equal(queues.used('gpu-a'), 1);

  const snapshot = queues.snapshot();
  const gpuA = snapshot.queues.find((q) => q.id === 'gpu-a');
  assert.equal(gpuA.active.length, 1);
  assert.equal(gpuA.active[0].identityId, 'i2');
  assert.equal(gpuA.waiters[0].identityId, 'i3');
  assert.equal(gpuA.waiters[0].position, 1);
});

test('limit > 1 admits multiple concurrent leases', () => {
  const { queues } = make();
  const a = queues.acquire({ identityId: 'i1', model: 'medium-dense' });
  const b = queues.acquire({ identityId: 'i2', model: 'big-moe' });
  assert.equal(a.status, 'granted');
  assert.equal(b.status, 'granted');
  const c = queues.acquire({ identityId: 'i3', model: 'medium-dense' });
  assert.equal(c.status, 'queued');
});

test('unmapped models get a synthetic unlimited lease and release cleanly', () => {
  const { queues, events } = make();
  const result = queues.acquire({ identityId: 'i1', model: 'deepseek-flash' });
  assert.equal(result.status, 'unlimited');
  assert.equal(result.queue, null);
  assert.equal(queues.release(result.lease.id), true);
  assert.ok(events.some((e) => e.type === 'granted' && e.unlimited === true));
});

test('unmapped reject mode throws', () => {
  const { queues } = make({ unmapped: 'reject' });
  assert.throws(() => queues.acquire({ identityId: 'i1', model: 'deepseek-flash' }), TanError);
});

test('queueLimit bounds the waiters and rejects with QUEUE_FULL', () => {
  const { queues } = make();
  queues.acquire({ identityId: 'i0', model: 'small-dense' });
  for (let i = 1; i <= 5; i += 1) {
    queues.acquire({ identityId: `i${i}`, model: 'small-dense' });
  }
  assert.throws(() => queues.acquire({ identityId: 'i99', model: 'small-dense' }), (error) => error.code === 'QUEUE_FULL');
});

test('cancel frees the slot for the next waiter', () => {
  const { queues } = make();
  const holder = queues.acquire({ identityId: 'i0', model: 'small-dense' });
  const w1 = queues.acquire({ identityId: 'i1', model: 'small-dense' });
  const w2 = queues.acquire({ identityId: 'i2', model: 'small-dense' });
  assert.equal(queues.cancel(w1.waiter.id), true);
  queues.release(holder.lease.id);
  const snapshot = queues.snapshot();
  const gpuA = snapshot.queues.find((q) => q.id === 'gpu-a');
  assert.equal(gpuA.active[0].identityId, 'i2');
  assert.equal(gpuA.waiters.length, 0);
  void w2;
});

test('identityDown releases that identity\'s leases and cancels its waiters', () => {
  const { queues } = make();
  queues.acquire({ identityId: 'gone', model: 'medium-dense' });
  queues.acquire({ identityId: 'gone', model: 'big-moe' });
  queues.acquire({ identityId: 'gone', model: 'medium-dense' }); // 3rd queues
  const other = queues.acquire({ identityId: 'stay', model: 'small-dense' });
  const result = queues.identityDown('gone');
  assert.equal(result.released, 2);
  assert.equal(result.cancelled, 1);
  assert.equal(queues.used('gpu-b'), 0);
  assert.equal(queues.used('gpu-a'), 1);
  assert.equal(queues.release(other.lease.id), true);
  assert.deepEqual(queues.identityDown('nobody'), { released: 0, cancelled: 0 });
});

test('metadata is stored, clamped, and echoed in the snapshot', () => {
  const { queues } = make();
  const long = 'x'.repeat(300);
  const result = queues.acquire({
    identityId: 'i1',
    model: 'small-dense',
    kind: 'set-title',
    description: long,
    session: 'sess-1',
    sessionTitle: 'Fix the deploy script',
    turn: 7,
    modality: 'text',
    meta: { providerId: 'litellm' },
  });
  const lease = result.lease;
  assert.equal(lease.kind, 'set-title');
  assert.equal(lease.description.length, 160);
  assert.ok(lease.description.endsWith('…'));
  assert.equal(lease.sessionTitle, 'Fix the deploy script');
  assert.equal(lease.turn, 7);
  assert.deepEqual(lease.meta, { providerId: 'litellm' });
  const snapshot = queues.snapshot();
  const entry = snapshot.queues.find((q) => q.id === 'gpu-a').active[0];
  assert.equal(entry.sessionTitle, 'Fix the deploy script');
  assert.equal(entry.turn, 7);
});

test('a drain-promoted lease can be released by its own id (regression: waiter id clobber)', () => {
  const { queues } = make();
  const holder = queues.acquire({ identityId: 'i0', model: 'small-dense' });
  const queued = queues.acquire({ identityId: 'i1', model: 'small-dense' });
  let granted = null;
  queues.attachWaiter(queued.waiter.id, { onGranted: (r) => { granted = r; }, onRejected: () => {} });
  queues.release(holder.lease.id);
  assert.ok(granted, 'waiter should be promoted');
  assert.notEqual(granted.lease.id, queued.waiter.id, 'lease id must not be the waiter id');
  assert.equal(queues.leases.has(granted.lease.id), true, 'lease must be findable by its id');
  assert.equal(queues.release(granted.lease.id), true, 'release by lease.id must work');
  assert.equal(queues.used('gpu-a'), 0);
});

test('waiter attach resolves when the slot frees', async () => {
  const { queues } = make();
  const holder = queues.acquire({ identityId: 'i0', model: 'small-dense' });
  const waiter = queues.acquire({ identityId: 'i1', model: 'small-dense' });
  const granted = new Promise((resolve, reject) => {
    queues.attachWaiter(waiter.waiter.id, { onGranted: resolve, onRejected: reject });
  });
  queues.release(holder.lease.id);
  const result = await granted;
  assert.equal(result.granted, true);
  assert.equal(result.queue, 'gpu-a');
  assert.equal(queues.used('gpu-a'), 1);
});

test('configure shrinks a limit without dropping active leases and cancels waiters of removed queues', () => {
  const { queues } = make();
  queues.acquire({ identityId: 'i0', model: 'small-dense' });
  queues.configure([
    { id: 'gpu-a', limit: 1, models: ['small-dense'] },
    { id: 'gpu-b', limit: 1, models: ['medium-dense'] },
  ]);
  // gpu-b lost big-moe; its queue still exists with limit 1.
  assert.equal(queues.limit('gpu-b'), 1);
  // Remove gpu-b entirely:
  queues.configure([{ id: 'gpu-a', limit: 1, models: ['small-dense'] }]);
  assert.equal(queues.buckets.size, 1);
  // medium-dense is now unmapped → unlimited pass-through.
  const r = queues.acquire({ identityId: 'x', model: 'medium-dense' });
  assert.equal(r.status, 'unlimited');
  assert.equal(queues.release(r.lease.id), true);
});

test('history tracks busy seconds oldest-first', () => {
  let now = 1_000_000_000_000;
  const { queues } = make({ now: () => now });
  queues.acquire({ identityId: 'i0', model: 'small-dense' });
  now += 5000; // 5 s busy
  queues.release(queues.snapshot().queues.find((q) => q.id === 'gpu-a').active[0].leaseId);
  now += 5000; // 5 s idle
  const history = queues.history('gpu-a');
  assert.equal(history.length, 60);
  const busy = history.filter((v) => v === 1).length;
  assert.ok(busy >= 4 && busy <= 6, `expected ~5 busy seconds, got ${busy}`);
});

test('rejected acquire is audited', () => {
  const { queues, events } = make();
  queues.acquire({ identityId: 'i0', model: 'small-dense' });
  for (let i = 1; i <= 5; i += 1) queues.acquire({ identityId: `i${i}`, model: 'small-dense' });
  assert.throws(() => queues.acquire({ identityId: 'full', model: 'small-dense' }));
  assert.ok(events.some((e) => e.type === 'rejected' && e.reason === 'queue_full'));
});

test('checkout claims the matching held lease by (model, instance), once', () => {
  const { queues } = make();
  queues.registerIdentity('dsh-1', { harness: 'dsh', instance: 'web' });
  const held = queues.acquire({ identityId: 'dsh-1', model: 'small-dense' });
  assert.equal(held.status, 'granted');

  const claim = queues.checkout({ model: 'small-dense', instance: 'web' });
  assert.equal(claim.leaseId, held.lease.id);
  assert.equal(claim.queue, 'gpu-a');

  // A second claim for the same lease misses (one checkout per lease).
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'web' }), null);
});

test('checkout does not cross models, instances, or unlimited leases', () => {
  const { queues } = make();
  queues.registerIdentity('dsh-1', { harness: 'dsh', instance: 'web' });
  queues.registerIdentity('dsh-2', { harness: 'dsh', instance: 'web' });
  queues.registerIdentity('dsh-3', { harness: 'dsh', instance: 'lab-foo' });
  queues.registerIdentity('dsh-4', { harness: 'dsh', instance: 'web' });
  const held = queues.acquire({ identityId: 'dsh-1', model: 'small-dense' });
  const otherModel = queues.acquire({ identityId: 'dsh-2', model: 'medium-dense' });
  const otherInstance = queues.acquire({ identityId: 'dsh-3', model: 'medium-dense' });
  const unlimited = queues.acquire({ identityId: 'dsh-4', model: 'deepseek-flash' });

  // Wrong model for the instance.
  assert.equal(queues.checkout({ model: 'medium-dense', instance: 'web' })?.leaseId, otherModel.lease.id);
  // Right model, wrong instance.
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-foo' }), null);
  // The lab-foo lease is claimed by its own instance, not web's.
  assert.equal(queues.checkout({ model: 'medium-dense', instance: 'lab-foo' })?.leaseId, otherInstance.lease.id);
  // Unlimited (unmapped) leases are never proxy-claimed.
  assert.equal(unlimited.status, 'unlimited');
  assert.equal(queues.checkout({ model: 'deepseek-flash', instance: 'web' }), null);
  void held;
});

test('checkout is oldest-first among an instance\'s concurrent leases for one model', () => {
  const { queues } = make({ queues: [{ id: 'gpu-a', limit: 2, models: ['small-dense'] }] });
  queues.registerIdentity('dsh-1', { harness: 'dsh', instance: 'web' });
  const first = queues.acquire({ identityId: 'dsh-1', model: 'small-dense' });
  const second = queues.acquire({ identityId: 'dsh-1', model: 'small-dense' });
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'web' }).leaseId, first.lease.id);
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'web' }).leaseId, second.lease.id);
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'web' }), null);
});

test('checkout misses once the lease is released; release stays idempotent', () => {
  const { queues } = make();
  queues.registerIdentity('dsh-1', { harness: 'dsh', instance: 'web' });
  const held = queues.acquire({ identityId: 'dsh-1', model: 'small-dense' });
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'web' }).leaseId, held.lease.id);
  // The proxy releases after forwarding; the client's own release is a no-op.
  assert.equal(queues.release(held.lease.id, 'proxy_forwarded'), true);
  assert.equal(queues.release(held.lease.id, 'released'), false);
});

test('checkout with missing/blank args, or an unregistered instance, is a safe no-op', () => {
  const { queues } = make();
  queues.registerIdentity('dsh-1', { harness: 'dsh', instance: 'web' });
  queues.acquire({ identityId: 'dsh-1', model: 'small-dense' });
  assert.equal(queues.checkout({ model: '', instance: 'web' }), null);
  assert.equal(queues.checkout({ model: 'small-dense', instance: '' }), null);
  assert.equal(queues.checkout({}), null);
  // An instance that holds no lease (or is unknown) misses.
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'nobody' }), null);
});

test('dynamic grant mints a claim token; static grant does not', () => {
  const { queues } = make();
  queues.registerIdentity('dyn-1', { harness: 'opencode', instance: 'lab-a', capability: 'dynamic' });
  queues.registerIdentity('sta-1', { harness: 'dsh', instance: 'web' }); // static (default)
  const dyn = queues.acquire({ identityId: 'dyn-1', model: 'small-dense' });
  const sta = queues.acquire({ identityId: 'sta-1', model: 'medium-dense' });
  assert.ok(typeof dyn.lease.claimToken === 'string' && dyn.lease.claimToken !== '');
  assert.equal(sta.lease.claimToken, undefined);
});

test('checkout dynamic: a valid token claims and consumes (one-time)', () => {
  const { queues } = make();
  queues.registerIdentity('dyn-1', { harness: 'opencode', instance: 'lab-a', capability: 'dynamic' });
  const grant = queues.acquire({ identityId: 'dyn-1', model: 'small-dense' });
  const token = grant.lease.claimToken;
  const claim = queues.checkout({ model: 'small-dense', instance: 'lab-a', token });
  assert.equal(claim.leaseId, grant.lease.id);
  // Consumed: a second presentation of the same token misses.
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-a', token }), null);
});

test('checkout dynamic: a missing token is a miss (falls to hard queue)', () => {
  const { queues } = make();
  queues.registerIdentity('dyn-1', { harness: 'opencode', instance: 'lab-a', capability: 'dynamic' });
  const grant = queues.acquire({ identityId: 'dyn-1', model: 'small-dense' });
  void grant;
  // A dynamic identity with no token cannot be admitted by identity alone.
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-a' }), null);
});

test('checkout dynamic: a lapsed token is a miss and is dropped', () => {
  let t = 0;
  const { queues } = make({ now: () => t });
  queues.registerIdentity('dyn-1', { harness: 'opencode', instance: 'lab-a', capability: 'dynamic' });
  const grant = queues.acquire({ identityId: 'dyn-1', model: 'small-dense' });
  const token = grant.lease.claimToken;
  t += 31_000; // past the 30 s grant TTL
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-a', token }), null);
  // The lapsed token is gone from the store (not just unusable this once).
  assert.equal([...queues.claims.keys()].includes(token), false);
});

test('checkout dynamic: a wrong token, model, or instance is a miss', () => {
  const { queues } = make();
  queues.registerIdentity('dyn-1', { harness: 'opencode', instance: 'lab-a', capability: 'dynamic' });
  queues.registerIdentity('dyn-2', { harness: 'opencode', instance: 'lab-b', capability: 'dynamic' });
  const grant = queues.acquire({ identityId: 'dyn-1', model: 'small-dense' });
  const token = grant.lease.claimToken;
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-a', token: 'not-a-real-token' }), null);
  assert.equal(queues.checkout({ model: 'medium-dense', instance: 'lab-a', token }), null);
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-b', token }), null);
  // The real presentation still works (the earlier misses consumed nothing).
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-a', token })?.leaseId, grant.lease.id);
});

test('sweepStaleGrants frees an unclaimed static grant after the TTL', () => {
  let t = 0;
  const { queues } = make({ now: () => t });
  queues.registerIdentity('sta-1', { harness: 'dsh', instance: 'web' });
  const held = queues.acquire({ identityId: 'sta-1', model: 'small-dense' });
  assert.equal(queues.used('gpu-a'), 1);
  t += 31_000;
  const swept = queues.sweepStaleGrants();
  assert.equal(swept, 1);
  assert.equal(queues.used('gpu-a'), 0);
  assert.equal(queues.leases.has(held.lease.id), false);
});

test('sweepStaleGrants frees an unconsumed dynamic grant and drops its token', () => {
  let t = 0;
  const { queues } = make({ now: () => t });
  queues.registerIdentity('dyn-1', { harness: 'opencode', instance: 'lab-a', capability: 'dynamic' });
  const grant = queues.acquire({ identityId: 'dyn-1', model: 'small-dense' });
  const token = grant.lease.claimToken;
  t += 31_000;
  queues.sweepStaleGrants();
  assert.equal(queues.used('gpu-a'), 0);
  assert.equal([...queues.claims.keys()].includes(token), false);
});

test('sweepStaleGrants leaves checked-out (in-flight) and unlimited leases alone', () => {
  let t = 0;
  const { queues } = make({ now: () => t });
  queues.registerIdentity('sta-1', { harness: 'dsh', instance: 'web' });
  const inFlight = queues.acquire({ identityId: 'sta-1', model: 'small-dense' });
  queues.checkout({ model: 'small-dense', instance: 'web' }); // checked out: in flight
  const unlimited = queues.acquire({ identityId: 'sta-1', model: 'deepseek-flash' });
  t += 60_000;
  assert.equal(queues.sweepStaleGrants(), 0);
  assert.equal(queues.leases.has(inFlight.lease.id), true);
  assert.equal(queues.leases.has(unlimited.lease.id), true);
});

test('release invalidates the outstanding claim token for that lease', () => {
  const { queues } = make();
  queues.registerIdentity('dyn-1', { harness: 'opencode', instance: 'lab-a', capability: 'dynamic' });
  const grant = queues.acquire({ identityId: 'dyn-1', model: 'small-dense' });
  const token = grant.lease.claimToken;
  queues.release(grant.lease.id, 'identity_down');
  assert.equal(queues.checkout({ model: 'small-dense', instance: 'lab-a', token }), null);
});

test('configure accepts an unlimited queue (limit: Infinity) and still rejects bad limits', () => {
  const { queues } = make();
  queues.configure([
    { id: 'gpu-a', limit: Infinity, models: ['small-dense'] },
    { id: 'gpu-b', limit: 2, models: ['medium-dense'] },
  ]);
  const grants = [];
  for (let i = 0; i < 5; i += 1) grants.push(queues.acquire({ identityId: `i${i}`, model: 'small-dense' }));
  assert.ok(grants.every((g) => g.status === 'granted'), 'an unlimited queue never queues');
  const snap = queues.snapshot().queues.find((q) => q.id === 'gpu-a');
  assert.equal(snap.limit, null);
  assert.equal(snap.unlimited, true);
  assert.equal(snap.active.length, 5);
  // the unlimited flag survives through a reconfigure back to a finite limit
  queues.configure([{ id: 'gpu-a', limit: 1, models: ['small-dense'] }]);
  for (const bad of [0, -1, NaN, 'x', undefined, null, -Infinity]) {
    assert.throws(() => queues.configure([{ id: 'gpu-a', limit: bad }]), (error) => error.code === 'BAD_CONFIG', `limit ${String(bad)}`);
  }
});

test('progress reports applied only when something changed', () => {
  const { queues } = make();
  const { lease } = queues.acquire({ identityId: 'i1', model: 'small-dense' });
  assert.equal(queues.progress(lease.id, { phase: 'prefill' }), true);
  assert.equal(queues.progress(lease.id, { phase: 'prefill' }), false, 'already prefilling');
  assert.equal(queues.progress(lease.id, { phase: 'decode' }), false, 'a decode phase without tokens changes nothing');
  assert.equal(queues.progress(lease.id, {}), false);
  assert.equal(queues.progress(lease.id, { tokens: 3 }), true);
});

// ------------------------------------------------- HTTP lease session lifetime
//
// An HTTP caller has no connection to close, so its session carries an idle bound
// the daemon sweeps on (docs/network.md). These pin the two things that make that
// safe: only http sessions are eligible, and a session that still owns a lease
// never is.

function http(queues, identityId, info = {}) {
  queues.registerIdentity(identityId, { harness: 'test', instance: 'http', capability: 'dynamic', transport: 'http', ...info });
  return identityId;
}

test('touchHttpIdentity refreshes an http session and refuses a socket one', () => {
  const { queues } = make();
  queues.registerIdentity('sock', { harness: 'test', instance: 'web' });
  http(queues, 'h1');
  assert.equal(queues.touchHttpIdentity('sock'), false, 'a socket identity has no idle clock');
  assert.equal(queues.touchHttpIdentity('missing'), false);
  assert.equal(queues.touchHttpIdentity('h1'), true);
  assert.equal(queues.identities.get('h1').lastSeenAt, queues.now());
});

test('a quiet http session is retired and its waiter leaves the line', () => {
  const { queues } = make();
  const holder = http(queues, 'holder');
  const gone = http(queues, 'gone');
  queues.acquire({ identityId: holder, model: 'small-dense' });
  const queued = queues.acquire({ identityId: gone, model: 'small-dense' });
  assert.equal(queued.status, 'queued');
  assert.equal(queues.reapIdleHttpSessions(120_000, queues.now() + 121_000), 1);
  assert.equal(queues.identities.get('gone'), undefined);
  assert.equal(queues.waiters.get(queued.waiter.id), undefined, 'a dead caller cannot hold a place in the FIFO');
  assert.equal(queues.snapshot().queues.find((q) => q.id === 'gpu-a').waiters.length, 0);
  // The live session is untouched.
  assert.ok(queues.identities.get('holder'));
});

test('a session that still holds a lease is never reaped', () => {
  const { queues } = make();
  http(queues, 'busy');
  const grant = queues.acquire({ identityId: 'busy', model: 'small-dense' });
  assert.equal(grant.status, 'granted');
  assert.equal(queues.reapIdleHttpSessions(1000, queues.now() + 60_000), 0, 'the grant TTL sweep owns an unclaimed lease, not this one');
  assert.equal(queues.used('gpu-a'), 1);
  // Once the lease is gone (claimed and released, or expired), the session goes too.
  queues.release(grant.lease.id);
  assert.equal(queues.reapIdleHttpSessions(1000, queues.now() + 60_000), 1);
  assert.equal(queues.identities.get('busy'), undefined);
});

test('reaping never touches a socket identity, however old it looks', () => {
  const { queues, events } = make();
  queues.registerIdentity('sock', { harness: 'dsh', instance: 'web', connectedAt: 0 });
  const grant = queues.acquire({ identityId: 'sock', model: 'small-dense' });
  assert.equal(queues.reapIdleHttpSessions(1, queues.now() + 10_000_000), 0);
  assert.ok(queues.identities.get('sock'), 'its lifetime is still its connection');
  assert.equal(queues.used('gpu-a'), 1);
  assert.equal(events.some((e) => e.type === 'identity_down'), false);
  void grant;
});

test('a reaped session frees the queue for the next caller', () => {
  const { queues } = make();
  http(queues, 'dead');
  const grant = queues.acquire({ identityId: 'dead', model: 'small-dense' });
  queues.release(grant.lease.id);
  queues.identityDown('dead');
  const next = queues.acquire({ identityId: 'fresh', model: 'small-dense' });
  assert.equal(next.status, 'granted');
});

test('httpSessionCount counts only the sessions opened over HTTP', () => {
  const { queues } = make();
  assert.equal(queues.httpSessionCount(), 0);
  queues.registerIdentity('sock', { harness: 'dsh', instance: 'web' });
  http(queues, 'h1');
  http(queues, 'h2');
  assert.equal(queues.httpSessionCount(), 2);
  queues.identityDown('h1');
  assert.equal(queues.httpSessionCount(), 1);
});

// --- release outcome (tokensOut / finishReason) -------------------------------
// The proxy reads the completed response's outcome and rides it to the daemon on
// the release. Optional and additive: a release without it produces exactly the
// event it always did, and the fields are never read by any routing decision.

test('a release with an outcome audits tokensOut and finishReason verbatim', () => {
  const { queues, events } = make();
  const a = queues.acquire({ identityId: 'i1', model: 'small-dense' });
  assert.equal(queues.release(a.lease.id, 'released', { tokensOut: 123, finishReason: 'stop' }), true);
  const released = events.find((e) => e.type === 'released');
  assert.equal(released.tokensOut, 123);
  assert.equal(released.finishReason, 'stop');
  assert.ok(released.runMs >= 0, 'the duration is still there — tokens/sec is the pair');
});

test('a release without an outcome is byte-identical to before (backward compat)', () => {
  const { queues, events } = make();
  const a = queues.acquire({ identityId: 'i1', model: 'small-dense' });
  assert.equal(queues.release(a.lease.id), true);
  const released = events.find((e) => e.type === 'released');
  assert.equal('tokensOut' in released, false, 'the key is absent, not null');
  assert.equal('finishReason' in released, false);
});

test('an invalid outcome is dropped, never invented', () => {
  const { queues, events } = make();
  const a = queues.acquire({ identityId: 'i1', model: 'small-dense' });
  queues.release(a.lease.id, 'released', { tokensOut: -5, finishReason: 42 });
  const released = events.find((e) => e.type === 'released');
  assert.equal('tokensOut' in released, false, 'a negative count is not audited');
  assert.equal('finishReason' in released, false, 'a non-string reason is not audited');
  const b = queues.acquire({ identityId: 'i2', model: 'small-dense' });
  queues.release(b.lease.id, 'released', { tokensOut: 0, finishReason: 'x'.repeat(200) });
  const second = events.filter((e) => e.type === 'released')[1];
  assert.equal(second.tokensOut, 0, 'zero is a valid count');
  assert.equal(second.finishReason.length, 64, 'the enum is clamped');
});

test('an unlimited (unmapped) lease carries the outcome too', () => {
  const { queues, events } = make();
  const result = queues.acquire({ identityId: 'i1', model: 'deepseek-flash' });
  queues.release(result.lease.id, 'released', { tokensOut: 7, finishReason: 'length' });
  const released = events.find((e) => e.type === 'released');
  assert.equal(released.unlimited, true);
  assert.equal(released.tokensOut, 7);
  assert.equal(released.finishReason, 'length');
});

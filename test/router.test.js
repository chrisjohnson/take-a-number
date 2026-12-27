import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Queues } from '../daemon/lib/queues.js';
import { createRouter, createRouterState } from '../daemon/lib/router.js';

// Unit tests for the routing decision: a real (pure) Queues state machine, an
// in-memory router state and an injected clock where time matters.

const ROUTER = (overrides = {}) => ({
  id: 'smart',
  models: ['one', 'two'],
  policy: { type: 'alternate', ttlMinutes: 30 },
  ...overrides,
});

function world({ routers, now = () => 1_000_000 } = {}) {
  const events = [];
  const q = new Queues({
    queues: [
      { id: 'qa', limit: 1, models: ['one'] },
      { id: 'qb', limit: 2, models: ['two'] },
    ],
    unmapped: 'unlimited',
    queueLimit: 10,
    routers,
    onEvent: (type, payload) => events.push({ type, ...payload }),
    now,
  });
  const state = createRouterState({}); // no path: memory only
  q.router = createRouter({ queues: q, state, now });
  return { q, state, router: q.router, events };
}

test('a model that is not a router id is not routed', () => {
  const { router } = world({ routers: [ROUTER()] });
  assert.equal(router.decide({ model: 'one' }), null);
  assert.equal(router.decide({ model: undefined }), null);
});

test('fixed policy always picks the first candidate', () => {
  const { router } = world({ routers: [ROUTER({ policy: { type: 'fixed', ttlMinutes: 30 } })] });
  for (let i = 0; i < 3; i += 1) {
    const d = router.decide({ model: 'smart' });
    assert.equal(d.chosen, 'one');
    assert.equal(d.reason, 'fixed');
  }
});

test('the decision snapshots the free slots of the candidate queues', () => {
  const { q, router } = world({ routers: [ROUTER()] });
  q.acquire({ identityId: 'i1', model: 'one' }); // qa: 1/1 busy
  const d = router.decide({ model: 'smart' });
  assert.deepEqual(d.slotsFree, { qa: 0, qb: 2 });
});

test('alternate walks the candidates with a persisted parity counter', () => {
  const { router } = world({ routers: [ROUTER()] });
  const first = router.decide({ model: 'smart' });
  const second = router.decide({ model: 'smart' });
  const third = router.decide({ model: 'smart' });
  assert.equal(first.reason, 'alternate');
  assert.notEqual(first.chosen, second.chosen, 'the parity flips per decision');
  assert.equal(first.chosen, third.chosen, '...and back again on the next one');
  assert.ok(['one', 'two'].includes(first.chosen) && ['one', 'two'].includes(second.chosen));
});

test('alternate prefers candidates whose queue has a free slot', () => {
  const { q, router } = world({ routers: [ROUTER()] });
  q.acquire({ identityId: 'i1', model: 'one' }); // saturate qa
  const d = router.decide({ model: 'smart' });
  assert.equal(d.chosen, 'two', 'the saturated candidate loses even at its parity position');
  assert.equal(d.reason, 'alternate');
});

test('when no candidate has a free slot, the fewest-waiters queue wins', () => {
  const { q, router } = world({ routers: [ROUTER()] });
  q.acquire({ identityId: 'i1', model: 'one' }); // qa 1/1
  q.acquire({ identityId: 'i2', model: 'two' }); // qb 1/2
  q.acquire({ identityId: 'i3', model: 'two' }); // qb 2/2
  q.acquire({ identityId: 'i4', model: 'one' }); // qa waiter 1
  q.acquire({ identityId: 'i5', model: 'one' }); // qa waiter 2
  q.acquire({ identityId: 'i6', model: 'two' }); // qb waiter 1
  const d = router.decide({ model: 'smart' });
  assert.equal(d.chosen, 'two', 'qb has fewer waiters (1 vs 2)');
  assert.equal(d.reason, 'queue');
});

test('a session keeps its candidate within the TTL, then decides fresh', () => {
  let clock = 1_000_000;
  const { router } = world({ routers: [ROUTER()], now: () => clock });
  const first = router.decide({ model: 'smart', session: 's1' });
  clock += 30_000; // 30 s later: inside the 1-minute… (ttl is 30 min here) TTL
  const second = router.decide({ model: 'smart', session: 's1' });
  assert.equal(second.reason, 'affinity');
  assert.equal(second.chosen, first.chosen);
  clock += 31 * 60_000; // well past the TTL
  const third = router.decide({ model: 'smart', session: 's1' });
  assert.equal(third.reason, 'alternate', 'an expired affinity decides fresh');
});

test('without a session there is no affinity to hit', () => {
  const { router } = world({ routers: [ROUTER()] });
  router.decide({ model: 'smart', session: 's1' });
  const fresh = router.decide({ model: 'smart' });
  assert.equal(fresh.reason, 'alternate');
});

test('ttlPerModel overrides the router TTL for its candidate', () => {
  let clock = 0;
  const { router } = world({
    routers: [ROUTER({ policy: { type: 'fixed', ttlMinutes: 1, ttlPerModel: { one: 10 } } })],
    now: () => clock,
  });
  router.decide({ model: 'smart', session: 's1' }); // fixed -> 'one', affinity at t=0
  clock = 5 * 60_000; // past ttlMinutes (1) but inside ttlPerModel.one (10)
  assert.equal(router.decide({ model: 'smart', session: 's1' }).reason, 'affinity');
  // lastSeen rides each hit (a sliding window), so expiry is measured from
  // t=5min: 16min is 11min later — past the 10-minute override.
  clock = 16 * 60_000;
  assert.equal(router.decide({ model: 'smart', session: 's1' }).reason, 'fixed');
});

test('an affinity for a model the router no longer serves is ignored', () => {
  let clock = 0;
  const { state, router } = world({ routers: [ROUTER()], now: () => clock });
  state.state.affinity.set('s1', { model: 'gone', lastSeen: clock });
  const d = router.decide({ model: 'smart', session: 's1' });
  assert.notEqual(d.reason, 'affinity');
});

test('acquire lands the lease on the chosen candidate and echoes chosenModel', () => {
  const { q, events } = world({ routers: [ROUTER({ policy: { type: 'fixed', ttlMinutes: 5 } })] });
  const res = q.acquire({ identityId: 'i1', model: 'smart', session: 's1', kind: 'proxy' });
  assert.equal(res.status, 'granted');
  assert.equal(res.chosenModel, 'one');
  assert.equal(res.lease.model, 'smart', 'the requested model stays verbatim on the lease');
  assert.equal(res.lease.chosenModel, 'one');
  assert.equal(res.lease.queue, 'qa', 'the lease landed on the chosen candidate\'s queue');
  const routed = events.find((e) => e.type === 'routed');
  assert.equal(routed.router, 'smart');
  assert.equal(routed.requested, 'smart');
  assert.equal(routed.chosen, 'one');
  assert.equal(routed.reason, 'fixed');
  assert.equal(routed.session, 's1');
  assert.equal(routed.kind, 'proxy');
  assert.deepEqual(routed.slotsFree, { qa: 1, qb: 2 });
  assert.equal(routed.turn, undefined, 'absent metadata is omitted');
});

test('a queued router request carries chosenModel and lands on the candidate queue', () => {
  const { q } = world({ routers: [ROUTER({ policy: { type: 'fixed', ttlMinutes: 5 } })] });
  q.acquire({ identityId: 'i1', model: 'one' }); // saturate qa
  const res = q.acquire({ identityId: 'i2', model: 'smart' });
  assert.equal(res.status, 'queued');
  assert.equal(res.chosenModel, 'one');
  assert.equal(res.waiter.queue, 'qa');
  assert.equal(res.waiter.model, 'smart');
});

test('a router that throws degrades to the unmapped policy and audits router_error', () => {
  const events = [];
  const q = new Queues({
    queues: [{ id: 'qa', limit: 1, models: ['one'] }],
    unmapped: 'unlimited',
    routers: [ROUTER({ models: ['one'] })],
    onEvent: (type, payload) => events.push({ type, ...payload }),
  });
  q.router = { decide: () => { throw new Error('boom'); } };
  const res = q.acquire({ identityId: 'i1', model: 'smart' });
  assert.equal(res.status, 'unlimited', 'fail-open: the call passes through, unmapped');
  assert.equal(res.chosenModel, null);
  const routed = events.find((e) => e.type === 'routed');
  assert.equal(routed.reason, 'router_error');
  assert.equal(routed.chosen, null);
});

test('a router never changes what a non-router request does', () => {
  const { q, events } = world({ routers: [ROUTER()] });
  const res = q.acquire({ identityId: 'i1', model: 'two' });
  assert.equal(res.status, 'granted');
  assert.equal(res.chosenModel, null);
  assert.equal(res.lease.queue, 'qb');
  assert.equal(events.some((e) => e.type === 'routed'), false);
});

// --- request-shape features on the routed event (recorded, never read) --------------------

test('the routed event carries the acquire\'s shape features verbatim', () => {
  const { q, events } = world({ routers: [ROUTER({ policy: { type: 'fixed', ttlMinutes: 5 } })] });
  const shape = { promptChars: 42, messageCount: 3, hasImage: true, maxTokens: 128, reasoningEffort: 'high' };
  q.acquire({ identityId: 'i1', model: 'smart', session: 's1', kind: 'proxy', shape });
  const routed = events.find((e) => e.type === 'routed');
  assert.deepEqual(routed.shape, shape, 'counts and flags recorded exactly as sent');
});

test('an acquire without shape keeps working and the event omits the key (older proxy)', () => {
  const { q, events } = world({ routers: [ROUTER({ policy: { type: 'fixed', ttlMinutes: 5 } })] });
  const res = q.acquire({ identityId: 'i1', model: 'smart', session: 's1', kind: 'proxy' });
  assert.equal(res.status, 'granted');
  assert.equal(res.chosenModel, 'one', 'the decision is unchanged');
  const routed = events.find((e) => e.type === 'routed');
  assert.equal('shape' in routed, false, 'no shape key when the caller presented none');
});

test('shape features never change the routing decision', () => {
  const shape = { promptChars: 999, messageCount: 7, hasImage: true, maxTokens: 1, reasoningEffort: 'low' };
  for (const policy of [{ type: 'fixed', ttlMinutes: 5 }, { type: 'alternate', ttlMinutes: 30 }]) {
    const withShape = world({ routers: [ROUTER({ policy })] });
    const without = world({ routers: [ROUTER({ policy })] });
    const a = withShape.q.acquire({ identityId: 'i1', model: 'smart', shape });
    const b = without.q.acquire({ identityId: 'i1', model: 'smart' });
    assert.equal(a.chosenModel, b.chosenModel, `same candidate for ${policy.type}`);
    const ra = withShape.events.find((e) => e.type === 'routed');
    const rb = without.events.find((e) => e.type === 'routed');
    assert.equal(ra.reason, rb.reason);
    assert.deepEqual(ra.slotsFree, rb.slotsFree);
  }
});

test('a malformed shape field is treated as absent', () => {
  const { q, events } = world({ routers: [ROUTER()] });
  q.acquire({ identityId: 'i1', model: 'smart', shape: ['not', 'an', 'object'] });
  q.acquire({ identityId: 'i2', model: 'smart', shape: 'nope' });
  for (const routed of events.filter((e) => e.type === 'routed')) {
    assert.equal('shape' in routed, false);
  }
});

// --- the persisted state file -------------------------------------------------------

test('affinity and parity persist to the state file and load back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tan-router-state-'));
  try {
    const path = join(dir, 'router-state.json');
    const build = () => {
      const q = new Queues({
        queues: [
          { id: 'qa', limit: 1, models: ['one'] },
          { id: 'qb', limit: 2, models: ['two'] },
        ],
        routers: [ROUTER()],
      });
      const state = createRouterState({ path });
      q.router = createRouter({ queues: q, state });
      return { q, state, router: q.router };
    };
    const w1 = build();
    const first = w1.router.decide({ model: 'smart', session: 's1' });
    w1.state.flush();
    // The file exists and holds the decision's state.
    const onDisk = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.affinity.s1.model, first.chosen);
    assert.ok(Number.isInteger(onDisk.parity.smart));

    // A "restart": a fresh daemon over the same file continues where it left off.
    const w2 = build();
    const again = w2.router.decide({ model: 'smart', session: 's1' });
    assert.equal(again.reason, 'affinity');
    assert.equal(again.chosen, first.chosen);
    // And the parity counter continued, not restarted: the next fresh decision
    // lands on the other candidate than the first one did.
    const fresh = w2.router.decide({ model: 'smart', session: 's2' });
    assert.notEqual(fresh.chosen, first.chosen);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('changes are written debounced, and a corrupt file starts empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tan-router-state-'));
  try {
    const path = join(dir, 'router-state.json');
    const state = createRouterState({ path, writeDelayMs: 5 });
    state.state.affinity.set('s', { model: 'one', lastSeen: 1 });
    state.noteChange();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const loaded = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(loaded.affinity.s.model, 'one');

    writeFileSync(path, '{not json');
    const broken = createRouterState({ path });
    assert.equal(broken.state.affinity.size, 0);
    assert.equal(broken.state.parity.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

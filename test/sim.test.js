/* test/sim.test.js — the dashboard's offline simulator.
 *
 * The contract this suite guards is the one the dashboard actually consumes: a
 * simulated frame must be indistinguishable from a daemon frame at the field
 * level, its timers must only ever move forward, and the whole thing must be a
 * pure, deterministic, dependency-free module (no DOM, no network, no timers).
 * The "real" side of the comparison is built with the daemon's own Queues state
 * machine, so if the snapshot contract ever changes, this suite notices.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Queues } from '../daemon/lib/queues.js';
import { createSimulator, tickValue, createRng, DEFAULT_QUEUES } from '../dashboard/sim.js';

const T0 = 1_700_000_000_000; // a fixed wall clock: every frame below is reproducible

const keysOf = (value) => Object.keys(value).sort();

/** Build a frame exactly the way daemon/main.js builds a stream frame. */
function daemonFrame(now) {
  const queues = new Queues({
    queues: [
      { id: 'gpu-0', limit: 1, models: ['medium-dense', 'medium-moe'] },
      { id: 'gpu-1', limit: 3, models: ['small-dense', 'big-moe'] },
    ],
    now: () => now,
  });
  const client = { host: 'workstation', version: '0.7.0' };
  queues.registerIdentity('id-a', { ...client, harness: 'chat-ui', instance: 'web', pid: 41, user: 'svc' });
  queues.registerIdentity('id-b', { ...client, harness: 'opencode', instance: 'tui', pid: 42, user: 'chris' });
  queues.registerIdentity('id-c', { ...client, harness: 'tan-cli', instance: 'shell', pid: 43, user: 'chris' });
  queues.acquire({ identityId: 'id-a', model: 'medium-dense', kind: 'chat', description: 'summarising', session: 'aa11', sessionTitle: 'kanban build', turn: 2, modality: 'text' });
  queues.acquire({ identityId: 'id-b', model: 'medium-moe', kind: 'embed', sessionTitle: 'embed backfill' }); // queued
  queues.acquire({ identityId: 'id-c', model: 'small-dense' });
  queues.acquire({ identityId: 'id-a', model: 'big-moe' });
  return { type: 'status', asOf: now, uptimeMs: 60_000, version: '0.4.0', ...queues.snapshot(now) };
}

function simFrame(seed = 7, ...ticks) {
  const sim = createSimulator({ seed, now: T0 });
  let frame = null;
  for (const t of ticks) frame = sim.tick(t);
  return frame;
}

// --- tickValue: the local-clock ticking primitive ---------------------------------

test('tickValue advances a frame-carried duration by the local clock', () => {
  assert.equal(tickValue(1000, 5000, 6000), 2000);
  assert.equal(tickValue(1000, 5000, 5000), 1000);
  assert.equal(tickValue(0, T0, T0 + 45_000), 45_000);
});

test('tickValue clamps when the clock goes backwards or is unusable', () => {
  assert.equal(tickValue(1000, 5000, 4000), 1000, 'a rewound clock must never shrink a timer');
  assert.equal(tickValue(1000, 5000, 4999), 1000);
  assert.equal(tickValue(1000, Number.NaN, 6000), 1000);
  assert.equal(tickValue(1000, 5000, Number.NaN), 1000);
  assert.equal(tickValue(undefined, 5000, 6000), 1000, 'a missing base counts as zero');
});

// --- frame shape: the daemon contract, field for field ----------------------------

test('a simulated frame carries the same top-level fields as a daemon frame', () => {
  assert.deepEqual(keysOf(simFrame(7, T0 + 1000)), keysOf(daemonFrame(T0)));
});

test('a simulated frame carries the same queue, entry and identity fields as a daemon frame', () => {
  const sim = simFrame(11, T0 + 1000);
  const real = daemonFrame(T0);
  const realQueue = real.queues.find((q) => q.id === 'gpu-0');
  const simQueue = sim.queues.find((q) => q.id === 'gpu-0');
  assert.ok(simQueue, 'the default topology mirrors the box queues');
  assert.deepEqual(keysOf(simQueue), keysOf(realQueue));

  const withWaiters = (frame) => frame.queues.find((q) => q.waiters.length > 0);
  const withActive = (frame) => frame.queues.find((q) => q.active.length > 0);
  assert.ok(withWaiters(sim) && withWaiters(real) && withActive(sim) && withActive(real), 'both frames exercise both entry kinds');
  assert.deepEqual(keysOf(withWaiters(sim).waiters[0]), keysOf(withWaiters(real).waiters[0]));
  assert.deepEqual(keysOf(withActive(sim).active[0]), keysOf(withActive(real).active[0]));
  assert.deepEqual(keysOf(sim.identities[0]), keysOf(real.identities[0]));
});

test('a simulated frame is internally consistent the way a snapshot is', () => {
  const frame = simFrame(3, T0 + 1000);
  assert.equal(frame.type, 'status');
  assert.equal(frame.asOf, T0 + 1000);
  assert.ok(frame.uptimeMs > 0);
  assert.equal(typeof frame.version, 'string');
  const active = frame.queues.reduce((sum, q) => sum + q.active.length, 0);
  const waiting = frame.queues.reduce((sum, q) => sum + q.waiters.length, 0);
  assert.deepEqual(frame.totals, { active, waiting });
  frame.queues.forEach((queue) => {
    assert.equal(queue.used, queue.active.length);
    assert.equal(queue.history60.length, 60, 'the graph wants a full minute of buckets');
    assert.ok(queue.history60.every((bit) => bit === 0 || bit === 1));
    assert.equal(queue.unlimited, queue.limit === null);
    queue.active.forEach((lease) => {
      assert.equal(lease.elapsedMs, Math.max(0, frame.asOf - lease.startedAt));
      assert.ok(lease.identity.includes('/') && lease.identity.includes('@'));
    });
    queue.waiters.forEach((waiter, index) => {
      assert.equal(waiter.position, index + 1, 'positions are 1-based and in line order');
      assert.equal(waiter.waitedMs, Math.max(0, frame.asOf - waiter.enqueuedAt));
    });
  });
  const identities = new Set(frame.identities.map((i) => i.identityId));
  frame.queues.forEach((queue) => [...queue.active, ...queue.waiters].forEach((entry) => {
    assert.ok(identities.has(entry.identityId), 'every entry belongs to a listed identity');
  }));
});

test('the default topology is a fast single-slot queue and a slower three-slot one', () => {
  const byId = Object.fromEntries(DEFAULT_QUEUES.map((q) => [q.id, q.limit]));
  assert.equal(byId['gpu-1'], 3);
  assert.equal(byId['gpu-0'], 1);
});

test('the default simulated uptime stays under an hour so the KPI renders seconds', () => {
  // fmtMs() shows "5h 12m" past the hour, which only moves once a minute; the
  // whole point of the simulated feed is timers you can watch tick.
  const frame = createSimulator({ now: T0 }).tick(T0 + 1000);
  assert.ok(frame.uptimeMs > 0 && frame.uptimeMs < 3_600_000, `uptimeMs was ${frame.uptimeMs}`);
});

// --- determinism ------------------------------------------------------------------

test('the same seed and the same tick sequence produce identical frames', () => {
  const times = [T0 + 1000, T0 + 2000, T0 + 5000, T0 + 9000, T0 + 20000];
  const run = () => {
    const sim = createSimulator({ seed: 42, now: T0 });
    return times.map((t) => sim.tick(t));
  };
  assert.deepEqual(run(), run(), 'frames are a pure function of seed + tick times');
});

test('a different seed produces a different world', () => {
  assert.notDeepEqual(simFrame(1, T0 + 1000), simFrame(2, T0 + 1000));
});

test('createRng is a deterministic generator over [0, 1)', () => {
  const draw = (seed, count) => {
    const rng = createRng(seed);
    return Array.from({ length: count }, () => rng());
  };
  const values = draw(99, 500);
  values.forEach((v) => assert.ok(v >= 0 && v < 1, `${v} outside [0, 1)`));
  assert.deepEqual(values, draw(99, 500), 'the same seed replays the same stream');
  assert.notDeepEqual(values.slice(0, 16), draw(100, 16), 'a different seed diverges');
  assert.ok(new Set(values).size > 450, 'the stream is not degenerate');
});

// --- realtime behaviour: timers only move forward ---------------------------------

test('elapsedMs, waitedMs and uptimeMs advance monotonically across ticks', () => {
  const sim = createSimulator({ seed: 5, now: T0 });
  let previous = sim.tick(T0 + 1000);
  let comparedLeases = 0;
  let comparedWaiters = 0;
  for (let t = T0 + 2000; t <= T0 + 120_000; t += 1000) {
    const frame = sim.tick(t);
    assert.ok(frame.uptimeMs > previous.uptimeMs, 'the daemon-up KPI keeps growing');
    assert.ok(frame.asOf > previous.asOf);
    previous.queues.forEach((queue, index) => {
      const next = frame.queues[index];
      const prevLeases = new Map(queue.active.map((l) => [l.leaseId, l.elapsedMs]));
      next.active.forEach((lease) => {
        if (prevLeases.has(lease.leaseId)) {
          assert.ok(lease.elapsedMs > prevLeases.get(lease.leaseId), 'a live call ages');
          comparedLeases += 1;
        }
      });
      const prevWaiters = new Map(queue.waiters.map((w) => [w.waiterId, w.waitedMs]));
      next.waiters.forEach((waiter) => {
        if (prevWaiters.has(waiter.waiterId)) {
          assert.ok(waiter.waitedMs > prevWaiters.get(waiter.waiterId), 'a queued call keeps waiting');
          comparedWaiters += 1;
        }
      });
    });
    previous = frame;
  }
  assert.ok(comparedLeases > 20 && comparedWaiters > 5, 'the world is populated enough for this to mean something');
});

test('the world is alive: calls arrive, promote out of the queue, and leave', () => {
  const sim = createSimulator({ seed: 13, now: T0 });
  let frame = sim.tick(T0 + 1000);
  const seenLeases = new Set(frame.queues.flatMap((q) => q.active.map((l) => l.leaseId)));
  let departed = 0;
  let arrived = 0;
  let promotions = 0;
  for (let t = T0 + 2000; t <= T0 + 600_000; t += 1000) {
    const next = sim.tick(t);
    const prevLeaseIds = new Set(frame.queues.flatMap((q) => q.active.map((l) => l.leaseId)));
    const prevWaiterKeys = new Set(frame.queues.flatMap((q) => q.waiters.map((w) => `${w.identityId}::${w.model}`)));
    const nowLeaseIds = new Set(next.queues.flatMap((q) => q.active.map((l) => l.leaseId)));
    prevLeaseIds.forEach((id) => { if (!nowLeaseIds.has(id)) departed += 1; });
    nowLeaseIds.forEach((id) => {
      if (prevLeaseIds.has(id)) return;
      arrived += 1;
      const lease = next.queues.flatMap((q) => q.active).find((l) => l.leaseId === id);
      // the dashboard's own promotion heuristic: a new lease whose identity+model
      // matches a waiter that just left the line came up from the queue
      if (prevWaiterKeys.has(`${lease.identityId}::${lease.model}`)) promotions += 1;
    });
    frame = next;
  }
  assert.ok(arrived > 10, `calls arrive over ten minutes (saw ${arrived})`);
  assert.ok(departed > 10, `calls finish and leave (saw ${departed})`);
  assert.ok(promotions > 0, `waiters get promoted into freed slots (saw ${promotions})`);
});

test('queues never exceed their limit and stay strictly FIFO', () => {
  const sim = createSimulator({ seed: 21, now: T0 });
  for (let t = T0 + 1000; t <= T0 + 300_000; t += 500) {
    const frame = sim.tick(t);
    frame.queues.forEach((queue) => {
      if (!queue.unlimited) assert.ok(queue.active.length <= queue.limit, `${queue.id} over capacity`);
      // a full queue with a line means nobody was skipped: the line is ordered by arrival
      const enqueued = queue.waiters.map((w) => w.enqueuedAt);
      assert.deepEqual(enqueued, [...enqueued].sort((a, b) => a - b), `${queue.id} is not FIFO`);
      queue.waiters.forEach((w, i) => assert.equal(w.position, i + 1));
    });
  }
});

test('a backwards system clock does not rewind the simulated world', () => {
  const sim = createSimulator({ seed: 31, now: T0 });
  const forward = sim.tick(T0 + 60_000);
  const jumped = sim.tick(T0 + 30_000);
  assert.equal(jumped.asOf, forward.asOf, 'the frame is stamped at the newest time seen');
  assert.ok(jumped.uptimeMs >= forward.uptimeMs);
});

test('a custom queue topology is honoured', () => {
  const sim = createSimulator({ seed: 2, now: T0, queues: [{ id: 'solo', limit: 1, models: ['m'] }, { id: 'free', limit: null, models: ['n'] }] });
  const frame = sim.tick(T0 + 1000);
  assert.deepEqual(frame.queues.map((q) => q.id), ['free', 'solo'], 'queues sort by id like the daemon does');
  const free = frame.queues.find((q) => q.id === 'free');
  assert.equal(free.unlimited, true);
  assert.equal(free.limit, null);
  const solo = frame.queues.find((q) => q.id === 'solo');
  assert.equal(solo.limit, 1);
});

// --- purity: what makes this loadable in a browser with no build step -------------

test('sim.js is a zero-dependency pure module (no imports, no DOM, no network, no timers)', () => {
  const src = readFileSync(new URL('../dashboard/sim.js', import.meta.url), 'utf8');
  const forbidden = [
    [/^\s*import\s/m, 'import statement'],
    [/^\s*export\s+\*\s+from/m, 're-export'],
    [/\brequire\s*\(/, 'require()'],
    [/\bdocument\b/, 'document'],
    [/\bfetch\s*\(/, 'fetch'],
    [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
    [/\bsetInterval\s*\(/, 'setInterval'],
    [/\bsetTimeout\s*\(/, 'setTimeout'],
    [/\bWebSocket\b/, 'WebSocket'],
    [/\bprocess\b/, 'process'],
  ];
  forbidden.forEach(([pattern, label]) => {
    const line = src.split('\n').findIndex((text) => pattern.test(text));
    assert.equal(line, -1, `sim.js must not touch ${label} (found on line ${line + 1})`);
  });
});

// --- throughput: the tok/s graph's data -------------------------------------------

test('a simulated queue carries the same throughput shape as the real daemon', () => {
  const real = daemonFrame(T0).queues[0].throughput;
  const sim = simFrame(7, T0 + 1000).queues[0].throughput;
  assert.deepEqual(keysOf(sim), keysOf(real));
  assert.deepEqual(keysOf(sim.open), keysOf(real.open));
  assert.equal(sim.bucketMs, real.bucketMs);
  for (const key of ['tokens', 'busy', 'prefill']) assert.equal(sim[key].length, real[key].length, `${key} spans the same window`);
  assert.equal(sim.endAt % sim.bucketMs, 0, 'buckets are wall-clock aligned');
});

test('a simulated lease carries the same generation fields as a daemon lease', () => {
  const real = daemonFrame(T0).queues.flatMap((q) => q.active)[0];
  const sim = simFrame(7, T0 + 1000).queues.flatMap((q) => q.active)[0];
  assert.deepEqual(keysOf(sim), keysOf(real));
});

test('the first frame already has a full, lived-in window of throughput', () => {
  const frame = simFrame(7, T0 + 1000);
  frame.queues.forEach((queue) => {
    const tp = queue.throughput;
    assert.ok(tp.tokens.filter((n) => n > 0).length > 120, `${queue.id}: most of the window carries tokens`);
    assert.ok(tp.tokens.every((n) => Number.isInteger(n) && n >= 0));
    assert.ok(tp.busy.every((f) => f >= 0 && f <= 1));
    assert.ok(tp.prefill.some((p) => p > 0), `${queue.id}: the past includes prefill`);
  });
});

test('tok/s is plausible, and decode dips while a call is prefilling', () => {
  const sim = createSimulator({ seed: 9, now: T0 });
  let frame;
  for (let t = T0 + 1000; t <= T0 + 300_000; t += 1000) frame = sim.tick(t);
  const slowQueue = frame.queues.find((q) => q.id === 'gpu-1').throughput;
  const rate = (i) => slowQueue.tokens[i] * (1000 / slowQueue.bucketMs);
  const during = [];
  const clear = [];
  slowQueue.tokens.forEach((tokens, i) => {
    if (tokens === 0) return; // idle buckets say nothing about prefill stalls
    (slowQueue.prefill[i] > 0.5 ? during : clear).push(rate(i));
  });
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  assert.ok(during.length > 3 && clear.length > 3, `need both populations (${during.length}/${clear.length})`);
  assert.ok(mean(during) < mean(clear), `prefill should starve decode (${mean(during).toFixed(1)} vs ${mean(clear).toFixed(1)} tok/s)`);
  assert.ok(mean(clear) > 5 && mean(clear) < 200, `a believable rate, got ${mean(clear).toFixed(1)}`);
});

test('the window scrolls: endAt only moves forward, in whole buckets, and the totals only grow', () => {
  const sim = createSimulator({ seed: 4, now: T0 });
  let prev = sim.tick(T0 + 1000);
  for (let t = T0 + 2000; t <= T0 + 60_000; t += 1000) {
    const frame = sim.tick(t);
    frame.queues.forEach((queue, i) => {
      const before = prev.queues[i].throughput;
      const after = queue.throughput;
      assert.equal((after.endAt - before.endAt) % after.bucketMs, 0);
      assert.ok(after.endAt > before.endAt);
      assert.ok(after.total >= before.total);
      // what was the newest complete bucket is still in the window, one slot older per step
      const shift = (after.endAt - before.endAt) / after.bucketMs;
      assert.deepEqual(after.tokens.slice(0, -shift), before.tokens.slice(shift), 'history is stable once complete');
    });
    prev = frame;
  }
});

test('leases report a phase and token count that only move forward; non-text calls report none', () => {
  const sim = createSimulator({ seed: 17, now: T0 });
  const seen = new Map();
  let nullPhase = 0;
  let prefills = 0;
  let decodes = 0;
  for (let t = T0 + 1000; t <= T0 + 400_000; t += 1000) {
    sim.tick(t).queues.forEach((queue) => queue.active.forEach((lease) => {
      const earlier = seen.get(lease.leaseId);
      if (earlier) {
        assert.ok(lease.tokens >= earlier.tokens, 'tokens never shrink');
        if (earlier.phase === 'decode') assert.equal(lease.phase, 'decode', 'decode does not go back to prefill');
      }
      seen.set(lease.leaseId, lease);
      if (lease.phase === null) { nullPhase += 1; assert.equal(lease.tokens, 0); assert.equal(lease.decodeStartedAt, null); }
      if (lease.phase === 'prefill') { prefills += 1; assert.equal(lease.tokens, 0); assert.equal(lease.decodeStartedAt, null); }
      if (lease.phase === 'decode') { decodes += 1; assert.ok(lease.decodeStartedAt >= lease.prefillStartedAt); }
    }));
  }
  assert.ok(nullPhase > 0 && prefills > 0 && decodes > 0, `every phase occurs (${nullPhase}/${prefills}/${decodes})`);
});

test('simulated throughput is deterministic for a seed and tick sequence', () => {
  const run = () => {
    const sim = createSimulator({ seed: 55, now: T0 });
    return [1000, 2000, 7000, 31000].map((ms) => sim.tick(T0 + ms).queues.map((q) => q.throughput));
  };
  assert.deepEqual(run(), run());
});

test('a long gap between ticks (a hidden tab) does not hang or corrupt the window', () => {
  const sim = createSimulator({ seed: 6, now: T0 });
  sim.tick(T0 + 1000);
  const frame = sim.tick(T0 + 3 * 3_600_000);
  frame.queues.forEach((queue) => {
    const tp = queue.throughput;
    assert.equal(tp.tokens.length, 240);
    assert.ok(tp.tokens.every((n) => Number.isInteger(n) && n >= 0));
    assert.equal(tp.endAt, Math.floor((T0 + 3 * 3_600_000) / tp.bucketMs) * tp.bucketMs);
  });
});

test('a simulated queue carries per-request series shaped like the real daemon\'s, and they sum to the queue', () => {
  const frame = simFrame(7, T0 + 60_000);
  frame.queues.forEach((queue) => {
    const tp = queue.throughput;
    assert.ok(Array.isArray(tp.requests) && tp.requests.length > 0, `${queue.id}: a lived-in queue has requests in its window`);
    tp.requests.forEach((r) => {
      assert.deepEqual(Object.keys(r).sort(), ['from', 'id', 'label', 'live', 'open', 'tokens']);
      assert.ok(r.from >= 0 && r.from + r.tokens.length <= tp.tokens.length, 'trimmed, and inside the window');
      assert.ok(r.tokens.every((n) => Number.isInteger(n) && n >= 0));
      assert.ok(r.tokens.length === 0 || (r.tokens[0] > 0 && r.tokens.at(-1) > 0), 'trimmed to the first and last token');
    });
    assert.equal(new Set(tp.requests.map((r) => r.id)).size, tp.requests.length, 'ids are unique');
    for (let i = 0; i < tp.tokens.length; i += 1) {
      assert.equal(tp.requests.reduce((sum, r) => sum + (r.tokens[i - r.from] ?? 0), 0), tp.tokens[i], `${queue.id} bucket ${i}`);
    }
    const live = new Set(queue.active.map((lease) => lease.leaseId));
    tp.requests.forEach((r) => assert.equal(r.live, live.has(r.id), 'live means the lease still holds its slot'));
  });
});

test('simulated request series keep summing to the queue as the world runs on', () => {
  const sim = createSimulator({ seed: 11, now: T0 });
  let frame;
  for (let k = 1; k <= 400; k += 1) frame = sim.tick(T0 + k * 1000);
  frame.queues.forEach((queue) => {
    const tp = queue.throughput;
    for (let i = 0; i < tp.tokens.length; i += 1) {
      assert.equal(tp.requests.reduce((sum, r) => sum + (r.tokens[i - r.from] ?? 0), 0), tp.tokens[i], `${queue.id} bucket ${i}`);
    }
  });
});

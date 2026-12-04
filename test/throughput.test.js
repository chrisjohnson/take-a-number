// The throughput ring + the Queues progress path that feeds it: tokens land in
// the right wall-clock bucket, busy/prefill are time-weighted exactly, and
// nothing here owns a timer (the clock is injected, as everywhere in the state
// machine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ThroughputRing, BUCKET_MS, BUCKETS } from '../daemon/lib/throughput.js';
import { Queues } from '../daemon/lib/queues.js';

const T0 = 1_700_000_000_000; // a multiple of 500, so buckets line up with T0 + n*500
assert.equal(T0 % BUCKET_MS, 0);
const idle = { busy: false, prefilling: 0 };
const busy = { busy: true, prefilling: 0 };

test('a fresh snapshot is a full window of zeros, aligned to the wall clock', () => {
  const ring = new ThroughputRing();
  const snap = ring.snapshot(T0 + 120, idle);
  assert.equal(snap.bucketMs, 500);
  assert.equal(snap.endAt, T0, 'endAt is the start of the open bucket');
  for (const key of ['tokens', 'busy', 'prefill']) assert.equal(snap[key].length, BUCKETS);
  assert.ok(snap.tokens.every((n) => n === 0));
  assert.deepEqual(snap.open, { tokens: 0, elapsedMs: 120 });
  assert.equal(snap.total, 0);
});

test('tokens land in the bucket of their arrival and appear once it completes', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.advance(T0 + 100, idle);
  ring.addTokens(T0 + 100, 7);
  let snap = ring.snapshot(T0 + 200, idle);
  assert.equal(snap.open.tokens, 7, 'still in the open bucket');
  assert.equal(snap.tokens.at(-1), 0);
  snap = ring.snapshot(T0 + 600, idle);
  assert.equal(snap.tokens.at(-1), 7, 'the completed bucket is the newest entry');
  assert.equal(snap.open.tokens, 0);
  assert.equal(snap.endAt, T0 + 500);
  assert.equal(snap.total, 7);
});

test('busy is the exact time-weighted fraction of each bucket', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.advance(T0 + 250, idle); // first quarter-second idle
  ring.advance(T0 + 750, busy); // 250 ms of the first bucket, 250 ms of the second
  const snap = ring.snapshot(T0 + 1000, busy);
  const [a, b] = snap.busy.slice(-2);
  assert.equal(a, 0.5, 'half of bucket one had a call running');
  assert.equal(b, 1, 'all of bucket two did');
});

test('prefill is average prefilling concurrency, so two prefills count double', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.advance(T0 + 500, { busy: true, prefilling: 2 });
  ring.advance(T0 + 750, { busy: true, prefilling: 1 });
  const snap = ring.snapshot(T0 + 1000, { busy: true, prefilling: 0 });
  assert.deepEqual(snap.prefill.slice(-2), [2, 0.5]);
});

test('a long silence rolls the whole ring and keeps no stale tokens', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0, 99);
  const snap = ring.snapshot(T0 + 10 * 60_000, idle);
  assert.ok(snap.tokens.every((n) => n === 0), 'ten minutes later the burst has scrolled out');
  assert.equal(snap.total, 99, 'the lifetime total survives');
});

test('a busy gap longer than the window fills the window with busy, not stale idle', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  const snap = ring.snapshot(T0 + 10 * 60_000, busy);
  assert.ok(snap.busy.every((f) => f === 1));
});

test('a clock that steps backwards changes nothing', () => {
  const ring = new ThroughputRing();
  ring.advance(T0 + 5000, idle);
  ring.addTokens(T0 + 5000, 3);
  const before = JSON.stringify(ring.snapshot(T0 + 6000, idle));
  ring.advance(T0 + 1000, busy);
  assert.equal(JSON.stringify(ring.snapshot(T0 + 6000, idle)), before);
});

// --- Queues.progress -----------------------------------------------------------

function world() {
  let t = T0;
  const events = [];
  const queues = new Queues({
    queues: [{ id: 'gpu-a', limit: 2, models: ['small-dense'] }],
    unmapped: 'unlimited',
    now: () => t,
    onEvent: (type, payload) => events.push({ type, ...payload }),
  });
  return { queues, events, at: (ms) => { t = T0 + ms; } };
}
const gpuA = (queues) => queues.snapshot().queues.find((q) => q.id === 'gpu-a');

test('prefill, then tokens: the lease walks null -> prefill -> decode', () => {
  const { queues, at } = world();
  const lease = queues.acquire({ identityId: 'i1', model: 'small-dense' }).lease;
  assert.equal(gpuA(queues).active[0].phase, null, 'a lease nobody reported on has no phase');

  at(100);
  assert.equal(queues.progress(lease.id, { phase: 'prefill' }), true);
  let entry = gpuA(queues).active[0];
  assert.equal(entry.phase, 'prefill');
  assert.equal(entry.prefillStartedAt, T0 + 100);
  assert.equal(entry.tokens, 0);

  at(2100);
  queues.progress(lease.id, { tokens: 5 });
  at(2600);
  queues.progress(lease.id, { tokens: 4 });
  entry = gpuA(queues).active[0];
  assert.equal(entry.phase, 'decode');
  assert.equal(entry.decodeStartedAt, T0 + 2100, 'decode starts at the FIRST token and stays there');
  assert.equal(entry.tokens, 9);
});

test('the ring charges prefill time and tokens to the buckets they happened in', () => {
  const { queues, at } = world();
  const lease = queues.acquire({ identityId: 'i1', model: 'small-dense' }).lease;
  queues.progress(lease.id, { phase: 'prefill' }); // t = 0
  at(1000);
  queues.progress(lease.id, { tokens: 10 }); // first token after exactly 1 s of prefill
  at(1500);
  queues.progress(lease.id, { tokens: 20 });
  at(2000);
  const tp = gpuA(queues).throughput;
  // buckets, oldest first: [T0, +500) [+500, +1000) [+1000, +1500) [+1500, +2000)
  assert.deepEqual(tp.prefill.slice(-4), [1, 1, 0, 0], 'the first second was prefill, the token ended it');
  assert.deepEqual(tp.tokens.slice(-4), [0, 0, 10, 20]);
  assert.deepEqual(tp.busy.slice(-4), [1, 1, 1, 1]);
});

test('release charges the elapsed time before the lease leaves, and audits the token count', () => {
  const { queues, events, at } = world();
  const lease = queues.acquire({ identityId: 'i1', model: 'small-dense' }).lease;
  queues.progress(lease.id, { phase: 'prefill' });
  at(500);
  queues.progress(lease.id, { tokens: 3 });
  at(1000);
  queues.release(lease.id);
  at(1500);
  const tp = gpuA(queues).throughput;
  assert.deepEqual(tp.busy.slice(-3), [1, 1, 0], 'busy while held, idle once released');
  assert.equal(events.find((e) => e.type === 'released').tokens, 3);
});

test('progress for a lease that is gone, unmapped or malformed is a harmless no-op', () => {
  const { queues } = world();
  assert.equal(queues.progress('nope', { tokens: 5 }), false);
  const unmapped = queues.acquire({ identityId: 'i1', model: 'cloud-model' });
  assert.equal(unmapped.status, 'unlimited');
  assert.equal(queues.progress(unmapped.lease.id, { tokens: 5 }), false, 'no queue, no GPU, nothing to chart');
  const lease = queues.acquire({ identityId: 'i1', model: 'small-dense' }).lease;
  queues.progress(lease.id, { tokens: -4 });
  queues.progress(lease.id, { tokens: Number.NaN });
  queues.progress(lease.id, { tokens: 10_000_000 });
  assert.equal(gpuA(queues).active[0].tokens, 100_000, 'one report is clamped, not trusted');
  queues.release(lease.id);
  assert.equal(queues.progress(lease.id, { tokens: 1 }), false, 'a released lease takes no more tokens');
});

test('prefill never regresses a lease that is already decoding', () => {
  const { queues } = world();
  const lease = queues.acquire({ identityId: 'i1', model: 'small-dense' }).lease;
  queues.progress(lease.id, { tokens: 2 });
  queues.progress(lease.id, { phase: 'prefill' });
  assert.equal(gpuA(queues).active[0].phase, 'decode');
});

test('a promoted waiter starts with a clean slate (no inherited phase or tokens)', () => {
  const { queues } = world();
  const a = queues.acquire({ identityId: 'i1', model: 'small-dense' }).lease;
  queues.acquire({ identityId: 'i2', model: 'small-dense' });
  const waiter = queues.acquire({ identityId: 'i3', model: 'small-dense' });
  assert.equal(waiter.status, 'queued');
  queues.progress(a.id, { tokens: 9 });
  queues.release(a.id);
  const promoted = gpuA(queues).active.find((l) => l.identityId === 'i3');
  assert.ok(promoted);
  assert.equal(promoted.phase, null);
  assert.equal(promoted.tokens, 0);
});

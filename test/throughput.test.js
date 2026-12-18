// The throughput ring + the Queues progress path that feeds it: tokens land in
// the right wall-clock bucket, busy/prefill are time-weighted exactly, and
// nothing here owns a timer (the clock is injected, as everywhere in the state
// machine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ThroughputRing, BUCKET_MS, BUCKETS, MAX_REQUEST_SERIES } from '../daemon/lib/throughput.js';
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

// --- per-request series ---------------------------------------------------------------

/** A request's series expanded back onto the whole window (what a client does). */
const expand = (r) => {
  const out = new Array(BUCKETS).fill(0);
  r.tokens.forEach((n, k) => { out[r.from + k] = n; });
  return out;
};

test('tokens reported with a request id also land on that request\'s own series', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0 + 100, 6, { id: 'a', label: 'Fix the deploy script' });
  ring.addTokens(T0 + 150, 4, { id: 'b' });
  ring.addTokens(T0 + 700, 3, { id: 'a' });
  ring.addTokens(T0 + 720, 2); // no request id: aggregate only
  const snap = ring.snapshot(T0 + 1200, idle);
  assert.deepEqual(snap.tokens.slice(-2), [10, 5], 'the aggregate is every token, attributed or not');
  assert.deepEqual(snap.requests.map((r) => r.id), ['a', 'b'], 'first-seen order');
  const [a, b] = snap.requests;
  assert.equal(a.label, 'Fix the deploy script');
  assert.equal(b.label, null);
  assert.deepEqual(expand(a).slice(-2), [6, 3]);
  assert.deepEqual(expand(b).slice(-2), [4, 0]);
  assert.equal(snap.total, 15);
});

test('a request\'s series is trimmed to the stretch that has tokens, with an offset into the window', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0 + 100, 5, { id: 'a' }); // bucket 0
  ring.addTokens(T0 + 1600, 7, { id: 'a' }); // bucket 3 (a stall of two buckets between)
  const snap = ring.snapshot(T0 + 5000, idle); // ten buckets later; the window is BUCKETS wide
  const [a] = snap.requests;
  assert.deepEqual(a.tokens, [5, 0, 0, 7], 'zeros inside the span are real (a stall); none outside it');
  assert.equal(a.from, BUCKETS - 10, 'tokens[0] is the bucket that is 10 from the newest edge');
  assert.equal(snap.tokens[a.from], 5);
  assert.equal(snap.tokens[a.from + 3], 7);
});

test('a request with tokens only in the open bucket has an empty series and its `open` count', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0 + 10, 5, { id: 'a' });
  const [a] = ring.snapshot(T0 + 100, idle).requests;
  assert.deepEqual([a.from, a.tokens, a.open], [0, [], 5]);
});

test('the open bucket\'s share of a request rides in `open`, and the series sum to the aggregate', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0 + 10, 5, { id: 'a' });
  ring.addTokens(T0 + 20, 8, { id: 'b' });
  ring.addTokens(T0 + 600, 2, { id: 'a' });
  ring.addTokens(T0 + 620, 3, { id: 'b' });
  const snap = ring.snapshot(T0 + 700, idle);
  assert.deepEqual(snap.requests.map((r) => r.open), [2, 3]);
  assert.equal(snap.open.tokens, 5);
  for (let i = 0; i < BUCKETS; i += 1) {
    assert.equal(snap.requests.reduce((sum, r) => sum + expand(r)[i], 0), snap.tokens[i], `bucket ${i}`);
  }
});

test('a request that left the window is forgotten, and its slot is not reused by a stale series', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0, 9, { id: 'old' });
  let snap = ring.snapshot(T0 + 60_000, idle);
  assert.deepEqual(snap.requests.map((r) => r.id), ['old'], 'still inside the two minutes');
  snap = ring.snapshot(T0 + 10 * 60_000, idle);
  assert.deepEqual(snap.requests, []);
  ring.addTokens(T0 + 10 * 60_000, 1, { id: 'new' });
  snap = ring.snapshot(T0 + 10 * 60_000 + 600, idle);
  assert.deepEqual(snap.requests.map((r) => [r.id, r.tokens.reduce((a, b) => a + b, 0)]), [['new', 1]]);
});

test('rolled buckets are zeroed on every request series, not just the aggregate', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0 + 100, 4, { id: 'a' });
  // keep the request alive past a full lap of the ring slot it used
  for (let k = 1; k <= BUCKETS; k += 1) ring.addTokens(T0 + k * BUCKET_MS + 50, 1, { id: 'a' });
  const snap = ring.snapshot(T0 + (BUCKETS + 1) * BUCKET_MS + 10, idle);
  const [a] = snap.requests;
  assert.ok(expand(a).every((n) => n === 1), 'the 4 from the first lap is gone; every slot holds only its own lap');
  assert.deepEqual(snap.tokens, expand(a));
});

test('only the most recent MAX_REQUEST_SERIES requests keep a series, never fewer tokens in the aggregate', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  for (let i = 0; i < MAX_REQUEST_SERIES + 4; i += 1) ring.addTokens(T0 + i, 1, { id: `r${i}` });
  const snap = ring.snapshot(T0 + 600, idle);
  assert.equal(snap.requests.length, MAX_REQUEST_SERIES);
  assert.equal(snap.requests[0].id, 'r4', 'the quietest were dropped');
  assert.equal(snap.tokens.at(-1), MAX_REQUEST_SERIES + 4);
});

test('a busy two minutes of short calls keeps every one of them (this is what an agent harness does)', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  // 40 short requests, one every 2.5 s: ~100 s, each a handful of buckets
  for (let r = 0; r < 40; r += 1) {
    for (let k = 0; k < 6; k += 1) ring.addTokens(T0 + r * 2500 + k * 400, 3, { id: `r${r}` });
  }
  const snap = ring.snapshot(T0 + 40 * 2500 + 2000, idle);
  assert.equal(snap.requests.length, 40);
  const wire = JSON.stringify(snap.requests).length;
  assert.ok(wire < 40 * 200, `trimmed series are small on the wire (${wire} bytes for 40 requests)`);
});

test('a malformed request is ignored for attribution but still counted', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0, 2, { id: 7 });
  ring.addTokens(T0, 2, { id: '' });
  ring.addTokens(T0, 2, null);
  ring.addTokens(T0, 0, { id: 'zero' });
  const snap = ring.snapshot(T0 + 600, idle);
  assert.deepEqual(snap.requests, []);
  assert.equal(snap.tokens.at(-1), 6);
});

test('a label is trimmed, clamped, and kept from the first report', () => {
  const ring = new ThroughputRing();
  ring.advance(T0, idle);
  ring.addTokens(T0, 1, { id: 'a', label: `  ${'x'.repeat(500)}  ` });
  ring.addTokens(T0, 1, { id: 'a', label: 'changed later' });
  assert.equal(ring.snapshot(T0 + 600, idle).requests[0].label, 'x'.repeat(80));
});

test('Queues: each concurrent lease gets its own series, labelled, live while it holds its slot', () => {
  const { queues, at } = world();
  const one = queues.acquire({ identityId: 'i1', model: 'small-dense', sessionTitle: 'Fix the deploy script', kind: 'interactive-chat', description: 'interactive-chat · turn 2' }).lease;
  const two = queues.acquire({ identityId: 'i2', model: 'small-dense', description: 'proxy · small-dense' }).lease;
  at(1000);
  queues.progress(one.id, { tokens: 10 });
  queues.progress(two.id, { tokens: 4 });
  at(1500);
  queues.progress(one.id, { tokens: 6 });
  queues.release(two.id);
  at(2000);
  const { requests } = gpuA(queues).throughput;
  assert.deepEqual(requests.map((r) => [r.id, r.label, r.live]), [
    [one.id, 'Fix the deploy script', true],
    [two.id, 'proxy · small-dense', false],
  ], 'the title wins over the description; a released lease stays drawable but is no longer live');
  assert.deepEqual(expand(requests[0]).slice(-2), [10, 6]);
  assert.deepEqual(expand(requests[1]).slice(-2), [4, 0]);
});

test('Queues: a session\'s title call and its chat call are told apart on the chart', () => {
  const { queues, at } = world();
  const title = { identityId: 'i1', model: 'small-dense', sessionTitle: 'Fix the deploy script' };
  const chat = queues.acquire({ ...title, kind: 'interactive-chat' }).lease;
  const named = queues.acquire({ ...title, kind: 'set-title' }).lease;
  at(1000);
  queues.progress(chat.id, { tokens: 3 });
  queues.progress(named.id, { tokens: 3 });
  at(1500);
  assert.deepEqual(gpuA(queues).throughput.requests.map((r) => r.label), ['Fix the deploy script', 'set-title · Fix the deploy script']);
});

test('Queues: a lease on an unmapped model reports nothing, so no series appears', () => {
  const { queues, at } = world();
  const lease = queues.acquire({ identityId: 'i1', model: 'no-such-model' }).lease;
  at(500);
  assert.equal(queues.progress(lease.id, { tokens: 3 }), false);
  assert.deepEqual(gpuA(queues).throughput.requests, []);
});

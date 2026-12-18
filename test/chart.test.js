/* test/chart.test.js — the tok/s chart's data model and renderer.
 *
 * The data half is pure and is tested exactly. The drawing half is smoke-tested
 * against a recording fake canvas: not "does it look right" (that is for eyes) but
 * "does it ever hand the canvas a NaN, and does it draw the things it promises".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ema, niceCeil, easeCeiling, CEIL_HOLD_MS, CEIL_SLACK, buildSeries, makeModel, drawChart, rgba, HOLD_MS, createRequestColors, REQUEST_COLORS } from '../dashboard/chart.js';
import { createSimulator } from '../dashboard/sim.js';

const T0 = 1_700_000_000_000;
const BM = 500;
const N = 240;

/** A throughput object the way the daemon sends it. */
function tp({ endAt = T0, tokens = new Array(N).fill(0), busy = new Array(N).fill(0), prefill = new Array(N).fill(0), open = { tokens: 0, elapsedMs: 0 }, requests } = {}) {
  return { bucketMs: BM, endAt, tokens, busy, prefill, open, total: 0, ...(requests === undefined ? {} : { requests }) };
}
const idle = { busy: false, prefilling: 0 };

// --- helpers ------------------------------------------------------------------------

test('ema is causal: a point never moves because of what comes after it', () => {
  const a = ema([0, 0, 10, 10, 10, 10], BM);
  const b = ema([0, 0, 10, 10, 99, 0], BM);
  assert.deepEqual(a.slice(0, 4), b.slice(0, 4));
});

test('ema holds a constant, and approaches a step without overshooting it', () => {
  assert.deepEqual(ema([5, 5, 5, 5], BM), [5, 5, 5, 5]);
  const out = ema(new Array(40).fill(0).concat(new Array(40).fill(100)), BM);
  for (let i = 41; i < out.length; i += 1) assert.ok(out[i] > out[i - 1] && out[i] < 100, `step response at ${i}`);
  assert.ok(out.at(-1) > 99.9, 'and it does arrive');
});

test('niceCeil picks the next round axis ceiling, in steps no more than 1.5x apart', () => {
  assert.equal(niceCeil(0), 1);
  assert.equal(niceCeil(-4), 1);
  assert.equal(niceCeil(7), 8);
  assert.equal(niceCeil(11), 15);
  assert.equal(niceCeil(23), 25);
  assert.equal(niceCeil(26), 30);
  assert.equal(niceCeil(51), 60);
  assert.equal(niceCeil(100), 100);
  assert.equal(niceCeil(101), 150);
  let prev = niceCeil(1.01);
  for (let v = 1.02; v < 5000; v *= 1.01) {
    const next = niceCeil(v);
    assert.ok(next >= v && next / prev <= 1.5 + 1e-9, `${v}: ${prev} -> ${next}`);
    prev = next;
  }
});

test('rgba converts hex and leaves anything else alone', () => {
  assert.equal(rgba('#ff8000', 0.5), 'rgba(255, 128, 0, 0.5)');
  assert.equal(rgba('#f80', 1), 'rgba(255, 136, 0, 1)');
  assert.equal(rgba('rgb(1,2,3)', 0.5), 'rgb(1,2,3)');
});

// --- buildSeries --------------------------------------------------------------------

test('tokens per 500 ms bucket become tokens per second', () => {
  const tokens = new Array(N).fill(0);
  tokens[N - 1] = 20;
  const s = buildSeries(tp({ tokens }), { now: T0 + 100, frameAge: 0 });
  assert.equal(s.rate.at(-1), 40);
  assert.equal(s.rate.length, N);
});

test('a fresh frame is trusted: its edge is not padded with zeros', () => {
  const s = buildSeries(tp(), { now: T0 + 900, frameAge: HOLD_MS - 1 });
  assert.equal(s.endAt, T0);
  assert.notEqual(s.live, null);
});

test('after a quiet second the window scrolls zeros in and keeps the frame state', () => {
  const tokens = new Array(N).fill(10);
  const s = buildSeries(tp({ tokens }), { now: T0 + 2600, frameAge: 2500, state: { busy: true, prefilling: 1 } });
  assert.equal(s.endAt, T0 + 2500, 'caught up to the last whole bucket');
  assert.equal(s.rate.length, N, 'the window keeps its length');
  assert.deepEqual(s.rate.slice(-5), [0, 0, 0, 0, 0], 'five silent buckets');
  assert.equal(s.rate.at(-6), 20, 'the real data just before them is intact');
  assert.deepEqual(s.busy.slice(-5), [1, 1, 1, 1, 1], 'a call still held stays busy');
  assert.deepEqual(s.prefill.slice(-5), [1, 1, 1, 1, 1]);
  assert.equal(s.live, null, 'no estimate once the frame is stale');
});

test('padding is capped at one window, however long the silence', () => {
  const s = buildSeries(tp({ tokens: new Array(N).fill(8) }), { now: T0 + 3_600_000, frameAge: 3_600_000 });
  assert.equal(s.rate.length, N);
  assert.ok(s.rate.every((v) => v === 0));
});

test('the live edge eases from the previous rate toward what the open bucket holds', () => {
  const tokens = new Array(N).fill(0);
  tokens[N - 1] = 20; // 40 tok/s before the open bucket
  const early = buildSeries(tp({ tokens, open: { tokens: 0, elapsedMs: 0 } }), { now: T0, frameAge: 0 });
  assert.equal(early.live.rate, 40, 'no news yet: hold the last rate');
  const late = buildSeries(tp({ tokens, open: { tokens: 5, elapsedMs: 500 } }), { now: T0 + 500, frameAge: 0 });
  assert.equal(late.live.rate, 10, 'a full bucket of 5 tokens is 10 tok/s');
  const half = buildSeries(tp({ tokens, open: { tokens: 10, elapsedMs: 250 } }), { now: T0 + 250, frameAge: 0 });
  assert.equal(half.live.rate, (10 + 10) * 2, 'what it has so far plus the previous rate for the unseen half');
  assert.equal(half.live.at, T0 + 250);
});

// --- makeModel ----------------------------------------------------------------------

test('no usable entries means no model', () => {
  assert.equal(makeModel([], { now: T0 }), null);
  assert.equal(makeModel([{ tp: undefined, color: '#000' }], { now: T0 }), null);
});

test('a single queue yields one layer; stats read the live edge', () => {
  const tokens = new Array(N).fill(20);
  const model = makeModel([{ tp: tp({ tokens }), color: '#3b82f6', state: idle }], { now: T0 + 100, frameAge: 0 });
  assert.equal(model.layers.length, 1);
  assert.equal(model.count, N);
  assert.ok(Math.abs(model.stats.now - 40) < 1, `now ≈ 40, got ${model.stats.now}`);
  assert.ok(model.stats.peak >= 39);
  assert.equal(model.stats.idle, false);
});

test('an entirely quiet window is idle; prefill alone is not', () => {
  assert.equal(makeModel([{ tp: tp(), color: '#000', state: idle }], { now: T0, frameAge: 0 }).stats.idle, true);
  const prefill = new Array(N).fill(0);
  prefill[N - 1] = 1;
  assert.equal(makeModel([{ tp: tp({ prefill }), color: '#000', state: idle }], { now: T0, frameAge: 0 }).stats.idle, false);
});

test('several queues stack: the total is the sum, prefill and busy are the max', () => {
  const a = tp({ tokens: new Array(N).fill(10), prefill: new Array(N).fill(1), busy: new Array(N).fill(1) });
  const b = tp({ tokens: new Array(N).fill(30), prefill: new Array(N).fill(0), busy: new Array(N).fill(0) });
  const model = makeModel([{ tp: a, color: '#111', state: idle }, { tp: b, color: '#222', state: idle }], { now: T0, frameAge: 0 });
  assert.equal(model.layers.length, 2);
  assert.ok(Math.abs(model.layers[0].smooth.at(-1) - 20) < 1e-9);
  assert.ok(Math.abs(model.layers[1].smooth.at(-1) - 60) < 1e-9);
  assert.ok(model.stats.peak >= 80 - 1e-6);
  assert.equal(model.prefill[5], 1);
  assert.equal(model.busy[5], 1);
});

test('queues whose rings end at different times are aligned, not mixed up', () => {
  const early = new Array(N).fill(0); early[N - 1] = 10;
  const late = new Array(N).fill(0); late[N - 1] = 10;
  const model = makeModel([
    { tp: tp({ endAt: T0, tokens: early }), color: '#111', state: idle },
    { tp: tp({ endAt: T0 + 2 * BM, tokens: late }), color: '#222', state: idle },
  ], { now: T0 + 1000, frameAge: 0 });
  assert.equal(model.endAt, T0 + 2 * BM);
  assert.equal(model.layers[0].raw[N - 3], 20, 'the earlier ring slid back two buckets');
  assert.equal(model.layers[0].raw[N - 1], 0);
  assert.equal(model.layers[1].raw[N - 1], 20);
});

test('a simulated feed produces a sensible model end to end', () => {
  const sim = createSimulator({ seed: 7, now: T0 });
  const frame = sim.tick(T0 + 1000);
  const model = makeModel(frame.queues.map((q) => ({ tp: q.throughput, color: '#000', state: idle })), { now: frame.asOf, frameAge: 0 });
  assert.equal(model.layers.length, 2);
  assert.ok(model.stats.now > 10 && model.stats.peak > 20, `${JSON.stringify(model.stats)}`);
  assert.equal(model.stats.idle, false);
});

// --- drawChart: a recording fake canvas ---------------------------------------------

function fakeCtx() {
  const calls = [];
  const rec = (name) => (...args) => { calls.push({ name, args }); };
  const ctx = {
    calls,
    measureText: (t) => ({ width: String(t).length * 5 }),
    createLinearGradient: () => ({ addColorStop() {} }),
  };
  for (const name of ['clearRect', 'save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'fill', 'fillRect', 'strokeRect', 'rect', 'clip', 'arc', 'closePath', 'setLineDash', 'fillText']) ctx[name] = rec(name);
  return ctx;
}
const PALETTE = { text: '#888888', grid: '#e2e6ea', bg: '#ffffff', busy: '#555555', prefill: '#f97316' };

function simModel() {
  const sim = createSimulator({ seed: 7, now: T0 });
  const frame = sim.tick(T0 + 1000);
  return { model: makeModel(frame.queues.map((q) => ({ tp: q.throughput, color: '#3b82f6', state: idle })), { now: frame.asOf, frameAge: 0 }), now: frame.asOf };
}

test('drawChart never hands the canvas a NaN or Infinity', () => {
  const { model, now } = simModel();
  for (const hoverX of [null, 0, 200, 599]) {
    const ctx = fakeCtx();
    drawChart(ctx, 600, 140, model, { now, clockOffset: 0, yMax: 100, palette: PALETTE, hoverX });
    ctx.calls.forEach(({ name, args }) => args.forEach((arg) => {
      if (typeof arg === 'number') assert.ok(Number.isFinite(arg), `${name}(${args}) got ${arg}`);
    }));
  }
});

test('drawChart paints the line, the prefill strip and the dashed call line', () => {
  const { model, now } = simModel();
  const ctx = fakeCtx();
  drawChart(ctx, 600, 140, model, { now, clockOffset: 0, yMax: 100, palette: PALETTE });
  assert.ok(ctx.calls.filter((c) => c.name === 'fill').length >= 2, 'a filled area per layer');
  assert.ok(ctx.calls.some((c) => c.name === 'setLineDash' && c.args[0].length === 2), 'the dashed busy line');
  assert.ok(model.prefill.some((p) => p > 0.02), 'the fixture really has prefill in it');
  const floor = ctx.calls.filter((c) => c.name === 'fillRect' && c.args[3] === 3);
  assert.ok(floor.length > 0, 'a solid prefill strip along the floor');
});

test('drawChart reports what is under the cursor', () => {
  const { model, now } = simModel();
  const ctx = fakeCtx();
  const out = drawChart(ctx, 600, 140, model, { now, clockOffset: 0, yMax: 100, palette: PALETTE, hoverX: 300 });
  assert.ok(out.hover);
  assert.ok(out.hover.ago > 55 && out.hover.ago < 65, `the middle of a 2-minute window is ~60 s ago, got ${out.hover.ago}`);
  assert.ok(out.hover.rate >= 0);
  assert.equal(drawChart(fakeCtx(), 600, 140, model, { now, clockOffset: 0, yMax: 100, palette: PALETTE }).hover, null);
});

test('drawChart clears and returns for a null model or zero width', () => {
  const ctx = fakeCtx();
  assert.deepEqual(drawChart(ctx, 600, 140, null, { now: T0, yMax: 10, palette: PALETTE }), { hover: null });
  assert.equal(ctx.calls[0].name, 'clearRect');
  const { model, now } = simModel();
  assert.deepEqual(drawChart(fakeCtx(), 0, 140, model, { now, yMax: 10, palette: PALETTE }), { hover: null });
});

test('the picture glides: the same data drawn 250 ms later is shifted left by exactly that much', () => {
  const { model, now } = simModel();
  const lineStarts = (at) => {
    const ctx = fakeCtx();
    drawChart(ctx, 600, 140, model, { now: at, clockOffset: 0, yMax: 100, palette: PALETTE });
    return ctx.calls.filter((c) => c.name === 'moveTo').map((c) => c.args[0]);
  };
  const before = lineStarts(now + 100);
  const after = lineStarts(now + 350);
  const shift = 250 * (600 / (N * BM));
  assert.ok(before.some((x) => after.some((y) => Math.abs(x - y - shift) < 1e-6)), 'a point moved left by 250 ms worth of pixels');
});

// --- purity -------------------------------------------------------------------------

test('chart.js reads no clock and touches no DOM of its own: now is always passed in', () => {
  const src = readFileSync(new URL('../dashboard/chart.js', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*'))
    .join('\n');
  const forbidden = [
    [/^\s*import\s/m, 'import statement'],
    [/\brequire\s*\(/, 'require()'],
    [/\bdocument\b/, 'document'],
    [/\bfetch\s*\(/, 'fetch'],
    [/\bsetInterval\s*\(/, 'setInterval'],
    [/\bsetTimeout\s*\(/, 'setTimeout'],
    [/\brequestAnimationFrame\b/, 'requestAnimationFrame'],
    [/\bDate\.now\b/, 'Date.now (the caller supplies the clock)'],
    [/\bprocess\b/, 'process'],
  ];
  forbidden.forEach(([pattern, label]) => assert.ok(!pattern.test(src), `chart.js must not use ${label}`));
});

test('a stale frame keeps the tokens its open bucket already had instead of zeroing them', () => {
  const t = tp({ open: { tokens: 50, elapsedMs: 200 } });
  const s = buildSeries(t, { now: T0 + 2000, frameAge: HOLD_MS + 200, state: idle });
  const slot = s.rate.length - Math.round((s.endAt - T0) / BM); // the bucket that was open at T0, first of the zeros scrolled in
  assert.equal(s.rate[slot], 50 * (1000 / BM));
  assert.equal(s.live, null);
});

test('holdMs lets a slower feed (polling fallback) keep trusting a frame', () => {
  const t = tp({ tokens: new Array(N).fill(10), open: { tokens: 5, elapsedMs: 100 } });
  const stale = buildSeries(t, { now: T0 + 1500, frameAge: 1500, state: idle });
  assert.equal(stale.live, null, 'default hold: silence');
  const patient = buildSeries(t, { now: T0 + 1500, frameAge: 1500, state: idle, holdMs: 3000 });
  assert.notEqual(patient.live, null, 'patient hold: still the live estimate');
  assert.equal(patient.endAt, T0);
});

// --- axis ceiling easing -------------------------------------------------------------

/** Run the easing for `ms` of 33 ms frames with a constant target. */
function runCeiling(state, target, ms, t0 = 0) {
  let s = state;
  for (let t = 0; t < ms; t += 33) s = easeCeiling(s, target, 33, t0 + t);
  return s;
}

test('the ceiling grows fast: a new peak is fully on screen within about a second', () => {
  const s = runCeiling({ yMax: 50, lowSince: null }, 100, 1200);
  assert.ok(s.yMax > 95, `yMax ${s.yMax}`);
});

test('a peak scrolling off does not move the ceiling at all until the hold has passed', () => {
  const s = runCeiling({ yMax: 100, lowSince: null }, 50, CEIL_HOLD_MS - 100);
  assert.equal(s.yMax, 100);
});

test('after the hold the ceiling relaxes slowly: a halving takes well over ten seconds', () => {
  let s = runCeiling({ yMax: 100, lowSince: null }, 50, CEIL_HOLD_MS);
  const afterHold = runCeiling(s, 50, 5000, CEIL_HOLD_MS);
  assert.ok(afterHold.yMax > 70, `5 s into the fall: ${afterHold.yMax}`);
  const later = runCeiling(afterHold, 50, 10000, CEIL_HOLD_MS + 5000);
  assert.ok(later.yMax > 50 && later.yMax < afterHold.yMax, `monotone toward the target: ${later.yMax}`);
});

test('the fall is smooth: no frame changes the ceiling by more than 1%', () => {
  let s = { yMax: 100, lowSince: null };
  let t = 0;
  for (; t < CEIL_HOLD_MS; t += 33) s = easeCeiling(s, 20, 33, t);
  for (let i = 0; i < 900; i += 1, t += 33) {
    const next = easeCeiling(s, 20, 33, t);
    assert.ok(Math.abs(next.yMax / s.yMax - 1) < 0.01, `frame step ${next.yMax / s.yMax}`);
    s = next;
  }
});

test('the patience clock restarts when the data asks for room again', () => {
  let s = runCeiling({ yMax: 100, lowSince: null }, 50, CEIL_HOLD_MS - 500);
  s = runCeiling(s, 100, 66, CEIL_HOLD_MS - 500); // a new peak arrives
  assert.equal(s.lowSince, null);
  s = runCeiling(s, 50, CEIL_HOLD_MS - 500, CEIL_HOLD_MS); // the lull starts over
  assert.equal(s.yMax, 100);
});

test('the ceiling converges exactly onto the target and handles a cold start', () => {
  const s = runCeiling({ yMax: 10, lowSince: null }, 100, 8000);
  assert.equal(s.yMax, 100);
  assert.deepEqual(easeCeiling({ yMax: 0, lowSince: null }, 42, 33, 0), { yMax: 42, lowSince: null });
});

test('a cold view starts at the data\'s scale instead of sweeping up from 10', () => {
  assert.equal(easeCeiling({ yMax: null, lowSince: null }, 500, 33, 0).yMax, 500);
});

test('a big jump up clears within about two seconds', () => {
  const s = runCeiling({ yMax: 10, lowSince: null }, 1000, 2000);
  assert.ok(s.yMax > 900, `yMax ${s.yMax}`);
});

test('a wall-clock step backwards does not freeze the fall', () => {
  let s = easeCeiling({ yMax: 100, lowSince: null }, 50, 33, 3_600_000);
  s = runCeiling(s, 50, CEIL_HOLD_MS + 1000, 0); // clock jumped back an hour
  assert.ok(s.yMax < 100, `yMax ${s.yMax}`);
});

test('non-finite or non-positive targets leave the state alone', () => {
  const state = { yMax: 80, lowSince: null };
  for (const bad of [NaN, Infinity, 0, -5, undefined]) assert.deepEqual(easeCeiling(state, bad, 33, 0), state);
});

test('a target only a little below the ceiling never moves it (no breathing)', () => {
  const s = runCeiling({ yMax: 100, lowSince: null }, 100 * CEIL_SLACK, CEIL_HOLD_MS * 4);
  assert.equal(s.yMax, 100);
  assert.equal(s.lowSince, null);
});

test('repeated bursts do not make the axis breathe: after the first one it moves less than 10% per second', () => {
  // quiet for 60 s, then a 3 s burst at 60 tok/s every 20 s for ten minutes, on 33 ms frames
  const window = 120_000;
  const rateAt = (t) => (t >= 60_000 && (t - 60_000) % 20_000 < 3000 ? 60 : 0);
  const peaks = [];
  let s = { yMax: null, lowSince: null };
  let worst = 1;
  const trail = [];
  for (let t = 0; t < 660_000; t += 33) {
    peaks.push([t, rateAt(t)]);
    while (peaks[0][0] < t - window) peaks.shift();
    const peak = Math.max(...peaks.map(([, r]) => r));
    s = easeCeiling(s, niceCeil(Math.max(10, peak * 1.15)), 33, t);
    trail.push(s.yMax);
    if (trail.length > 30) trail.shift();
    if (t > 75_000) worst = Math.max(worst, Math.max(...trail) / Math.min(...trail));
  }
  assert.ok(worst < 1.1, `worst 1 s swing x${worst.toFixed(3)}`);
});

test('after a long lull the ceiling is still falling gently: a 10x drop is far from done after a minute', () => {
  const s = runCeiling({ yMax: 100, lowSince: null }, 10, 60_000);
  assert.ok(s.yMax > 12, `yMax ${s.yMax} after 60 s of silence`);
  assert.ok(s.yMax < 100, 'but it has started');
});

// --- per-request lines --------------------------------------------------------------------

/** A request series the way the daemon sends it: trimmed to its first..last token, with `from` its offset in the window. `fill` is [index, tokens] pairs. */
function req(id, fill, extra = {}) {
  if (fill.length === 0) return { id, label: null, live: false, open: 0, from: 0, tokens: [], ...extra };
  const idx = fill.map(([i]) => i);
  const from = Math.min(...idx);
  const tokens = new Array(Math.max(...idx) - from + 1).fill(0);
  fill.forEach(([i, n]) => { tokens[i - from] = n; });
  return { id, label: null, live: false, open: 0, from, tokens, ...extra };
}

test('buildSeries turns each request into tok/s on the same buckets as the queue', () => {
  const t = tp({ tokens: Object.assign(new Array(N).fill(0), { [N - 1]: 30 }), requests: [req('a', [[N - 1, 10]]), req('b', [[N - 1, 20]])] });
  const s = buildSeries(t, { now: T0 + 100, frameAge: 0, state: idle });
  assert.deepEqual(s.requests.map((r) => r.id), ['a', 'b']);
  assert.equal(s.requests[0].rate[N - 1], 20);
  assert.equal(s.requests[1].rate[N - 1], 40);
  assert.equal(s.rate[N - 1], 60, 'the requests sum to the queue');
});

test('a daemon that sends no per-request data still charts (no lines, no error)', () => {
  const s = buildSeries(tp(), { now: T0, frameAge: 0, state: idle });
  assert.deepEqual(s.requests, []);
  const model = makeModel([{ tp: tp(), color: '#3b82f6', state: idle }], { now: T0, frameAge: 0 });
  assert.deepEqual(model.requests, []);
  assert.deepEqual(buildSeries(tp({ requests: [null, { id: 3, tokens: [] }, { id: 'ok' }] }), { now: T0, frameAge: 0 }).requests, [], 'malformed entries are skipped');
});

test('the live edge of a live request eases like the queue\'s; a finished request gets none', () => {
  const t = tp({
    tokens: Object.assign(new Array(N).fill(0), { [N - 1]: 20 }),
    open: { tokens: 6, elapsedMs: 250 },
    requests: [req('run', [[N - 1, 20]], { live: true, open: 6 }), req('done', [[N - 1, 0], [N - 5, 3]], { live: false })],
  });
  const s = buildSeries(t, { now: T0 + 250, frameAge: 0, state: idle });
  const run = s.requests.find((r) => r.id === 'run');
  // 6 tokens so far + 20 tokens/bucket * the unseen half, over a 500 ms bucket
  assert.equal(run.liveRate, (6 + 20 * 0.5) * 2);
  assert.equal(s.requests.find((r) => r.id === 'done').liveRate, null);
});

test('a stale frame scrolls zeros into every request, keeping what its open bucket held', () => {
  const t = tp({ open: { tokens: 5, elapsedMs: 100 }, tokens: new Array(N).fill(0), requests: [req('a', [[N - 1, 4]], { live: true, open: 5 })] });
  const s = buildSeries(t, { now: T0 + 3 * BM, frameAge: 5000, state: { busy: true, prefilling: 0 } });
  const a = s.requests[0];
  assert.equal(a.rate.length, N);
  assert.deepEqual(a.rate.slice(-3), [10, 0, 0], 'the open bucket\'s tokens first, then silence');
  assert.equal(a.rate[N - 4], 8, 'and the history slid left by three');
  assert.equal(a.liveRate, null);
});

test('requests of a queue whose ring ends earlier are slid back with it', () => {
  const model = makeModel([
    { tp: tp({ endAt: T0, requests: [req('a', [[N - 1, 5]])] }), color: '#111', state: idle },
    { tp: tp({ endAt: T0 + 2 * BM }), color: '#222', state: idle },
  ], { now: T0 + 1000, frameAge: 0 });
  assert.deepEqual(model.requests, [], 'a stacked (all-queues) chart has no per-request lines');
  const single = makeModel([{ tp: tp({ endAt: T0, requests: [req('a', [[N - 1, 5]])] }), color: '#111', state: idle }], { now: T0 + 1000, frameAge: 0 });
  assert.equal(single.requests.length, 1);
});

test('a request is drawn from its first token to its last, and to the live edge while it runs', () => {
  const t = tp({
    open: { tokens: 3, elapsedMs: 250 },
    requests: [
      req('ended', [[100, 5], [101, 6], [105, 4]]),
      req('running', [[200, 4], [201, 4]], { live: true, open: 3 }),
    ],
  });
  const model = makeModel([{ tp: t, color: '#3b82f6', state: idle }], { now: T0 + 250, frameAge: 0 });
  const [ended, running] = model.requests;
  assert.deepEqual([ended.from, ended.to], [100, 105], 'a stall inside the span stays on the line as zeros');
  assert.equal(ended.liveValue, null);
  assert.deepEqual([running.from, running.to], [200, N - 1], 'a live request runs on to the edge, so a stall shows as a drop');
  assert.ok(running.liveValue > 0);
});

test('a request that has only just started has nothing complete yet: it is a dot at the live edge', () => {
  const t = tp({ open: { tokens: 3, elapsedMs: 250 }, requests: [req('new', [], { live: true, open: 3 })] });
  const [r] = makeModel([{ tp: t, color: '#3b82f6', state: idle }], { now: T0 + 250, frameAge: 0 }).requests;
  assert.ok(r.from > r.to, 'no complete bucket to draw');
  assert.ok(r.liveValue > 0);
});

test('request colours are stable while a request is in the window, and recycled when it leaves', () => {
  const colors = createRequestColors();
  colors.sync(['a', 'b']);
  const a = colors.get('a');
  const b = colors.get('b');
  assert.notEqual(a, b);
  colors.sync(['b', 'c', 'a']);
  assert.equal(colors.get('a'), a, 'a kept its colour');
  assert.equal(colors.get('b'), b);
  assert.notEqual(colors.get('c'), a);
  assert.notEqual(colors.get('c'), b);
  colors.sync(['c']);
  colors.sync(['c', 'd', 'e']);
  assert.ok(REQUEST_COLORS.includes(colors.get('d')));
  assert.equal(colors.get('gone'), null);
});

test('request colours skip the bold line\'s colour and never run out', () => {
  const colors = createRequestColors();
  const ids = Array.from({ length: REQUEST_COLORS.length + 5 }, (_, i) => `r${i}`);
  colors.sync(ids.slice(0, 3), REQUEST_COLORS[0]);
  ids.slice(0, 3).forEach((id) => assert.notEqual(colors.get(id), REQUEST_COLORS[0]));
  colors.sync(ids, REQUEST_COLORS[0]);
  ids.forEach((id) => assert.ok(REQUEST_COLORS.includes(colors.get(id)), `${id} has a colour even past the palette`));
  assert.ok(REQUEST_COLORS.every((c) => c.startsWith('#')) && new Set(REQUEST_COLORS).size === REQUEST_COLORS.length);
  assert.ok(!REQUEST_COLORS.includes('#f97316'), 'orange belongs to prefill');
});

test('makeModel gives each request the colour the allocator holds for it', () => {
  const requestColors = createRequestColors();
  const t = tp({ requests: [req('a', [[10, 1]]), req('b', [[10, 2]])] });
  const first = makeModel([{ tp: t, color: '#3b82f6', state: idle }], { now: T0, frameAge: 0, requestColors });
  const again = makeModel([{ tp: { ...t, requests: [t.requests[1]] }, color: '#3b82f6', state: idle }], { now: T0, frameAge: 0, requestColors });
  assert.equal(again.requests[0].color, first.requests[1].color, 'b keeps its colour when a leaves');
});

/** A fake canvas that also remembers the stroke colour each stroke() was made with. */
function colourCtx() {
  const ctx = fakeCtx();
  const strokes = [];
  const real = ctx.stroke;
  ctx.stroke = (...a) => { strokes.push({ style: ctx.strokeStyle, width: ctx.lineWidth }); real(...a); };
  ctx.strokes = strokes;
  return ctx;
}

test('drawChart strokes one thin line per request in that request\'s colour, and drops the faint aggregate', () => {
  const requestColors = createRequestColors();
  const t = tp({
    tokens: Object.assign(new Array(N).fill(0), { 100: 20, 101: 20, 102: 20 }),
    requests: [req('a', [[100, 10], [101, 10], [102, 10]]), req('b', [[100, 10], [101, 10], [102, 10]])],
  });
  const model = makeModel([{ tp: t, color: '#3b82f6', state: idle }], { now: T0, frameAge: 0, requestColors });
  const ctx = colourCtx();
  drawChart(ctx, 600, 140, model, { now: T0, clockOffset: 0, yMax: 100, palette: PALETTE });
  model.requests.forEach((r) => {
    assert.ok(ctx.strokes.some((s) => s.style === rgba(r.color, 0.8) && s.width === 1.4), `a line in ${r.color}`);
  });
  assert.ok(!ctx.strokes.some((s) => s.style === rgba('#3b82f6', 0.3)), 'the faint aggregate line is redundant once each request has its own');
  assert.ok(ctx.strokes.some((s) => s.style === '#3b82f6' && s.width === 1.8), 'the bold line is still there');
});

test('drawChart falls back to the faint aggregate line when the daemon sent no per-request data', () => {
  const t = tp({ tokens: Object.assign(new Array(N).fill(0), { 100: 20, 101: 20 }) });
  const model = makeModel([{ tp: t, color: '#3b82f6', state: idle }], { now: T0, frameAge: 0 });
  const ctx = colourCtx();
  drawChart(ctx, 600, 140, model, { now: T0, clockOffset: 0, yMax: 100, palette: PALETTE });
  assert.ok(ctx.strokes.some((s) => s.style === rgba('#3b82f6', 0.3)));
});

test('drawChart with request lines never hands the canvas a NaN, including a lone dot and a live edge', () => {
  const t = tp({
    open: { tokens: 4, elapsedMs: 200 },
    tokens: Object.assign(new Array(N).fill(0), { [N - 2]: 12, [N - 1]: 12 }),
    requests: [req('a', [[N - 2, 6], [N - 1, 6]], { live: true, open: 2 }), req('dot', [], { live: true, open: 2 })],
  });
  const model = makeModel([{ tp: t, color: '#3b82f6', state: { busy: true, prefilling: 0 } }], { now: T0 + 200, frameAge: 0, requestColors: createRequestColors() });
  for (const hoverX of [null, 300, 599]) {
    const ctx = fakeCtx();
    drawChart(ctx, 600, 140, model, { now: T0 + 200, clockOffset: 0, yMax: 60, palette: PALETTE, hoverX });
    ctx.calls.forEach(({ name, args }) => args.forEach((arg) => {
      if (typeof arg === 'number') assert.ok(Number.isFinite(arg), `${name}(${args}) got ${arg}`);
    }));
    assert.ok(ctx.calls.some((c) => c.name === 'arc' && c.args[2] === 1.6), 'the lone request is a dot');
  }
});

test('a daemon that sends full-window request series (no `from`) is understood too', () => {
  const full = new Array(N).fill(0);
  full[N - 1] = 10;
  const s = buildSeries(tp({ requests: [{ id: 'a', label: null, live: false, open: 0, tokens: full }] }), { now: T0, frameAge: 0 });
  assert.equal(s.requests[0].rate[N - 1], 20);
});

test('a trimmed series is placed at its offset, and one that overruns the window is clipped, not wrapped', () => {
  const s = buildSeries(tp({ requests: [req('a', [[10, 1], [12, 2]]), { id: 'b', label: null, live: false, open: 0, from: N - 2, tokens: [4, 5, 6, 7] }] }), { now: T0, frameAge: 0 });
  assert.deepEqual(s.requests[0].rate.slice(9, 14), [0, 2, 0, 4, 0]);
  assert.deepEqual(s.requests[1].rate.slice(-3), [0, 8, 10]);
  assert.equal(s.requests[1].rate.length, N);
});

test('hovering names who was producing tokens in that bucket, biggest first', () => {
  const t = tp({
    tokens: Object.assign(new Array(N).fill(0), { [N - 20]: 30 }),
    requests: [req('a', [[N - 20, 10]], { label: 'Fix the deploy script' }), req('b', [[N - 20, 20]], { label: 'set-title · Fix the deploy script' }), req('c', [[N - 40, 5]])],
  });
  const requestColors = createRequestColors();
  const model = makeModel([{ tp: t, color: '#3b82f6', state: idle }], { now: T0, frameAge: 0, requestColors });
  const px = 600 * (1 - 9750 / (N * BM)); // the middle of bucket N-20, which spans 10 s..9.5 s before the edge
  const out = drawChart(fakeCtx(), 600, 140, model, { now: T0, clockOffset: 0, yMax: 100, palette: PALETTE, hoverX: px });
  assert.ok(out.hover);
  assert.deepEqual(out.hover.requests.map((r) => [r.label, r.rate]), [['set-title · Fix the deploy script', 40], ['Fix the deploy script', 20]]);
  assert.ok(out.hover.requests.every((r) => REQUEST_COLORS.includes(r.color)));
  const none = drawChart(fakeCtx(), 600, 140, model, { now: T0, clockOffset: 0, yMax: 100, palette: PALETTE, hoverX: 10 });
  assert.deepEqual(none.hover.requests, []);
});

test('the hover tooltip never hands the canvas a NaN, with many requests in one bucket', () => {
  const requests = Array.from({ length: 9 }, (_, k) => req(`r${k}`, [[N - 20, k + 1]], { label: `request number ${k} with a rather long title that gets clipped` }));
  const model = makeModel([{ tp: tp({ requests }), color: '#3b82f6', state: idle }], { now: T0, frameAge: 0, requestColors: createRequestColors() });
  const px = 600 * (1 - 9750 / (N * BM)); // the middle of bucket N-20
  const ctx = fakeCtx();
  const out = drawChart(ctx, 600, 140, model, { now: T0, clockOffset: 0, yMax: 100, palette: PALETTE, hoverX: px });
  assert.equal(out.hover.requests.length, 9);
  ctx.calls.forEach(({ name, args }) => args.forEach((arg) => {
    if (typeof arg === 'number') assert.ok(Number.isFinite(arg), `${name}(${args}) got ${arg}`);
  }));
  assert.ok(ctx.calls.some((c) => c.name === 'fillText' && /^\+5 more$/.test(c.args[0])), 'the rest are summarised, not drawn');
});

test('with more requests than colours, the newest still get colours that differ from each other', () => {
  const colors = createRequestColors();
  const ids = Array.from({ length: 40 }, (_, i) => `r${i}`);
  colors.sync(ids);
  const newest = ids.slice(-REQUEST_COLORS.length).map((id) => colors.get(id));
  assert.equal(new Set(newest).size, REQUEST_COLORS.length, 'the last eight requests hold eight different colours');
  // and the spread is even: no colour is held by many more requests than another
  const held = new Map();
  ids.forEach((id) => held.set(colors.get(id), (held.get(colors.get(id)) ?? 0) + 1));
  assert.ok(Math.max(...held.values()) - Math.min(...held.values()) <= 1, JSON.stringify([...held]));
});

test('request colours are handed out in palette order at first, then recycled oldest first', () => {
  const colors = createRequestColors();
  colors.sync(['a', 'b', 'c']);
  assert.deepEqual(['a', 'b', 'c'].map((id) => colors.get(id)), REQUEST_COLORS.slice(0, 3));
  colors.sync(['b', 'c']); // a leaves: its colour is free again, but it was handed out longest ago of the free ones only after the unused ones
  colors.sync(['b', 'c', 'd']);
  assert.equal(colors.get('d'), REQUEST_COLORS[3], 'an untouched colour comes before a recycled one');
});

test('requests running together never share a colour, however many have come and gone', () => {
  const colors = createRequestColors();
  const finished = Array.from({ length: 30 }, (_, i) => `done${i}`);
  // two requests are live at the end; the finished ones before them held every colour several times
  const ids = [...finished, 'liveA', 'liveB', 'liveC'];
  colors.sync(ids, null, ['liveA', 'liveB', 'liveC']);
  const live = ['liveA', 'liveB', 'liveC'].map((id) => colors.get(id));
  assert.equal(new Set(live).size, 3, JSON.stringify(live));
  // and the next one that starts while those three run differs from all three
  colors.sync([...ids, 'liveD'], null, ['liveA', 'liveB', 'liveC', 'liveD']);
  assert.ok(!live.includes(colors.get('liveD')));
});

test('with every colour taken by live requests the allocator still answers', () => {
  const colors = createRequestColors();
  const ids = Array.from({ length: REQUEST_COLORS.length + 2 }, (_, i) => `r${i}`);
  colors.sync(ids, null, ids);
  ids.forEach((id) => assert.ok(REQUEST_COLORS.includes(colors.get(id))));
});

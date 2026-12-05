/* test/chart.test.js — the tok/s chart's data model and renderer.
 *
 * The data half is pure and is tested exactly. The drawing half is smoke-tested
 * against a recording fake canvas: not "does it look right" (that is for eyes) but
 * "does it ever hand the canvas a NaN, and does it draw the things it promises".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ema, niceCeil, easeCeiling, CEIL_HOLD_MS, CEIL_SLACK, buildSeries, makeModel, drawChart, rgba, HOLD_MS } from '../dashboard/chart.js';
import { createSimulator } from '../dashboard/sim.js';

const T0 = 1_700_000_000_000;
const BM = 500;
const N = 240;

/** A throughput object the way the daemon sends it. */
function tp({ endAt = T0, tokens = new Array(N).fill(0), busy = new Array(N).fill(0), prefill = new Array(N).fill(0), open = { tokens: 0, elapsedMs: 0 } } = {}) {
  return { bucketMs: BM, endAt, tokens, busy, prefill, open, total: 0 };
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

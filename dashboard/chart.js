/* dashboard/chart.js — the tok/s throughput chart.
 *
 * Two halves, deliberately separated:
 *
 *  1. Pure data (`buildSeries`, `makeModel`, `ema`, `niceCeil`): turn a frame's
 *     `queue.throughput` ring into time-aligned, smoothed series. No DOM, no
 *     clock of its own — "now" is always passed in — so it runs under
 *     `node --test` (test/chart.test.js) exactly as it does in the browser.
 *
 *  2. Drawing (`drawChart`): paints a model onto a 2D canvas context. It owns no
 *     timers either; dashboard/app.js runs the animation loop and calls it every
 *     frame with the current time, which is what makes the plot glide: every
 *     x position is a pure function of wall-clock time, so between two frames from
 *     the daemon the whole picture simply slides left.
 *
 * What the picture says (the point of the chart):
 *   - the bold filled line is overall throughput, tokens/sec — "are we humming along?"
 *     (an exponential moving average of the queue's 500 ms buckets, not a running mean)
 *   - behind it, one thin line per concurrent request in its own colour: that
 *     request's raw 500 ms rate, drawn only while it was producing. Their sum is
 *     the queue's raw rate, so you can see which request is eating the GPU.
 *   - hatched orange bands (and a solid strip along the floor) mark PREFILL: time a
 *     call spent chewing its prompt before the first token came back
 *   - the dashed step line is call / no call, kept from the old busy graph
 *
 * In the browser this file is a module script and publishes `window.TAN_CHART`
 * for the classic-script app.js (same pattern as sim.js).
 */

/** How long a frame is trusted to be current. Past this with no new frame, the daemon had nothing to say: tokens would have produced one. */
export const HOLD_MS = 1000;
/** Smoothing time constant for the bold line. The raw 500 ms buckets stay visible, faint. */
export const SMOOTH_MS = 1500;

// --- per-request colours --------------------------------------------------------

/**
 * Colours for the per-request lines. None is orange (that is prefill's), and they
 * are handed out in an order that keeps the first few (the usual concurrency) as far
 * apart as the wheel allows: purple, teal, pink, amber, then the harder-to-tell-apart
 * red, green, slate and indigo.
 */
export const REQUEST_COLORS = ['#a855f7', '#14b8a6', '#ec4899', '#eab308', '#ef4444', '#22c55e', '#64748b', '#4f46e5'];

/**
 * Hands out a colour per request id and keeps it for as long as the request is in
 * the window, so a line never changes colour as the chart scrolls. A new request
 * gets, in this order of preference: a colour no LIVE request holds (requests
 * running together must look different), then the colour fewest requests in the
 * window hold, then the one handed out longest ago. With more requests in two
 * minutes than colours (an agent's housekeeping calls make that normal) the newest
 * still differ from each other. Stateful on purpose (one per chart); `avoid` keeps
 * a request off the colour of the bold line.
 */
export function createRequestColors(palette = REQUEST_COLORS) {
  const byId = new Map();
  const handedOut = new Map(); // colour -> when it was last given to a request (a counter)
  let clock = 0;
  return {
    /** Make the assignments cover exactly `ids` (oldest first); `live` are the ids still running. Read with `get`. */
    sync(ids, avoid = null, live = []) {
      const keep = new Set(ids);
      for (const id of [...byId.keys()]) if (!keep.has(id)) byId.delete(id);
      const running = new Set(live);
      const usable = palette.filter((color) => color !== avoid);
      const pool = usable.length > 0 ? usable : palette;
      for (const id of ids) {
        if (byId.has(id)) continue;
        const holders = new Map(pool.map((color) => [color, 0]));
        const busy = new Set();
        for (const [other, color] of byId) {
          if (holders.has(color)) holders.set(color, holders.get(color) + 1);
          if (running.has(other)) busy.add(color);
        }
        const free = pool.filter((color) => !busy.has(color));
        const candidates = free.length > 0 ? free : pool;
        let best = candidates[0];
        for (const color of candidates) {
          const better = holders.get(color) - holders.get(best) || (handedOut.get(color) ?? -1) - (handedOut.get(best) ?? -1);
          if (better < 0) best = color;
        }
        byId.set(id, best);
        handedOut.set(best, (clock += 1));
      }
    },
    get(id) {
      return byId.get(id) ?? null;
    },
  };
}

// --- pure data ------------------------------------------------------------------

/** Causal exponential moving average: a point never depends on the future. */
export function ema(values, bucketMs, tauMs = SMOOTH_MS) {
  const alpha = 1 - Math.exp(-bucketMs / tauMs);
  const out = new Array(values.length);
  let prev = values.length > 0 ? values[0] : 0;
  for (let i = 0; i < values.length; i += 1) {
    prev += alpha * (values[i] - prev);
    out[i] = prev;
  }
  return out;
}

// Round ceilings, fine enough that neighbouring steps are at most 1.5x apart: with
// 1/2/2.5/5/10 the target lurched 2-2.5x every time the peak crossed a boundary.
const NICE_STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/** The next "nice" axis ceiling at or above `value` (NICE_STEPS × 10^k). */
export function niceCeil(value) {
  if (!(value > 0)) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = Math.pow(10, exp);
  const frac = value / base;
  const step = NICE_STEPS.find((n) => frac <= n * (1 + 1e-9)) ?? 10;
  return step * base;
}

// Axis-ceiling easing. The ceiling follows the biggest value in the window, so
// when a tall peak scrolls off the left edge the target halves in one step and
// the whole line would visibly inflate. Growing must be quick (never clip a live
// peak for long); shrinking must be slow and patient.
export const CEIL_RISE_MS = 250; // time constant when the ceiling has to go up
export const CEIL_HOLD_MS = 15000; // a lower ceiling must stay wanted this long before it starts to relax
export const CEIL_FALL_MS = 40000; // time constant while relaxing
export const CEIL_SLACK = 0.75; // a target within this fraction of the ceiling is not worth moving for

/**
 * Ease an axis ceiling toward `target`. Pure: pass the previous state back in.
 * Moves in log space, so a halving looks as fast as a doubling and the line's
 * apparent size changes at a steady rate.
 *
 * @param {{yMax:number, lowSince:number|null}} state
 * @param {number} target  the ceiling the data currently asks for
 * @param {number} dtMs    time since the last call
 * @param {number} nowMs   any monotonic clock (used only for the hold)
 * @returns {{yMax:number, lowSince:number|null}}
 */
export function easeCeiling(state, target, dtMs, nowMs) {
  let { yMax, lowSince } = state;
  if (!(target > 0) || !Number.isFinite(target)) return state; // never let a bad reading poison the axis
  if (!(yMax > 0)) return { yMax: target, lowSince: null }; // cold start: begin at the right scale, not at 10
  if (lowSince !== null && nowMs < lowSince) lowSince = nowMs; // the clock stepped back: restart the hold
  const dt = Math.max(1, dtMs);
  let tau;
  if (target >= yMax) {
    lowSince = null; // the data wants as much or more room again: restart the patience clock
    tau = CEIL_RISE_MS;
  } else {
    // Slightly lower is not a reason to move: it would only make the line breathe.
    if (target >= yMax * CEIL_SLACK) return { yMax, lowSince: null };
    if (lowSince === null) lowSince = nowMs;
    if (nowMs - lowSince < CEIL_HOLD_MS) return { yMax, lowSince };
    tau = CEIL_FALL_MS;
  }
  const next = Math.exp(Math.log(yMax) + (Math.log(target) - Math.log(yMax)) * (1 - Math.exp(-dt / tau)));
  if (Math.abs(Math.log(next / target)) < 0.002) return { yMax: target, lowSince };
  return { yMax: next, lowSince };
}

/**
 * One queue's `throughput` ring -> aligned arrays, newest last, plus the live edge.
 *
 * @param {object} tp        queue.throughput from a frame
 * @param {object} view
 * @param {number} view.now        current time in the DAEMON's clock (ms)
 * @param {number} [view.frameAge] ms since the frame this came from arrived
 * @param {number} [view.holdMs] how long a silent frame is trusted before zeros scroll in (default HOLD_MS)
 * @param {{busy:boolean, prefilling:number}} [view.state] what the queue looks like right now
 */
export function buildSeries(tp, { now, frameAge = 0, state = { busy: false, prefilling: 0 }, holdMs = HOLD_MS }) {
  const bm = tp.bucketMs;
  const perSec = 1000 / bm;
  const count = tp.tokens.length;
  let rate = tp.tokens.map((n) => n * perSec);
  let busy = tp.busy.slice();
  let prefill = tp.prefill.slice();
  let endAt = tp.endAt;
  let live = null; // {at, rate}: the open bucket's running estimate, drawn at the edge
  // One series per request the daemon told us about (absent from an older daemon: no lines, no harm).
  // The daemon sends each trimmed to the stretch that has tokens (`from` = its first bucket in the window).
  const requests = (Array.isArray(tp.requests) ? tp.requests : [])
    .filter((r) => r && typeof r.id === 'string' && Array.isArray(r.tokens))
    .map((r) => {
      const own = new Array(count).fill(0);
      const from = Number.isInteger(r.from) && r.from >= 0 ? r.from : 0;
      r.tokens.forEach((n, k) => { if (from + k < count) own[from + k] = n * perSec; });
      return { id: r.id, label: typeof r.label === 'string' ? r.label : null, live: r.live === true, open: r.open ?? 0, rate: own, liveRate: null };
    });

  const targetEnd = Math.floor(now / bm) * bm;
  if (frameAge >= holdMs && targetEnd > endAt) {
    // The frame is old and the daemon said nothing since: no tokens have flowed
    // (a token report forces a frame within ~0.5 s). Scroll zeros in, carrying the
    // state the frame described — a call still held stays "busy".
    const add = Math.min(Math.round((targetEnd - endAt) / bm), count);
    // The bucket that was open when the frame was cut keeps the tokens it had.
    const carried = (tp.open?.tokens ?? 0) * perSec;
    for (let i = 0; i < add; i += 1) {
      rate.push(i === 0 ? carried : 0);
      busy.push(state.busy ? 1 : 0);
      prefill.push(state.prefilling || 0);
      for (const r of requests) r.rate.push(i === 0 ? r.open * perSec : 0);
    }
    for (const r of requests) r.rate = r.rate.slice(add);
    rate = rate.slice(add);
    busy = busy.slice(add);
    prefill = prefill.slice(add);
    endAt = targetEnd;
  } else if (frameAge < holdMs && tp.open && count > 0) {
    // The bucket still filling: what it has so far, plus the previous rate for the
    // part not yet seen, so the edge eases instead of lurching on a partial count.
    const elapsed = Math.min(bm, Math.max(0, tp.open.elapsedMs));
    const projected = tp.open.tokens + (tp.tokens[count - 1] * (bm - elapsed)) / bm; // tokens this bucket would hold
    live = { at: tp.endAt + elapsed, rate: projected * perSec };
    // the same estimate per request (`rate` is already tok/s, `open` is tokens)
    for (const r of requests) {
      if (r.live) r.liveRate = r.open * perSec + (r.rate[count - 1] * (bm - elapsed)) / bm;
    }
  }
  return { bucketMs: bm, endAt, rate, busy, prefill, live, requests };
}

function shiftTo(series, endAt) {
  // Align a series to a later (or earlier) end by dropping/zero-padding buckets.
  const delta = Math.round((endAt - series.endAt) / series.bucketMs);
  if (delta === 0) return series;
  const n = series.rate.length;
  const fix = (arr, fill) => {
    if (delta > 0) return arr.slice(Math.min(delta, n)).concat(new Array(Math.min(delta, n)).fill(fill));
    const pad = Math.min(-delta, n);
    return new Array(pad).fill(fill).concat(arr.slice(0, n - pad));
  };
  return {
    ...series,
    endAt,
    rate: fix(series.rate, 0),
    busy: fix(series.busy, 0),
    prefill: fix(series.prefill, 0),
    requests: series.requests.map((r) => ({ ...r, rate: fix(r.rate, 0) })),
  };
}

/**
 * The per-request lines of one queue. A request is drawn from its first token to
 * its last (a stall in between is a real zero and stays on the line), and on to
 * the live edge while it still holds its slot, so a stuck request visibly drops
 * to zero instead of just ending.
 */
function requestLines(s, layerColor, colors, n) {
  const withData = s.requests.filter((r) => r.rate.some((v) => v > 0) || r.liveRate !== null);
  // every id the daemon sent, not just the drawable ones: the dashboard syncs the same set when a frame
  // arrives, so the two never disagree about who holds which colour
  if (colors) colors.sync(s.requests.map((r) => r.id), layerColor, s.requests.filter((r) => r.live).map((r) => r.id));
  return withData.map((r, i) => {
    let from = r.rate.findIndex((v) => v > 0);
    let to = r.rate.length - 1 - [...r.rate].reverse().findIndex((v) => v > 0);
    if (from === -1) { from = n; to = n - 1; } // nothing complete yet: only the live edge
    if (r.live) to = n - 1;
    return {
      id: r.id,
      label: r.label,
      live: r.live,
      color: colors?.get(r.id) ?? REQUEST_COLORS[i % REQUEST_COLORS.length],
      raw: r.rate,
      from,
      to,
      liveValue: r.live ? r.liveRate : null,
    };
  });
}

/**
 * Build a drawable model from one or more queues.
 * One entry draws a single line (and, behind it, one line per request); several
 * stack (the "all queues" chart, which has no per-request lines: they would only
 * be noise at that scale).
 *
 * @param {Array<{tp: object, color: string, state?: object}>} entries
 * @param {{now:number, frameAge?:number, requestColors?: {sync:Function, get:Function}}} view
 *   requestColors: a createRequestColors() kept by the caller, so a request keeps its colour
 */
export function makeModel(entries, view) {
  const series = entries
    .filter((entry) => entry.tp && Array.isArray(entry.tp.tokens))
    .map((entry) => ({ entry, s: buildSeries(entry.tp, { ...view, state: entry.state }) }));
  if (series.length === 0) return null;
  const bm = series[0].s.bucketMs;
  const endAt = Math.max(...series.map(({ s }) => s.endAt));
  const aligned = series.map(({ entry, s }) => ({ entry, s: shiftTo(s, endAt) }));
  const n = aligned[0].s.rate.length;

  const layers = aligned.map(({ entry, s }) => ({
    color: entry.color,
    raw: s.rate,
    smooth: ema(s.rate, bm),
  }));
  const maxOf = (pick) => Array.from({ length: n }, (_, i) => Math.max(...aligned.map(({ s }) => pick(s)[i] ?? 0)));

  let liveAt = null;
  let liveValues = null;
  if (aligned.every(({ s }) => s.live !== null)) {
    liveAt = Math.max(...aligned.map(({ s }) => s.live.at));
    // continue each layer's smoothed line to its live estimate
    liveValues = aligned.map(({ s }, i) => {
      const last = layers[i].smooth[n - 1] ?? 0;
      const alpha = 1 - Math.exp(-bm / SMOOTH_MS);
      return last + alpha * (s.live.rate - last);
    });
  }

  const requests = aligned.length === 1 ? requestLines(aligned[0].s, aligned[0].entry.color, view.requestColors, n) : [];

  const totalSmooth = Array.from({ length: n }, (_, i) => layers.reduce((sum, layer) => sum + layer.smooth[i], 0));
  const totalLive = liveValues === null ? null : liveValues.reduce((a, b) => a + b, 0);
  const peak = Math.max(0, ...totalSmooth, totalLive ?? 0);
  return {
    bucketMs: bm,
    endAt,
    count: n,
    layers,
    requests,
    prefill: maxOf((s) => s.prefill),
    busy: maxOf((s) => s.busy),
    liveAt,
    liveValues,
    stats: {
      now: totalLive ?? (n > 0 ? totalSmooth[n - 1] : 0),
      peak,
      // nothing to show: no tokens anywhere in the window and nothing prefilling
      idle: !layers.some((layer) => layer.raw.some((v) => v > 0)) && !maxOf((s) => s.prefill).some((p) => p > 0),
    },
  };
}

// --- drawing --------------------------------------------------------------------

/** '#rrggbb' / '#rgb' + alpha -> 'rgba(...)'. Anything else is returned untouched. */
export function rgba(color, alpha) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color).trim());
  if (!m) return color;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  const n = parseInt(hex, 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

const pad2 = (n) => String(n).padStart(2, '0');
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Paint `model` onto `ctx` (a 2D context already scaled to CSS pixels).
 *
 * @param {object} ctx
 * @param {number} W   css width
 * @param {number} H   css height (including the time-label strip)
 * @param {object|null} model   from makeModel
 * @param {object} view
 * @param {number} view.now      current time in the daemon's clock
 * @param {number} view.clockOffset  ms to add to daemon time to get the viewer's wall clock (for labels)
 * @param {number} view.yMax     axis ceiling for this frame (the caller eases it)
 * @param {object} view.palette  { text, grid, bg, busy, prefill }
 * @param {number|null} [view.hoverX]
 * @param {number} [view.windowMs]
 * @returns {{hover: null|{ago:number, rate:number, prefill:number, busy:number}}}
 */
export function drawChart(ctx, W, H, model, view) {
  const { now, clockOffset = 0, yMax, palette, hoverX = null } = view;
  const LABEL_H = 14;
  const plotH = Math.max(10, H - LABEL_H);
  ctx.clearRect(0, 0, W, H);
  if (model === null || !(W > 0)) return { hover: null };

  const windowMs = view.windowMs ?? model.count * model.bucketMs;
  const pxPerMs = W / windowMs;
  const tx = (t) => W - (now - t) * pxPerMs;
  const ty = (v) => plotH - 2 - Math.min(1, Math.max(0, v / yMax)) * (plotH - 6);
  const bm = model.bucketMs;
  const bucketStart = (i) => model.endAt - (model.count - i) * bm;

  ctx.save();
  ctx.font = '500 9px ui-monospace, monospace';
  ctx.textBaseline = 'alphabetic';

  // grid: horizontal at 0 / half / max, vertical every 10 s of wall-clock (scrolls with the data)
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgba(palette.grid, 0.9);
  ctx.beginPath();
  [0, 0.5, 1].forEach((f) => {
    const y = Math.round(ty(yMax * f)) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
  });
  ctx.stroke();
  const firstTick = Math.ceil((now - windowMs) / 10000) * 10000;
  ctx.beginPath();
  for (let t = firstTick; t <= now; t += 10000) {
    const x = Math.round(tx(t)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, plotH);
  }
  ctx.strokeStyle = rgba(palette.grid, 0.45);
  ctx.stroke();

  // prefill bands: hatched, with a solid strip on the floor so a thin one still reads
  const runs = [];
  for (let i = 0; i < model.count; i += 1) {
    if (!(model.prefill[i] > 0.02)) continue;
    const last = runs[runs.length - 1];
    if (last && last.to === i) {
      last.to = i + 1;
      last.level = Math.max(last.level, model.prefill[i]);
    } else {
      runs.push({ from: i, to: i + 1, level: model.prefill[i] });
    }
  }
  const phase = (((now * pxPerMs) % 7) + 7) % 7;
  runs.forEach((run) => {
    const x0 = tx(bucketStart(run.from));
    const x1 = tx(bucketStart(run.to));
    if (x1 < 0 || x0 > W) return;
    const w = Math.max(1, x1 - x0);
    const strength = Math.min(1, 0.45 + run.level * 0.4);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, w, plotH);
    ctx.clip();
    ctx.fillStyle = rgba(palette.prefill, 0.1 * strength);
    ctx.fillRect(x0, 0, w, plotH);
    ctx.strokeStyle = rgba(palette.prefill, 0.34 * strength);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = x0 - plotH - phase; x < x1 + 7; x += 7) {
      ctx.moveTo(x, plotH);
      ctx.lineTo(x + plotH, 0);
    }
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = rgba(palette.prefill, 0.95);
    ctx.fillRect(x0, plotH - 3, w, 3);
  });

  // throughput: stacked filled lines, cumulative from the first layer up
  const n = model.count;
  const cumulative = model.layers.map(() => new Array(n).fill(0));
  model.layers.forEach((layer, li) => {
    for (let i = 0; i < n; i += 1) cumulative[li][i] = (li > 0 ? cumulative[li - 1][i] : 0) + layer.smooth[i];
  });
  const liveCum = model.liveValues === null ? null : model.liveValues.map((_, li) => model.liveValues.slice(0, li + 1).reduce((a, b) => a + b, 0));
  const xOf = (i) => tx(bucketStart(i) + bm / 2);
  const xLive = model.liveAt === null ? null : tx(model.liveAt);

  model.layers.forEach((layer, li) => {
    const upper = [];
    const lower = [];
    for (let i = 0; i < n; i += 1) {
      const x = xOf(i);
      if (x < -bm * pxPerMs * 2) continue;
      upper.push([x, ty(cumulative[li][i])]);
      lower.push([x, ty(li > 0 ? cumulative[li - 1][i] : 0)]);
    }
    if (liveCum !== null) {
      upper.push([xLive, ty(liveCum[li])]);
      lower.push([xLive, ty(li > 0 ? liveCum[li - 1] : 0)]);
    }
    if (upper.length < 2) return;
    const lastX = Math.max(W, upper[upper.length - 1][0]);
    // area
    const grad = ctx.createLinearGradient(0, 0, 0, plotH);
    grad.addColorStop(0, rgba(layer.color, model.layers.length > 1 ? 0.5 : 0.34));
    grad.addColorStop(1, rgba(layer.color, model.layers.length > 1 ? 0.14 : 0.03));
    ctx.beginPath();
    upper.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    if (lastX > upper[upper.length - 1][0]) ctx.lineTo(lastX, upper[upper.length - 1][1]);
    const tail = lower.slice().reverse();
    if (lastX > lower[lower.length - 1][0]) ctx.lineTo(lastX, lower[lower.length - 1][1]);
    tail.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    // One thin line per request, behind the bold one: each request's own raw 500 ms
    // rate, from its first token to its last (and to the live edge while it runs).
    if (model.layers.length === 1 && model.requests.length > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      model.requests.forEach((req) => {
        const pts = [];
        for (let i = Math.max(0, req.from); i <= req.to && i < n; i += 1) {
          const x = xOf(i);
          if (x < -10) continue;
          pts.push([x, ty(req.raw[i])]);
        }
        if (req.liveValue !== null && xLive !== null) pts.push([xLive, ty(req.liveValue)]);
        if (pts.length === 0) return;
        ctx.strokeStyle = rgba(req.color, 0.8);
        ctx.fillStyle = rgba(req.color, 0.8);
        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(pts[0][0], pts[0][1], 1.6, 0, Math.PI * 2);
          ctx.fill();
          return;
        }
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        pts.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.stroke();
      });
      ctx.restore();
    } else if (model.layers.length === 1) {
      // an older daemon sends no per-request data: the queue's raw 500 ms rate, faint

      ctx.beginPath();
      let started = false;
      for (let i = 0; i < n; i += 1) {
        const x = xOf(i);
        if (x < -10) continue;
        const y = ty(layer.raw[i]);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = rgba(layer.color, 0.3);
      ctx.lineWidth = 1;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
    // bold smoothed line
    ctx.beginPath();
    upper.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    if (lastX > upper[upper.length - 1][0]) ctx.lineTo(lastX, upper[upper.length - 1][1]);
    ctx.strokeStyle = layer.color;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  });

  // call / no call: dashed step line (full-height range, like the busy graph it replaces)
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = rgba(palette.busy, 0.7);
  ctx.beginPath();
  let drawn = false;
  const levelY = (b) => plotH - 4 - b * (plotH - 8);
  for (let i = 0; i < n; i += 1) {
    const xa = tx(bucketStart(i));
    const xb = tx(bucketStart(i) + bm);
    if (xb < 0) continue;
    const y = levelY(model.busy[i]);
    if (!drawn) { ctx.moveTo(xa, y); drawn = true; } else ctx.lineTo(xa, y);
    ctx.lineTo(xb, y);
  }
  if (drawn) {
    const lastY = levelY(model.busy[n - 1]);
    const edge = xLive === null ? tx(model.endAt) : xLive;
    ctx.lineTo(Math.max(edge, W), lastY);
  }
  ctx.stroke();
  ctx.restore();

  // fade the left edge so history emerges rather than being cut off
  const fade = ctx.createLinearGradient(0, 0, 28, 0);
  fade.addColorStop(0, rgba(palette.bg, 1));
  fade.addColorStop(1, rgba(palette.bg, 0));
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, 28, plotH);

  // y labels (inside, top-left of each gridline) and clock labels along the floor
  ctx.fillStyle = palette.text;
  ctx.textAlign = 'left';
  const fmtAxis = (v) => (v >= 100 ? String(Math.round(v)) : v >= 10 ? String(Math.round(v * 10) / 10) : String(Math.round(v * 100) / 100));
  ctx.fillText(fmtAxis(yMax), 3, 10);
  ctx.fillText(fmtAxis(yMax / 2), 3, ty(yMax / 2) - 3);
  ctx.textAlign = 'center';
  for (let t = Math.ceil((now - windowMs) / 30000) * 30000; t <= now; t += 30000) {
    const x = tx(t);
    if (x < 22 || x > W - 22) continue;
    const d = new Date(t + clockOffset);
    ctx.fillText(`${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`, x, H - 3);
  }

  // the live dot, pulsing while tokens are flowing
  const lastLayer = model.layers.length - 1;
  const dotX = xLive === null ? tx(model.endAt - bm / 2) : xLive;
  const dotV = liveCum !== null ? liveCum[lastLayer] : cumulative[lastLayer][n - 1];
  if (dotX > 0 && dotX <= W + 2) {
    const flowing = dotV > 0.5;
    ctx.fillStyle = rgba(model.layers[lastLayer].color, flowing ? 0.25 + 0.2 * Math.sin(now / 160) : 0.12);
    ctx.beginPath();
    ctx.arc(Math.min(dotX, W - 1), ty(dotV), flowing ? 6.5 : 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = model.layers[lastLayer].color;
    ctx.beginPath();
    ctx.arc(Math.min(dotX, W - 1), ty(dotV), 2.6, 0, Math.PI * 2);
    ctx.fill();
  }

  // hover: a crosshair and the numbers behind it
  let hover = null;
  if (hoverX !== null && hoverX >= 0 && hoverX <= W) {
    const t = now - (W - hoverX) / pxPerMs;
    const i = Math.min(n - 1, Math.max(0, Math.floor((t - bucketStart(0)) / bm)));
    if (t >= bucketStart(0) && t <= model.endAt + bm) {
      const total = model.layers.reduce((sum, layer) => sum + layer.raw[i], 0);
      // who was producing tokens in this bucket, biggest first (a finished request is still identifiable here)
      const here = model.requests
        .filter((req) => i >= req.from && i <= req.to && req.raw[i] > 0)
        .map((req) => ({ id: req.id, label: req.label, color: req.color, rate: req.raw[i] }))
        .sort((a, b) => b.rate - a.rate);
      hover = { ago: (now - t) / 1000, rate: total, prefill: model.prefill[i], busy: model.busy[i], requests: here };
      ctx.strokeStyle = rgba(palette.text, 0.55);
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(Math.round(hoverX) + 0.5, 0);
      ctx.lineTo(Math.round(hoverX) + 0.5, plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      const label = `${Math.round(total)} tok/s · −${hover.ago.toFixed(1)}s${hover.prefill > 0.02 ? ' · prefill' : ''}`;
      const ROW_H = 12;
      const shownRows = here.slice(0, 4);
      const rowText = (row) => `${Math.round(row.rate)}  ${clip(row.label || 'request', 30)}`;
      let w = ctx.measureText(label).width + 10;
      shownRows.forEach((row) => { w = Math.max(w, ctx.measureText(rowText(row)).width + 26); });
      const extra = here.length - shownRows.length;
      const h = 15 + shownRows.length * ROW_H + (extra > 0 ? ROW_H : 0);
      const bx = Math.min(W - w - 2, Math.max(2, hoverX - w / 2));
      ctx.fillStyle = rgba(palette.bg, 0.94);
      ctx.fillRect(bx, 2, w, h);
      ctx.strokeStyle = rgba(palette.grid, 1);
      ctx.strokeRect(bx + 0.5, 2.5, w - 1, h - 1);
      ctx.fillStyle = palette.text;
      ctx.textAlign = 'left';
      ctx.fillText(label, bx + 5, 12.5);
      shownRows.forEach((row, k) => {
        const y = 12.5 + (k + 1) * ROW_H;
        ctx.fillStyle = row.color;
        ctx.fillRect(bx + 5, y - 4, 10, 2);
        ctx.fillStyle = palette.text;
        ctx.fillText(rowText(row), bx + 19, y);
      });
      if (extra > 0) ctx.fillText(`+${extra} more`, bx + 19, 12.5 + (shownRows.length + 1) * ROW_H);
    }
  }
  ctx.restore();
  return { hover };
}

// Browser surface: dashboard/index.html loads this as a module script and the
// classic-script app.js reaches it through window.TAN_CHART.
if (typeof window !== 'undefined') {
  window.TAN_CHART = { buildSeries, makeModel, drawChart, ema, niceCeil, easeCeiling, rgba, createRequestColors, REQUEST_COLORS, HOLD_MS, SMOOTH_MS };
}

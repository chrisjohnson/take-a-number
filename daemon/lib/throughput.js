// Per-queue throughput history: a fixed ring of fine-grained time buckets that
// records, for each bucket, how many generated tokens landed in it, how much of
// it had a call running, and how much of it had a call still prefilling.
//
// Like the rest of the state machine it owns no timers. The ring only advances
// when something touches it (a state change, a progress report, a snapshot), and
// it attributes the elapsed interval to the buckets it spans using the state that
// held *during* that interval — so "busy" and "prefill" are exact time-weighted
// fractions, not samples.
//
// Buckets are aligned to the wall clock (bucket number = floor(t / bucketMs)), so
// every queue — and every dashboard — slices time identically and can sum or
// overlay series without resampling.

export const BUCKET_MS = 500;
export const BUCKETS = 240; // 2 minutes of history at 500 ms
// Requests whose own token series the ring keeps. A queue runs a handful of calls
// at once, but an agent harness also fires short housekeeping calls, so a busy
// two minutes holds dozens of requests. Each series is ~2 KB, and the wire only
// carries the stretch of it that has tokens; this just bounds a pathological burst
// (the series quiet the longest is dropped).
export const MAX_REQUEST_SERIES = 64;
const LABEL_MAX = 80;

const round2 = (value) => Math.round(value * 100) / 100;

export class ThroughputRing {
  /**
   * @param {object} [options]
   * @param {number} [options.bucketMs]
   * @param {number} [options.buckets] complete buckets reported in a snapshot
   */
  constructor({ bucketMs = BUCKET_MS, buckets = BUCKETS } = {}) {
    this.bucketMs = bucketMs;
    this.buckets = buckets;
    // One extra slot for the open (still filling) bucket.
    this.size = buckets + 1;
    this.tokens = new Array(this.size).fill(0);
    this.busyMs = new Array(this.size).fill(0);
    this.prefillMs = new Array(this.size).fill(0); // lease-milliseconds spent prefilling
    this.head = null; // absolute number of the open bucket
    this.lastAt = null; // last instant the ring was advanced to
    this.total = 0; // tokens ever recorded (resets on daemon restart)
    // Per-request token series, for tokens reported with a request id: the same
    // buckets as `tokens`, one array per request, so the chart can draw each
    // concurrent request as its own line. `tokens` stays the sum of everything.
    this.requests = new Map(); // id -> { tokens: number[size], last: bucketNo, label: string|null }
  }

  #slot(bucketNo) {
    return ((bucketNo % this.size) + this.size) % this.size;
  }

  // Make `bucketNo` the open bucket, zeroing every slot rolled into use.
  #roll(bucketNo) {
    if (this.head === null) {
      this.head = bucketNo;
      return;
    }
    if (bucketNo <= this.head) return;
    const steps = Math.min(bucketNo - this.head, this.size);
    for (let i = 1; i <= steps; i += 1) {
      const slot = this.#slot(bucketNo - steps + i);
      this.tokens[slot] = 0;
      this.busyMs[slot] = 0;
      this.prefillMs[slot] = 0;
      for (const series of this.requests.values()) series.tokens[slot] = 0;
    }
    this.head = bucketNo;
    // A series with nothing left in the window has nothing left to draw.
    for (const [id, series] of this.requests) if (bucketNo - series.last >= this.size) this.requests.delete(id);
  }

  /**
   * Account the interval [lastAt, now) to the buckets it spans, using the state
   * that held over that interval. Call this BEFORE the state changes.
   * @param {number} now
   * @param {{busy: boolean, prefilling: number}} state prefilling = leases in prefill
   */
  advance(now, state) {
    const bm = this.bucketMs;
    if (this.lastAt === null) {
      this.lastAt = now;
      this.#roll(Math.floor(now / bm));
      return;
    }
    if (now <= this.lastAt) return;
    // A gap longer than the ring only needs its tail.
    const from = Math.max(this.lastAt, now - (this.size - 1) * bm);
    const first = Math.floor(from / bm);
    const last = Math.floor(now / bm);
    for (let b = first; b <= last; b += 1) {
      this.#roll(b);
      const overlap = Math.min(now, (b + 1) * bm) - Math.max(from, b * bm);
      if (overlap <= 0) continue;
      const slot = this.#slot(b);
      if (state.busy) this.busyMs[slot] += overlap;
      if (state.prefilling > 0) this.prefillMs[slot] += overlap * state.prefilling;
    }
    this.lastAt = now;
  }

  /**
   * Record `count` generated tokens at `now` (call `advance` first). With a
   * `request` ({ id, label? }) the tokens are also kept on that request's own
   * series; `label` is whatever a person would call it (stored once, clamped).
   */
  addTokens(now, count, request) {
    if (!(count > 0)) return;
    const bucketNo = Math.floor(now / this.bucketMs);
    this.#roll(bucketNo);
    const slot = this.#slot(bucketNo);
    this.tokens[slot] += count;
    this.total += count;
    if (request === undefined || request === null || typeof request.id !== 'string' || request.id === '') return;
    let series = this.requests.get(request.id);
    if (series === undefined) {
      while (this.requests.size >= MAX_REQUEST_SERIES) {
        // drop the series that has been quiet the longest
        let oldest = null;
        for (const [id, candidate] of this.requests) if (oldest === null || candidate.last < oldest[1].last) oldest = [id, candidate];
        this.requests.delete(oldest[0]);
      }
      const label = typeof request.label === 'string' && request.label.trim() !== '' ? request.label.trim().slice(0, LABEL_MAX) : null;
      series = { tokens: new Array(this.size).fill(0), last: bucketNo, label };
      this.requests.set(request.id, series);
    }
    series.tokens[slot] += count;
    if (bucketNo > series.last) series.last = bucketNo;
  }

  /**
   * The series for the wire: the last `buckets` COMPLETE buckets, oldest first,
   * plus the open bucket so a client can draw the live edge.
   *  - tokens:  generated tokens in each bucket
   *  - busy:    fraction (0..1) of the bucket with at least one call running
   *  - prefill: average number of calls prefilling during the bucket
   *  - requests: one { id, label, tokens, open } per request that produced tokens
   *    in this window (same buckets as `tokens`, same unit), in first-seen order. The
   *    open bucket's count rides in `open`, like the aggregate's.
   */
  snapshot(now, state) {
    this.advance(now, state);
    const bm = this.bucketMs;
    const head = this.head ?? Math.floor(now / bm);
    this.#roll(head);
    const tokens = [];
    const busy = [];
    const prefill = [];
    for (let i = this.buckets; i >= 1; i -= 1) {
      const slot = this.#slot(head - i);
      tokens.push(this.tokens[slot]);
      busy.push(round2(Math.min(1, this.busyMs[slot] / bm)));
      prefill.push(round2(this.prefillMs[slot] / bm));
    }
    const openSlot = this.#slot(head);
    const requests = [];
    for (const [id, series] of this.requests) {
      const own = [];
      for (let i = this.buckets; i >= 1; i -= 1) own.push(series.tokens[this.#slot(head - i)]);
      const open = series.tokens[openSlot];
      const first = own.findIndex((n) => n > 0);
      if (first === -1 && !(open > 0)) continue; // nothing left in the window
      if (first === -1) {
        requests.push({ id, label: series.label, from: 0, tokens: [], open });
        continue;
      }
      let last = own.length - 1;
      while (own[last] === 0) last -= 1;
      requests.push({ id, label: series.label, from: first, tokens: own.slice(first, last + 1), open });
    }
    return {
      bucketMs: bm,
      endAt: head * bm, // end of the newest complete bucket = start of the open one
      tokens,
      busy,
      prefill,
      open: { tokens: this.tokens[openSlot], elapsedMs: Math.max(0, now - head * bm) },
      total: this.total,
      requests,
    };
  }
}

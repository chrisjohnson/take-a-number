// take-a-number daemon: pure queue/lease/identity state machine. No I/O.
//
// One bucket per queue (a queue is one GPU). A bucket holds active leases and FIFO
// waiters. `used = active.size`; a call is admitted only while `used < limit`. Every
// caller — any harness, any process, any machine — waits in the same queue for its GPU,
// in arrival order.
//
// There are NO timers here. The only bound on waiting work is queueLimit. Lease
// lifetime is tied to the client connection (the protocol layer calls identityDown
// when a connection closes), so a crashed process frees its leases immediately.

import { randomUUID } from 'node:crypto';
import { ThroughputRing } from './throughput.js';

const nowMs = () => Date.now();

const DESC_MAX = 160;

// A release may carry the response's outcome (the admission proxy reads it off
// the completed response): the generated token count and the finish reason.
// Counts and a short enum only — never response text. Validated here so every
// transport (socket, HTTP lease routes) gets the same rules.
const FINISH_REASON_MAX = 64;

function sanitizeOutcome(outcome) {
  const source = outcome !== null && typeof outcome === 'object' ? outcome : {};
  const { tokensOut, finishReason } = source;
  return {
    tokensOut: Number.isInteger(tokensOut) && tokensOut >= 0 ? tokensOut : null,
    finishReason: typeof finishReason === 'string' && finishReason !== '' ? finishReason.slice(0, FINISH_REASON_MAX) : null,
  };
}

/** A private copy of a router definition (Queues never shares the caller's object). */
function cloneRouter(router) {
  return {
    id: router.id,
    models: [...router.models],
    policy: {
      type: router.policy.type,
      ttlMinutes: router.policy.ttlMinutes,
      ...(router.policy.ttlPerModel ? { ttlPerModel: { ...router.policy.ttlPerModel } } : {}),
    },
  };
}

// A single progress report may not claim more tokens than this (a misbehaving
// client must not be able to paint the graph off the chart).
const MAX_PROGRESS_TOKENS = 100_000;

// A granted slot that is not claimed (checked out) within this window is freed
// back to the queue. Covers both capability classes: a static client that never
// sends its request, and a dynamic client whose claim token lapses before it is
// presented. Once a lease is checked out (its request is in flight) the TTL no
// longer applies — slow generations run to completion.
const GRANT_TTL_MS = 30_000;

function clampDescription(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return trimmed.length > DESC_MAX ? `${trimmed.slice(0, DESC_MAX - 1)}…` : trimmed;
}

export class TanError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TanError';
    this.code = code;
    this.details = details;
  }
}

/** `qwen-*` -> /^qwen-.*$/ ; every other character is literal. */
function wildcardToRegExp(pattern) {
  const body = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`);
}

// What a person would call a request on the chart: the session's title, with the call
// kind in front when it is not an ordinary chat turn (a session's title call and its
// chat call share a title and would otherwise be indistinguishable), else the description.
const PLAIN_KINDS = new Set(['interactive-chat', 'call', 'opencode', 'proxy']);
function requestLabel(lease) {
  const title = lease.sessionTitle;
  if (typeof title === 'string' && title !== '') {
    return typeof lease.kind === 'string' && lease.kind !== '' && !PLAIN_KINDS.has(lease.kind) ? `${lease.kind} · ${title}` : title;
  }
  return lease.description || null;
}

export class Queues {
  /**
   * @param {object} options
   * @param {Array<{id:string, limit:number, models?:string[]}>} options.queues
   * @param {string} [options.unmapped] 'unlimited' (default) or 'reject'
   * @param {number} [options.queueLimit] bound on waiters per queue
   * @param {Array<object>} [options.routers] validated router definitions (config.js owns the rules)
   * @param {{decide:(fields:object)=>(object|null)}} [options.router] the routing hook (daemon/lib/router.js):
   *   when an acquire's model is a router id, decide() picks the concrete
   *   candidate BEFORE admission so the lease lands on that candidate's queue.
   *   Any throw from decide() is fail-open: the call proceeds as unmapped.
   * @param {(type:string, payload:object)=>void} [options.onEvent]
   * @param {()=>number} [options.now]
   */
  constructor({ queues, unmapped = 'unlimited', queueLimit = 1000, routers = [], router = null, onEvent = () => {}, now = nowMs } = {}) {
    this.unmapped = unmapped;
    this.queueLimit = queueLimit;
    this.onEvent = onEvent;
    this.now = now;
    this.buckets = new Map();
    this.leases = new Map();
    this.waiters = new Map();
    this.grants = new Map(); // waiterId -> {leaseId, queue, waitedMs, identityId, claimToken}; survives promotion
    this.identities = new Map(); // identityId -> {harness, instance, pid, host, user, capability, connectedAt}
    this.claims = new Map(); // claimToken -> {leaseId, instance, model, expiresAt}; dynamic-client one-time grants
    this.grantTtlMs = GRANT_TTL_MS;
    this.modelQueue = new Map(); // model name (exact, or a `*` pattern) -> queue id
    this.modelPatterns = []; // [{ re, queue }] for the `*` entries of modelQueue, in config order
    // Router definitions (already validated by config.js). Queues only holds and
    // echoes them; the routing decision itself is injected (see `router`).
    this.routers = routers.map(cloneRouter);
    this.router = router;
    this.configure(queues ?? []);
  }

  /**
   * Replace the router definitions (live `set-limits`). Validation is the
   * caller's job — config.js `normalizeRouters` owns the rules — this keeps a
   * private copy so a caller cannot mutate the daemon's view through the object
   * it passed in.
   */
  configureRouters(routers) {
    this.routers = (routers ?? []).map(cloneRouter);
  }

  /** The queue definitions in config-file shape (what the daemon writes back on a live reconfigure). */
  entries() {
    return [...this.buckets.values()].map((bucket) => ({
      id: bucket.id,
      limit: bucket.limit,
      ...(bucket.title ? { title: bucket.title } : {}),
      models: [...this.modelQueue.entries()].filter(([, queueId]) => queueId === bucket.id).map(([model]) => model),
    }));
  }

  configure(queues) {
    const next = new Map();
    const modelQueue = new Map();
    for (const entry of queues) {
      if (typeof entry.id !== 'string' || entry.id === '') throw new TanError('BAD_CONFIG', 'queue entry needs an id');
      const limit = entry.limit === Infinity ? Infinity : Number(entry.limit);
      if (limit !== Infinity && (!Number.isFinite(limit) || limit < 1)) throw new TanError('BAD_CONFIG', `queue "${entry.id}" limit must be a number >= 1`);
      const bucket = this.buckets.get(entry.id) ?? {
        id: entry.id,
        limit,
        active: new Map(),
        waiters: [],
        // busy-rate history: seconds of busy-ness per 1 s bucket, last 60
        history: new Array(60).fill(0),
        historyIndex: 0,
        lastHistoryAt: null,
        // fine-grained throughput history (tokens, call/no-call, prefill)
        throughput: new ThroughputRing(),
      };
      bucket.limit = limit;
      // `title` is a display name only (the id stays the key). Omitted = keep the one the queue has; "" clears it.
      if (entry.title !== undefined) bucket.title = typeof entry.title === 'string' && entry.title.trim() !== '' ? entry.title.trim().slice(0, 120) : undefined;
      next.set(entry.id, bucket);
      // An entry that omits `models` is a limits-only update (the dashboard's Limits
      // dialog sends just id + limit): keep what the queue already serves.
      const models = entry.models ?? [...this.modelQueue.entries()].filter(([, queueId]) => queueId === entry.id).map(([model]) => model);
      for (const model of models) modelQueue.set(model, entry.id);
    }
    for (const [id, bucket] of this.buckets) {
      if (!next.has(id)) {
        // Queue removed from config: release nothing (leases run to completion),
        // cancel its waiters (they would wait forever for a queue that no longer exists).
        for (const waiter of [...bucket.waiters]) this.cancel(waiter.id, 'queue_removed');
        bucket.active.clear();
        for (const leaseId of [...bucket.active.keys()]) this.leases.delete(leaseId);
      }
    }
    this.buckets = next;
    this.modelQueue = modelQueue;
    this.modelPatterns = [...modelQueue.entries()]
      .filter(([pattern]) => pattern.includes('*'))
      .map(([pattern, queue]) => ({ re: wildcardToRegExp(pattern), queue }));
    this.onEvent('config', { queues: [...this.buckets.values()].map((b) => ({ id: b.id, limit: b.limit === Infinity ? null : b.limit, unlimited: b.limit === Infinity })) });
  }

  registerIdentity(identityId, info) {
    // capability: 'dynamic' clients present a one-time claim token with their
    // request; 'static' clients (the default) are admitted by identity alone,
    // one request per grant. Unknown/absent is treated as static for
    // backwards compatibility with clients that predate the field.
    const capability = info.capability === 'dynamic' ? 'dynamic' : 'static';
    const record = { ...info, capability, connectedAt: this.now() };
    this.identities.set(identityId, record);
    this.onEvent('identity_up', { identityId, ...record });
  }

  identityDown(identityId) {
    const info = this.identities.get(identityId);
    this.identities.delete(identityId);
    // Cancel this identity's waiters FIRST: releasing a lease drains the queue, and
    // a drain must never promote a waiter belonging to the identity we are tearing
    // down — that would mint a fresh lease out of a dead process.
    let cancelled = 0;
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.identityId === identityId) {
        this.cancel(waiter.id, 'identity_down');
        cancelled += 1;
      }
    }
    let released = 0;
    for (const lease of [...this.leases.values()]) {
      if (lease.identityId === identityId) {
        this.release(lease.id, 'identity_down');
        released += 1;
      }
    }
    this.onEvent('identity_down', { identityId, ...(info ?? {}), released, cancelled });
    for (const [wid, grant] of this.grants) {
      if (grant.identityId === identityId) this.grants.delete(wid);
    }
    return { released, cancelled };
  }

  /**
   * How many HTTP lease sessions are live. The daemon bounds this (`open` refuses
   * beyond the cap) because an HTTP session, unlike a socket connection, is not
   * retired by anything except its idle bound.
   */
  httpSessionCount() {
    let count = 0;
    for (const info of this.identities.values()) if (info.transport === 'http') count += 1;
    return count;
  }

  /**
   * Refresh an HTTP lease session's idle clock (docs/network.md). Only identities
   * opened over HTTP have one: a socket identity's lifetime is its connection, so
   * this refuses to touch anything else and the state machine keeps no clock of
   * its own.
   */
  touchHttpIdentity(identityId, now = this.now()) {
    const info = this.identities.get(identityId);
    if (info === undefined || info.transport !== 'http') return false;
    info.lastSeenAt = now;
    return true;
  }

  /**
   * Retire HTTP lease sessions that went quiet. A socket client that dies closes
   * its connection and `identityDown` frees its work; an HTTP caller has no
   * connection to close, so a session that stops calling would otherwise leave its
   * waiters in the FIFO indefinitely. The daemon entrypoint calls this on its
   * existing sweep — no timer lives here.
   *
   * A session that still holds a lease is skipped, which is what makes the deadline
   * harmless: an unclaimed grant is freed by `sweepStaleGrants` first (30 s, well
   * inside any idle bound), and a checked-out lease belongs to a request the
   * admission proxy is still forwarding and releases itself.
   */
  reapIdleHttpSessions(maxIdleMs, now = this.now()) {
    let reaped = 0;
    for (const [identityId, info] of [...this.identities]) {
      if (info.transport !== 'http') continue;
      const lastSeen = info.lastSeenAt ?? info.connectedAt;
      if (!(now - lastSeen > maxIdleMs)) continue;
      if ([...this.leases.values()].some((lease) => lease.identityId === identityId)) continue;
      this.identityDown(identityId);
      reaped += 1;
    }
    return reaped;
  }

  /** Which queue a model belongs to, or null when unmapped. */
  queueFor(model, provider) {
    return this.#lookup(model) ?? this.#lookup(provider);
  }

  /** Exact name first, then the first `*` pattern (config order) that matches. */
  #lookup(name) {
    if (typeof name !== 'string' || name === '') return null;
    if (this.modelQueue.has(name)) return this.modelQueue.get(name);
    for (const { re, queue } of this.modelPatterns) if (re.test(name)) return queue;
    return null;
  }

  #bucket(id) {
    const bucket = this.buckets.get(id);
    if (bucket === undefined) throw new TanError('NO_SUCH_QUEUE', `unknown queue "${id}"`);
    return bucket;
  }

  isUnlimited(queueId) {
    const bucket = this.buckets.get(queueId);
    return bucket !== undefined && bucket.limit === Infinity;
  }

  used(queueId) {
    return this.#bucket(queueId).active.size;
  }

  limit(queueId) {
    return this.#bucket(queueId).limit;
  }

  #noteBusy(bucket) {
    const at = this.now();
    if (bucket.lastHistoryAt === null) {
      bucket.lastHistoryAt = at;
      return;
    }
    const elapsed = Math.floor((at - bucket.lastHistoryAt) / 1000);
    if (elapsed < 1) return;
    for (let i = 0; i < Math.min(elapsed, 60); i += 1) {
      bucket.historyIndex = (bucket.historyIndex + 1) % 60;
      bucket.history[bucket.historyIndex] = bucket.active.size > 0 ? 1 : 0;
    }
    bucket.lastHistoryAt = at - (at - bucket.lastHistoryAt) % 1000;
  }

  // State the throughput ring attributes elapsed time to: is a call running, and
  // how many of the running calls are still prefilling.
  #throughputState(bucket) {
    let prefilling = 0;
    for (const lease of bucket.active.values()) if (lease.phase === 'prefill') prefilling += 1;
    return { busy: bucket.active.size > 0, prefilling };
  }

  // Bring the ring up to now under the CURRENT state. Call before any change to
  // the active set or a lease's phase, so the elapsed interval is charged to the
  // state that actually held over it.
  #noteThroughput(bucket) {
    bucket.throughput.advance(this.now(), this.#throughputState(bucket));
  }

  // The ring's snapshot, with each request marked live while it still holds a slot
  // (so the chart extends its line to the live edge and stops it when it ends).
  #throughputFrame(bucket, now) {
    const snapshot = bucket.throughput.snapshot(now, this.#throughputState(bucket));
    snapshot.requests = snapshot.requests.map((request) => ({ ...request, live: bucket.active.has(request.id) }));
    return snapshot;
  }

  #lease(queueId, fields) {
    const id = randomUUID();
    const bucket = this.#bucket(queueId);
    this.#noteBusy(bucket);
    this.#noteThroughput(bucket);
    // Spread fields FIRST: on the drain path fields is the promoted waiter, and a
    // later spread would clobber `id` with the waiter's own id, desynchronizing the
    // lease from its map key (release-by-id would then silently no-op).
    const lease = {
      ...fields,
      id,
      queue: queueId,
      startedAt: this.now(),
      released: false,
      release: (reason) => this.release(id, reason),
    };
    delete lease.resolve;
    delete lease.reject;
    delete lease.enqueuedAt;
    bucket.active.set(id, lease);
    this.leases.set(id, lease);
    // Dynamic clients get a one-time claim token for this grant, valid for the
    // grant TTL. Static clients (and unlimited leases) get none — they are
    // admitted by identity alone. The token is the proof-of-possession the
    // admission proxy validates before forwarding.
    if (!lease.unlimited) {
      const capability = this.identities.get(lease.identityId)?.capability;
      if (capability === 'dynamic') {
        const token = randomUUID();
        this.claims.set(token, { leaseId: id, instance: this.identities.get(lease.identityId)?.instance ?? null, model: lease.model ?? null, expiresAt: this.now() + this.grantTtlMs });
        lease.claimToken = token;
      }
    }
    this.onEvent('granted', {
      leaseId: id,
      queue: queueId,
      identityId: lease.identityId,
      ...this.#idFields(lease.identityId),
      model: lease.model ?? null,
      ...(lease.chosenModel !== undefined ? { chosenModel: lease.chosenModel } : {}),
      kind: lease.kind ?? 'call',
      description: lease.description ?? null,
      session: lease.session ?? null,
      sessionTitle: lease.sessionTitle ?? null,
      turn: lease.turn ?? null,
      modality: lease.modality ?? null,
      meta: lease.meta ?? null,
      claimToken: lease.claimToken ?? null,
      waitedMs: Math.max(0, Number(lease.waitedMs ?? 0)),
      active: bucket.active.size,
      limit: bucket.limit === Infinity ? null : bucket.limit,
    });
    return lease;
  }

  /**
   * Synchronous admission decision.
   * Returns {status:'granted', lease, queue, chosenModel?} | {status:'queued', waiter, queue, position, active, limit, chosenModel?}
   * | {status:'unlimited', lease, queue:null, chosenModel?} (unmapped model with unmapped:'unlimited').
   * Throws TanError('QUEUE_FULL') / TanError('NO_SUCH_QUEUE') / TanError('UNMAPPED_REJECTED').
   *
   * When the model is a router id, the routing hook decides the concrete
   * candidate BEFORE admission, so the lease lands on the chosen candidate's
   * queue; `chosenModel` rides back on the result so the transport can echo it
   * (and the proxy can rewrite the request body's model to match).
   */
  acquire(fields) {
    const { identityId, model = null, provider = null } = fields;
    if (typeof identityId !== 'string' || identityId === '') throw new TanError('BAD_REQUEST', 'acquire needs an identityId');
    const description = clampDescription(fields.description);
    const base = {
      identityId,
      model: typeof model === 'string' && model !== '' ? model : null,
      kind: typeof fields.kind === 'string' && fields.kind !== '' ? fields.kind : 'call',
      description,
      session: typeof fields.session === 'string' ? fields.session : null,
      sessionTitle: typeof fields.sessionTitle === 'string' ? fields.sessionTitle : null,
      turn: Number.isInteger(fields.turn) ? fields.turn : null,
      modality: typeof fields.modality === 'string' && fields.modality !== '' ? fields.modality : null,
      meta: fields.meta !== null && typeof fields.meta === 'object' && !Array.isArray(fields.meta) ? fields.meta : null,
    };
    // Request-shape features the admission proxy records for the router's
    // classifier dataset (counts and flags only — never prompt text): an
    // optional plain object, kept verbatim and audited on the `routed` event
    // below. NEVER read by the routing decision — routing behaviour is
    // identical with or without them. An older proxy sends none: `shape` is
    // then null and the event simply omits the key.
    const shape = fields.shape !== null && typeof fields.shape === 'object' && !Array.isArray(fields.shape) ? fields.shape : null;

    // Router alias? Decide the concrete candidate now, so the admission below
    // lands on that candidate's queue. Fail-open: a router that throws (or is
    // misbehaving) is treated exactly like an unmapped model — the existing
    // unmapped policy applies — and audited with reason "router_error". The
    // router must never become a reason a call fails.
    let chosenModel = null;
    if (this.router !== null && base.model !== null) {
      const routed = (payload, reason) => this.onEvent('routed', {
        router: base.model,
        requested: base.model,
        ...(payload ?? {}),
        reason,
        ...(base.session !== null ? { session: base.session } : {}),
        ...(base.turn !== null ? { turn: base.turn } : {}),
        ...(typeof fields.kind === 'string' && fields.kind !== '' ? { kind: fields.kind } : {}),
        ...(shape !== null ? { shape } : {}),
      });
      let decision = null;
      let failed = false;
      try {
        decision = this.router.decide({ model: base.model, session: base.session, kind: base.kind, turn: base.turn });
      } catch {
        failed = true;
      }
      if (failed) {
        routed({ chosen: null, slotsFree: {} }, 'router_error');
      } else if (decision !== null && decision !== undefined) {
        chosenModel = decision.chosen;
        routed({ chosen: decision.chosen, slotsFree: decision.slotsFree ?? {} }, decision.reason);
      }
    }
    // The lease/waiter keeps the REQUESTED model verbatim (metadata invariant);
    // the concrete candidate rides alongside as `chosenModel`.
    const meta = chosenModel !== null ? { ...base, chosenModel } : base;
    const queueId = this.queueFor(chosenModel ?? base.model, provider);
    if (queueId === null) {
      if (this.unmapped === 'reject') {
        this.onEvent('rejected', { ...meta, ...this.#idFields(identityId), reason: 'unmapped' });
        throw new TanError('UNMAPPED_REJECTED', `model "${base.model}" is not mapped to any queue`, { model: base.model });
      }
      // Unmapped model: a synthetic unlimited lease. Tracked (so release and
      // identityDown work, and the audit records it) but never counted against a queue.
      const lease = {
        ...meta,
        id: randomUUID(),
        queue: null,
        unlimited: true,
        startedAt: this.now(),
        released: false,
      };
      lease.release = () => this.release(lease.id);
      this.leases.set(lease.id, lease);
      this.onEvent('granted', { ...this.#leaseFields(lease), queue: null, unlimited: true, active: 0, limit: null, waitedMs: 0 });
      return { status: 'unlimited', lease, queue: null, chosenModel };
    }
    const bucket = this.#bucket(queueId);
    if (bucket.limit === Infinity) {
      const lease = this.#lease(queueId, { ...meta, unlimited: true });
      return { status: 'granted', lease, queue: queueId, chosenModel };
    }
    if (bucket.active.size < bucket.limit && bucket.waiters.length === 0) {
      const lease = this.#lease(queueId, meta);
      return { status: 'granted', lease, queue: queueId, chosenModel };
    }
    if (bucket.waiters.length >= this.queueLimit) {
      this.onEvent('rejected', { ...meta, ...this.#idFields(identityId), queue: queueId, reason: 'queue_full', waiting: bucket.waiters.length });
      throw new TanError('QUEUE_FULL', `queue "${queueId}" is full (${bucket.waiters.length} waiting)`, { queue: queueId, limit: bucket.limit, waiting: bucket.waiters.length });
    }
    const waiter = {
      id: randomUUID(),
      queue: queueId,
      enqueuedAt: this.now(),
      resolve: null,
      reject: null,
      ...meta,
    };
    bucket.waiters.push(waiter);
    this.waiters.set(waiter.id, waiter);
    this.onEvent('queued', {
      waiterId: waiter.id,
      queue: queueId,
      identityId: waiter.identityId,
      ...this.#idFields(waiter.identityId),
      model: waiter.model,
      kind: waiter.kind,
      description: waiter.description,
      session: waiter.session,
      ...(waiter.chosenModel !== undefined ? { chosenModel: waiter.chosenModel } : {}),
      position: bucket.waiters.length,
      waiting: bucket.waiters.length,
      active: bucket.active.size,
      limit: bucket.limit,
    });
    return { status: 'queued', waiter, queue: queueId, position: bucket.waiters.length, active: bucket.active.size, limit: bucket.limit, chosenModel };
  }

  #leaseFields(lease) {
    return {
      leaseId: lease.id,
      identityId: lease.identityId,
      ...this.#idFields(lease.identityId),
      model: lease.model,
      ...(lease.chosenModel !== undefined ? { chosenModel: lease.chosenModel } : {}),
      kind: lease.kind,
      description: lease.description,
      session: lease.session,
      sessionTitle: lease.sessionTitle,
      turn: lease.turn,
      modality: lease.modality,
      meta: lease.meta,
    };
  }

  // Denormalize the identity onto lease/waiter audit events so the log answers
  // "who" without a join against the identity_up lines.
  #idFields(identityId) {
    const info = this.identities.get(identityId);
    return info ? { harness: info.harness, instance: info.instance, pid: info.pid, host: info.host, user: info.user, capability: info.capability } : {};
  }

  /**
   * Register interest in one waiter. Resolves {granted, lease, queue, waitedMs} when a
   * slot is granted; the protocol layer re-invokes on long-poll timeout (no timer lives
   * in this class).
   */
  attachWaiter(waiterId, { onGranted, onRejected }) {
    const waiter = this.waiters.get(waiterId);
    if (waiter === undefined) throw new TanError('NO_SUCH_WAITER', `unknown waiter "${waiterId}"`);
    waiter.resolve = onGranted;
    waiter.reject = onRejected;
    this.drain(waiter.queue);
  }

  cancel(waiterId, reason = 'cancelled') {
    const waiter = this.waiters.get(waiterId);
    if (waiter === undefined) return false;
    this.waiters.delete(waiterId);
    const bucket = this.#bucket(waiter.queue);
    const index = bucket.waiters.findIndex((item) => item.id === waiterId);
    if (index !== -1) bucket.waiters.splice(index, 1);
    this.onEvent('cancelled', {
      waiterId,
      queue: waiter.queue,
      identityId: waiter.identityId,
      ...this.#idFields(waiter.identityId),
      model: waiter.model,
      kind: waiter.kind,
      description: waiter.description,
      session: waiter.session,
      reason,
      waitedMs: Math.max(0, this.now() - waiter.enqueuedAt),
    });
    if (typeof waiter.reject === 'function') {
      try {
        waiter.reject(new TanError(reason === 'cancelled' ? 'CANCELLED' : 'WAITER_GONE', `waiter ${waiterId} was ${reason}`));
      } catch {
        // observer problem, not a state problem
      }
    }
    return true;
  }

  release(leaseId, reason = 'released', outcome = null) {
    const lease = this.leases.get(leaseId);
    if (lease === undefined || lease.released) return false;
    lease.released = true;
    this.leases.delete(leaseId);
    // The outcome rides the `released` event verbatim when present (optional:
    // an older proxy sends none, and the event simply omits the keys). Counts
    // and a short enum only; NEVER read by any routing decision.
    const { tokensOut, finishReason } = sanitizeOutcome(outcome);
    for (const [wid, grant] of this.grants) {
      if (grant.leaseId === leaseId) this.grants.delete(wid);
    }
    // A freed lease invalidates its outstanding claim token (if any), so a
    // dynamic client cannot present a token for a grant that no longer exists.
    for (const [tok, claim] of this.claims) {
      if (claim.leaseId === leaseId) this.claims.delete(tok);
    }
    if (lease.queue !== null) {
      const bucket = this.#bucket(lease.queue);
      this.#noteThroughput(bucket); // charge the elapsed time while this lease still counts
      bucket.active.delete(leaseId);
      this.onEvent('released', {
        leaseId,
        queue: lease.queue,
        identityId: lease.identityId,
        ...this.#idFields(lease.identityId),
        model: lease.model,
        ...(lease.chosenModel !== undefined ? { chosenModel: lease.chosenModel } : {}),
        kind: lease.kind,
        description: lease.description,
        session: lease.session,
        runMs: Math.max(0, this.now() - lease.startedAt),
        waitedMs: Math.max(0, Number(lease.waitedMs ?? 0)),
        reason,
        ...(lease.tokens > 0 ? { tokens: lease.tokens } : {}),
        ...(tokensOut !== null ? { tokensOut } : {}),
        ...(finishReason !== null ? { finishReason } : {}),
        active: bucket.active.size,
        limit: bucket.limit === Infinity ? null : bucket.limit,
      });
      this.drain(lease.queue);
    } else {
      this.onEvent('released', { ...this.#leaseFields(lease), queue: null, unlimited: true, runMs: Math.max(0, this.now() - lease.startedAt), reason, ...(tokensOut !== null ? { tokensOut } : {}), ...(finishReason !== null ? { finishReason } : {}), active: 0, limit: null });
    }
    return true;
  }

  /**
   * Generation progress for a held lease, reported by whatever sees the response
   * stream (the admission proxy). Verbatim-metadata invariant does not apply: this
   * is measurement, not caller metadata.
   *
   *   phase 'prefill'  the request is out and no token has come back yet
   *   tokens > 0       that many generated tokens just arrived (implies 'decode')
   *
   * Returns false (and changes nothing) for an unknown/released lease or one that
   * is not on a queue (unmapped models have no GPU to chart). Fail-soft: progress
   * is telemetry, never a reason to reject or disturb a call.
   */
  progress(leaseId, { tokens = 0, phase } = {}) {
    const lease = this.leases.get(leaseId);
    if (lease === undefined || lease.released || lease.queue === null) return false;
    const bucket = this.buckets.get(lease.queue);
    if (bucket === undefined) return false;
    const count = Number.isFinite(tokens) && tokens > 0 ? Math.min(Math.floor(tokens), MAX_PROGRESS_TOKENS) : 0;
    this.#noteThroughput(bucket);
    const at = this.now();
    let changed = false;
    if (phase === 'prefill' && lease.phase === undefined) {
      lease.phase = 'prefill';
      lease.prefillStartedAt = at;
      changed = true;
    }
    if (count > 0) {
      if (lease.phase !== 'decode') {
        lease.phase = 'decode';
        lease.decodeStartedAt = at;
      }
      lease.tokens = (lease.tokens ?? 0) + count;
      bucket.throughput.addTokens(at, count, { id: lease.id, label: requestLabel(lease) });
      changed = true;
    }
    return changed;
  }

  forceRelease(leaseId) {
    return this.release(leaseId, 'force_release');
  }

  /**
   * Admit the HTTP request a compliant client is making for (model, instance) so
   * the admission proxy can forward it without a second acquire (which would
   * double-count the slot and risk self-deadlock). The behavior depends on the
   * identity's registered CAPABILITY:
   *
   *   static  — the `instance` is the client's self-identity (e.g. "web"). The
   *             oldest held lease for (model, instance) is claimed, one per grant;
   *             a later request for the same lease misses and falls to hard queue.
   *             `token` is ignored.
   *   dynamic — a one-time `token` (minted at grant) is REQUIRED. It is validated
   *             against the claim store (present, unexpired, matching lease) and
   *             consumed on success. A missing/expired/wrong token misses.
   *
   * `instance` is self-identification, not a secret. Returns {leaseId, queue} or
   * null when nothing can be claimed — the proxy then falls back to hard queueing.
   */
  checkout({ model, instance, token } = {}) {
    if (typeof model !== 'string' || model === '') return null;
    if (typeof instance !== 'string' || instance === '') return null;
    if (this.#capabilityForInstance(instance) === 'dynamic') {
      if (typeof token !== 'string' || token === '') return null;
      return this.#checkoutDynamic(model, instance, token);
    }
    return this.#checkoutStatic(model, instance);
  }

  #checkoutStatic(model, instance) {
    let oldest = null;
    for (const lease of this.leases.values()) {
      if (lease.queue === null) continue; // unlimited (unmapped) leases are not proxy-claimed
      if (lease.model !== model) continue;
      if (this.identities.get(lease.identityId)?.instance !== instance) continue;
      if (lease.checkedOut) continue;
      if (oldest === null || lease.startedAt < oldest.startedAt) oldest = lease;
    }
    if (oldest === null) return null;
    oldest.checkedOut = true;
    return { leaseId: oldest.id, queue: oldest.queue, chosenModel: oldest.chosenModel ?? null };
  }

  #checkoutDynamic(model, instance, token) {
    const claim = this.claims.get(token);
    if (claim === undefined) return null;
    if (claim.expiresAt <= this.now()) {
      this.claims.delete(token); // lapsed: drop it
      return null;
    }
    const lease = this.leases.get(claim.leaseId);
    if (lease === undefined || lease.released || lease.checkedOut) return null;
    if (lease.model !== model) return null;
    if (claim.instance !== instance) return null;
    this.claims.delete(token); // consume: one request per token
    lease.checkedOut = true;
    return { leaseId: lease.id, queue: lease.queue, chosenModel: lease.chosenModel ?? null };
  }

  /** The capability registered under an instance name, defaulting to static. */
  #capabilityForInstance(instance) {
    for (const info of this.identities.values()) {
      if (info.instance === instance) return info.capability === 'dynamic' ? 'dynamic' : 'static';
    }
    return 'static';
  }

  /**
   * Free granted slots that were never claimed within the grant TTL, and drop
   * lapsed claim tokens. Called on a timer by the protocol layer (no timers live
   * in this class). Returns the number of leases released.
   */
  sweepStaleGrants(now = this.now()) {
    let swept = 0;
    for (const lease of this.leases.values()) {
      if (lease.queue === null) continue; // unlimited leases: no grant TTL
      if (lease.checkedOut) continue; // in flight: runs to completion
      if (now - lease.startedAt > this.grantTtlMs) {
        this.release(lease.id, 'grant_expired');
        swept += 1;
      }
    }
    for (const [tok, claim] of this.claims) {
      if (claim.expiresAt <= now) this.claims.delete(tok);
    }
    return swept;
  }

  drain(queueId) {
    const bucket = this.buckets.get(queueId);
    if (bucket === undefined) return;
    this.#noteBusy(bucket);
    while (bucket.active.size < bucket.limit && bucket.waiters.length > 0) {
      const waiter = bucket.waiters.shift();
      this.waiters.delete(waiter.id);
      const lease = this.#lease(queueId, { ...waiter, waitedMs: Math.max(0, this.now() - waiter.enqueuedAt) });
      // Remember the grant so a `wait` that arrives AFTER promotion can still
      // claim its lease (the waiter is already gone from the queue). The
      // claimToken (dynamic clients) rides along so takeGrant can hand it back.
      this.grants.set(waiter.id, { leaseId: lease.id, queue: queueId, waitedMs: lease.waitedMs, identityId: waiter.identityId, claimToken: lease.claimToken ?? null, chosenModel: waiter.chosenModel ?? null });
      const { resolve, ...rest } = waiter;
      void rest;
      if (typeof resolve === 'function') {
        try {
          resolve({ granted: true, lease, queue: queueId, waitedMs: lease.waitedMs });
        } catch {
          // observer problem
        }
      }
    }
  }

  /** Claim a grant made to a waiter that has already been promoted. One-shot. */
  takeGrant(waiterId) {
    const grant = this.grants.get(waiterId);
    if (grant === undefined) return undefined;
    this.grants.delete(waiterId);
    return grant;
  }

  waitersFor(identityId, queueId) {
    return [...this.waiters.values()].filter((waiter) => (identityId === undefined || waiter.identityId === identityId) && (queueId === undefined || waiter.queue === queueId));
  }

  /** Oldest-first busy history (0/1 per second) for one queue's 60 s graph. */
  history(queueId) {
    const bucket = this.buckets.get(queueId);
    if (bucket === undefined) return [];
    this.#noteBusy(bucket);
    const out = [];
    for (let i = 0; i < 60; i += 1) out.push(bucket.history[(bucket.historyIndex + 1 + i) % 60]);
    return out;
  }

  snapshot(now = this.now()) {
    const providers = [];
    let totalActive = 0;
    let totalWaiting = 0;
    for (const bucket of this.buckets.values()) {
      const active = [...bucket.active.values()].map((lease) => ({
        leaseId: lease.id,
        identityId: lease.identityId,
        identity: this.#identityString(lease.identityId),
        model: lease.model,
        ...(lease.chosenModel !== undefined ? { chosenModel: lease.chosenModel } : {}),
        kind: lease.kind,
        description: lease.description,
        session: lease.session,
        sessionTitle: lease.sessionTitle,
        turn: lease.turn,
        modality: lease.modality,
        meta: lease.meta,
        startedAt: lease.startedAt,
        elapsedMs: Math.max(0, now - lease.startedAt),
        waitedMs: Math.max(0, Number(lease.waitedMs ?? 0)),
        phase: lease.phase ?? null,
        tokens: lease.tokens ?? 0,
        prefillStartedAt: lease.prefillStartedAt ?? null,
        decodeStartedAt: lease.decodeStartedAt ?? null,
      }));
      const waiters = bucket.waiters.map((waiter, index) => ({
        waiterId: waiter.id,
        identityId: waiter.identityId,
        identity: this.#identityString(waiter.identityId),
        model: waiter.model,
        ...(waiter.chosenModel !== undefined ? { chosenModel: waiter.chosenModel } : {}),
        kind: waiter.kind,
        description: waiter.description,
        session: waiter.session,
        sessionTitle: waiter.sessionTitle,
        position: index + 1,
        enqueuedAt: waiter.enqueuedAt,
        waitedMs: Math.max(0, now - waiter.enqueuedAt),
      }));
      totalActive += active.length;
      totalWaiting += waiters.length;
      providers.push({
        id: bucket.id,
        title: bucket.title ?? null,
        limit: bucket.limit === Infinity ? null : bucket.limit,
        unlimited: bucket.limit === Infinity,
        used: active.length,
        active,
        waiters,
        history60: this.history(bucket.id),
        throughput: this.#throughputFrame(bucket, now),
      });
    }
    providers.sort((a, b) => a.id.localeCompare(b.id));
    const identities = [...this.identities.entries()].map(([identityId, info]) => ({
      identityId,
      identity: this.#identityString(identityId),
      ...info,
      leases: [...this.leases.values()].filter((lease) => lease.identityId === identityId).length,
      waiters: this.waitersFor(identityId).length,
    }));
    identities.sort((a, b) => a.identity.localeCompare(b.identity));
    return {
      asOf: now,
      totals: { active: totalActive, waiting: totalWaiting },
      settings: { unmapped: this.unmapped, queueLimit: this.queueLimit },
      queues: providers,
      identities,
      routers: this.routers.map(cloneRouter),
    };
  }

  #identityString(identityId) {
    const info = this.identities.get(identityId);
    if (info === undefined) return 'unknown';
    return `${info.harness}/${info.instance}#${info.pid}@${info.host}`;
  }
}

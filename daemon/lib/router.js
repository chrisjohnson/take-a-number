// take-a-number daemon: the smart-router decision. When a caller asks for a
// router's id as its model, the daemon picks which concrete candidate model
// serves the call BEFORE admission, so the lease lands on the chosen
// candidate's queue and the concrete queue's limits still apply.
//
// decide() reads the queue state (free slots, waiters) from the Queues it is
// given and keeps two small pieces of state across calls — session affinity
// (a session keeps its candidate for the router's TTL) and the alternation
// parity counter — in a JSON state file, loaded at startup and written
// debounced on change.
//
// Fail-open is the CALLER's contract, not this module's: decide() may throw
// (a corrupt state file is already absorbed at load), and Queues.acquire
// treats any failure as "not routed" — the existing unmapped policy applies
// and the event is audited with reason "router_error". The router must never
// become a reason a call fails.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const STATE_VERSION = 1;
const WRITE_DEBOUNCE_MS = 250;

/**
 * The router's persisted state: session affinity (session key -> {model,
 * lastSeen}) and the alternation parity per router id. A JSON file, loaded at
 * startup (a missing or corrupt file starts empty — routing state is an
 * optimisation, never a dependency) and written debounced on change. `path`
 * null keeps the state in memory only (tests).
 */
export function createRouterState({ path = null, now = Date.now, writeDelayMs = WRITE_DEBOUNCE_MS } = {}) {
  void now;
  const state = { version: STATE_VERSION, affinity: new Map(), parity: new Map() };
  let dirty = false;
  let timer = null;

  function load() {
    if (path === null) return;
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return; // missing, unreadable or corrupt: start empty
    }
    if (raw === null || typeof raw !== 'object') return;
    if (raw.affinity !== null && typeof raw.affinity === 'object') {
      for (const [session, entry] of Object.entries(raw.affinity)) {
        if (entry !== null && typeof entry === 'object' && typeof entry.model === 'string' && Number.isFinite(entry.lastSeen)) {
          state.affinity.set(session, { model: entry.model, lastSeen: entry.lastSeen });
        }
      }
    }
    if (raw.parity !== null && typeof raw.parity === 'object') {
      for (const [router, n] of Object.entries(raw.parity)) {
        if (Number.isInteger(n) && n >= 0) state.parity.set(router, n);
      }
    }
  }

  function serialize() {
    const affinity = {};
    for (const [session, entry] of state.affinity) affinity[session] = { model: entry.model, lastSeen: entry.lastSeen };
    const parity = {};
    for (const [router, n] of state.parity) parity[router] = n;
    return JSON.stringify({ version: STATE_VERSION, affinity, parity }, null, 2) + '\n';
  }

  /** Write now (crash-safe: temp file + rename). Called debounced; flush on shutdown. */
  function flush() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (path === null || !dirty) return;
    dirty = false;
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, serialize(), 'utf8');
      renameSync(tmp, path);
    } catch {
      // best effort: routing state is an optimisation, never a dependency
    }
  }

  function noteChange() {
    dirty = true;
    if (path === null || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, writeDelayMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  load();
  return { state, noteChange, flush };
}

/**
 * The routing decision for one acquire of a router alias.
 *
 *   1. affinity — a session that was routed within the router's TTL (per
 *      candidate, `ttlPerModel` overriding `ttlMinutes`) keeps its candidate.
 *   2. policy — `fixed`: the first candidate. `alternate`: the persisted
 *      parity counter flips per decision; among the candidates whose queue
 *      currently has a free slot (active leases < limit; an unlimited queue
 *      always has one) the candidate at the parity position is chosen.
 *   3. fallback — when NO candidate has a free slot, the candidate whose
 *      queue has the fewest waiters is chosen (reason "queue"); normal FIFO
 *      admission then queues it.
 *
 * Returns null when `model` is not a router id (nothing routed), else
 * `{ chosen, reason, slotsFree }` where reason is one of
 * affinity | alternate | fixed | queue and slotsFree snapshots the free
 * slots of the candidate queues (null = unlimited) for the audit event.
 * The routers are read live from `queues.routers`, so a live set-limits takes
 * effect without rewiring.
 */
export function createRouter({ queues, state, now = Date.now } = {}) {
  const affinity = state.state.affinity;
  const parity = state.state.parity;

  const ttlForMs = (router, model) => {
    const minutes = router.policy.ttlPerModel?.[model] ?? router.policy.ttlMinutes;
    return typeof minutes === 'number' && minutes > 0 ? minutes * 60_000 : 0;
  };

  const slotsFree = (queueIds) => {
    const out = {};
    for (const queueId of new Set(queueIds)) {
      if (queueId === null) continue;
      const bucket = queues.buckets.get(queueId);
      if (bucket === undefined) continue;
      out[queueId] = bucket.limit === Infinity ? null : Math.max(0, bucket.limit - bucket.active.size);
    }
    return out;
  };

  function decide({ model, session, kind, turn } = {}) {
    void kind;
    void turn;
    const router = queues.routers.find((r) => r.id === model);
    if (router === undefined) return null; // not a router alias: nothing routed
    const at = now();
    const sessionKey = typeof session === 'string' && session !== '' ? session : null;

    let chosen = null;
    let reason = null;

    // 1. Session affinity: keep the session's candidate while it is fresh.
    if (sessionKey !== null) {
      const entry = affinity.get(sessionKey);
      if (entry !== undefined && router.models.includes(entry.model) && at - entry.lastSeen < ttlForMs(router, entry.model)) {
        chosen = entry.model;
        reason = 'affinity';
      }
    }

    // 2. Policy.
    if (chosen === null && router.policy.type === 'fixed') {
      chosen = router.models[0];
      reason = 'fixed';
    }
    if (chosen === null) {
      const candidates = router.models.map((m) => ({ model: m, queue: queues.queueFor(m) }));
      const hasFreeSlot = (c) => {
        if (c.queue === null) return false;
        const bucket = queues.buckets.get(c.queue);
        return bucket !== undefined && (bucket.limit === Infinity || bucket.active.size < bucket.limit);
      };
      const free = candidates.filter(hasFreeSlot);
      if (free.length > 0) {
        // The parity counter flips per decision and is persisted, so the
        // alternation survives a restart.
        const n = (parity.get(router.id) ?? 0) + 1;
        parity.set(router.id, n);
        state.noteChange();
        chosen = free[n % free.length].model;
        reason = 'alternate';
      } else {
        // No candidate has a free slot: the choice that waits least goes to
        // the candidate whose queue has the fewest waiters.
        let best = null;
        for (const c of candidates) {
          if (c.queue === null) continue;
          const bucket = queues.buckets.get(c.queue);
          if (bucket === undefined) continue;
          if (best === null || bucket.waiters.length < best.waiters) best = { model: c.model, waiters: bucket.waiters.length };
        }
        chosen = best !== null ? best.model : router.models[0];
        reason = 'queue';
      }
    }

    // 3. Remember the choice for this session, whatever the reason.
    if (sessionKey !== null) {
      affinity.set(sessionKey, { model: chosen, lastSeen: at });
      state.noteChange();
    }

    return { chosen, reason, slotsFree: slotsFree(router.models.map((m) => queues.queueFor(m))) };
  }

  return { decide };
}
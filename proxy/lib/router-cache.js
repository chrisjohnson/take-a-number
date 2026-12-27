// take-a-number proxy: a small in-memory cache of the daemon's router
// configuration (alias id -> candidate `models`), used ONLY on the degraded
// path. Invariant: **a router alias must never reach the upstream.** Fail-open
// may forward a concrete, valid model, but an alias is not a model the
// upstream serves — forwarding it unrewritten is a guaranteed upstream 400
// (observed in production during a daemon roll: two `model=smart-router`
// requests reached LiteLLM while the daemon was unreachable). So when the
// daemon is down and the requested model IS a known alias, the proxy forwards
// the first cached candidate instead (deterministic: the daemon is the one
// that balances, and it is down), or fails closed when no fresh cache exists.
//
// The cache is refreshed from the daemon's `status` response (the same
// `routers` block `/api/status` and the events frames carry) on every
// successful daemon contact, and expires after `ttlMs` so a stale list is
// never trusted forever. Zero I/O of its own beyond `client.status()`; pure
// logic is testable with a fake client and an injected clock.

export const DEFAULT_ROUTER_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * @param {object} opts
 * @param {{ status: () => Promise<object|null> }} opts.client  a TanClient (or fake) with a `status()` surface
 * @param {number} [opts.ttlMs]  how long a refreshed candidate list stays usable (default 5 min)
 * @param {() => number} [opts.now]  injectable clock (tests)
 */
export function createRouterCache({ client, ttlMs = DEFAULT_ROUTER_CACHE_TTL_MS, now = Date.now } = {}) {
  // alias id -> { models: string[], at: number }
  let entries = new Map();
  let inFlight = null;
  let timer = null;

  /**
   * Pull the router config from the daemon. Called on successful daemon
   * contact only (start-up, every `registered` event, and periodically while
   * connected). Never throws: an unreachable daemon (or one too old to carry
   * `routers`) keeps whatever the cache already holds — the entries age out on
   * their own via `ttlMs`. Returns true when the cache was updated.
   */
  async function refresh() {
    if (inFlight !== null) return inFlight;
    inFlight = (async () => {
      try {
        const status = await client.status();
        if (status === null || typeof status !== 'object' || !Array.isArray(status.routers)) return false;
        const next = new Map();
        for (const router of status.routers) {
          if (router === null || typeof router !== 'object') continue;
          if (typeof router.id !== 'string' || router.id === '') continue;
          const models = Array.isArray(router.models) ? router.models.filter((m) => typeof m === 'string' && m !== '') : [];
          next.set(router.id, { models, at: now() });
        }
        entries = next;
        return true;
      } catch {
        return false; // daemon unreachable: keep what we have, let it expire
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  /**
   * What the degraded path may do with `alias`:
   *   `{ status: 'ok', model }` — a known alias with a fresh candidate list:
   *     forward `model`, the FIRST candidate (deterministic; the daemon is the
   *     one that balances, and it is down).
   *   `{ status: 'stale' }` — a known alias whose cached list aged out (or
   *     never carried a usable candidate): the caller must fail CLOSED. An
   *     alias must never reach the upstream, and guessing one is not on.
   *   `{ status: 'unknown' }` — never seen as a router alias: an ordinary
   *     model, which keeps today's fail-open behavior exactly.
   */
  function resolve(alias) {
    if (typeof alias !== 'string' || alias === '') return { status: 'unknown' };
    const entry = entries.get(alias);
    if (entry === undefined) return { status: 'unknown' };
    if (now() - entry.at > ttlMs) return { status: 'stale' };
    const model = entry.models[0];
    if (typeof model !== 'string' || model === '') return { status: 'stale' };
    return { status: 'ok', model };
  }

  /**
   * Keep the cache warm while the daemon is up: refresh at half the TTL so an
   * entry never ages out between refreshes. Unref'd — a queue must never be a
   * hard dependency for the process to exit (the repo's fail-open invariant).
   */
  function start(intervalMs = Math.max(100, Math.floor(ttlMs / 2))) {
    stop();
    timer = setInterval(() => { void refresh(); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { refresh, resolve, start, stop };
}

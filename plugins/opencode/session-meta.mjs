// take-a-number opencode plugin: session metadata (title, turn, call kind).
//
// The dashboard names a card after `sessionTitle`, with `description` under it,
// so an opencode card only looks like a dsh card once these come from opencode's
// own session data. Everything here is read through the SDK client opencode
// hands the plugin (`input.client`), duck-typed so this repo keeps zero runtime
// dependencies, and it is built to be disposable:
//
//   * cached per session (a title once, a turn per user message),
//   * bounded by `timeoutMs` (default 250 ms) — a slow server yields the cache,
//     never a slower model call,
//   * errors swallowed — a rejected or malformed lookup is simply "unknown",
//   * a failed lookup backs off, so a broken server costs one call, not all,
//   * the abandoned request is aborted, so a hung server cannot pile up work.
//
// With nothing known, `describe()` returns all-null and the gate falls back to
// the plugin's historical generic description. Fail-open is the whole point.

import { bounded, cleanTitle, kindForSession, KIND } from './naming.mjs';

const DEFAULTS = {
  // Hard ceiling on how long a model call waits for naming.
  timeoutMs: 250,
  // A real title is assumed to hold for this long before it is re-read.
  titleTtlMs: 30_000,
  // After any title attempt (hit or miss), do not try again for this long —
  // opencode fills the title a moment after the first call, so this is also
  // the retry pace while the session is still titled "New session - …".
  titleRetryMs: 3_000,
  // Turn re-read interval when the hook gives no message id to key on.
  turnTtlMs: 5_000,
  // After a FAILED turn lookup, the pause before the next user message retries.
  turnRetryMs: 1_000,
  // opencode returns the most recent `limit` messages; the current user
  // message is always inside that window, so a session longer than this is
  // counted from the window (a lower bound, never a wrong-high number).
  messagesLimit: 200,
  // Sessions remembered before the oldest is evicted.
  maxSessions: 64,
};

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The opencode SDK returns `{ data, error }`; a plain value is accepted too. */
function unwrap(res) {
  if (res === null || typeof res !== 'object') return undefined;
  if (res.error) return undefined;
  return 'data' in res ? res.data : res;
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isCompacting(info) {
  const time = isObject(info.time) ? info.time : {};
  return time.compacting !== undefined && time.compacting !== null;
}

/**
 * @param {object} deps
 * @param {object} [deps.client] the opencode SDK client from PluginInput
 * @param {() => number} [deps.now]
 * @param {number} [deps.timeoutMs] ceiling for one describe() lookup round
 */
export function createSessionMeta({ client, now = Date.now, ...options } = {}) {
  const cfg = {
    timeoutMs: positive(options.timeoutMs, DEFAULTS.timeoutMs),
    titleTtlMs: positive(options.titleTtlMs, DEFAULTS.titleTtlMs),
    titleRetryMs: positive(options.titleRetryMs, DEFAULTS.titleRetryMs),
    turnTtlMs: positive(options.turnTtlMs, DEFAULTS.turnTtlMs),
    turnRetryMs: positive(options.turnRetryMs, DEFAULTS.turnRetryMs),
    messagesLimit: positive(options.messagesLimit, DEFAULTS.messagesLimit),
    maxSessions: positive(options.maxSessions, DEFAULTS.maxSessions),
  };
  const api = isObject(client?.session) ? client.session : null;
  const canGet = api !== null && typeof api.get === 'function';
  const canCount = api !== null && typeof api.messages === 'function';
  const cache = new Map();

  function entryFor(sessionID) {
    let entry = cache.get(sessionID);
    if (entry === undefined) {
      while (cache.size >= cfg.maxSessions) cache.delete(cache.keys().next().value);
      entry = {
        title: null,
        titleAt: null,
        titleAttempt: null,
        titleJob: null,
        parentID: null,
        compacting: false,
        turn: null,
        turnMessageId: null,
        turnAt: null,
        turnFailAt: null,
        turnJob: null,
      };
      cache.set(sessionID, entry);
    }
    return entry;
  }

  function needsTitle(entry) {
    if (!canGet) return false;
    if (entry.titleAttempt !== null && now() - entry.titleAttempt < cfg.titleRetryMs) return false;
    if (entry.title === null || entry.titleAt === null) return true;
    return now() - entry.titleAt > cfg.titleTtlMs;
  }

  function needsTurn(entry, messageID) {
    if (!canCount) return false;
    const keyed = messageID !== undefined && messageID !== null;
    if (keyed && entry.turnMessageId === messageID) return false;
    if (!keyed && entry.turnAt !== null && now() - entry.turnAt < cfg.turnTtlMs) return false;
    if (entry.turnFailAt !== null && now() - entry.turnFailAt < cfg.turnRetryMs) return false;
    return true;
  }

  function withSignal(base, signal) {
    return isObject(signal) ? { ...base, signal } : base;
  }

  function fetchTitle(entry, sessionID, signal) {
    if (entry.titleJob !== null) return entry.titleJob;
    entry.titleAttempt = now();
    entry.titleJob = (async () => {
      const info = unwrap(await api.get(withSignal({ path: { id: sessionID } }, signal)));
      if (!isObject(info)) throw new Error('session.get returned no session');
      entry.title = cleanTitle(info.title);
      entry.parentID = typeof info.parentID === 'string' ? info.parentID : null;
      entry.compacting = isCompacting(info);
      entry.titleAt = now();
    })()
      .catch(() => {})
      .finally(() => {
        entry.titleJob = null;
      });
    return entry.titleJob;
  }

  function fetchTurn(entry, sessionID, messageID, signal) {
    if (entry.turnJob !== null) return entry.turnJob;
    entry.turnJob = (async () => {
      const list = unwrap(
        await api.messages(withSignal({ path: { id: sessionID }, query: { limit: cfg.messagesLimit } }, signal)),
      );
      if (!Array.isArray(list)) throw new Error('session.messages returned no list');
      let count = 0;
      let index = 0;
      for (const item of list) {
        const info = isObject(item) ? item.info : undefined;
        if (!isObject(info) || info.role !== 'user') continue;
        count += 1;
        if (messageID !== undefined && messageID !== null && info.id === messageID) index = count;
      }
      // The current user message is normally the last one in the window; if the
      // hook gave no id (or the window is shorter than the session) the count
      // of the window is the best available ordinal.
      const turn = index > 0 ? index : count;
      if (!(Number.isInteger(turn) && turn >= 1)) throw new Error('no user turn found');
      entry.turn = turn;
      entry.turnMessageId = messageID ?? null;
      entry.turnAt = now();
      entry.turnFailAt = null;
    })()
      .catch(() => {
        entry.turnFailAt = now();
      })
      .finally(() => {
        entry.turnJob = null;
      });
    return entry.turnJob;
  }

  /**
   * Naming for one outgoing call. Never rejects, never slower than `timeoutMs`.
   * @returns {Promise<{kind:string, sessionTitle:string|null, turn:number|null}>}
   */
  async function describe({ sessionID, messageID } = {}) {
    const unknown = { kind: KIND.unknown, sessionTitle: null, turn: null };
    if (typeof sessionID !== 'string' || sessionID === '' || (!canGet && !canCount)) return unknown;
    const entry = entryFor(sessionID);
    const jobs = [];
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (needsTitle(entry)) jobs.push(fetchTitle(entry, sessionID, controller?.signal));
    if (needsTurn(entry, messageID)) jobs.push(fetchTurn(entry, sessionID, messageID, controller?.signal));
    if (jobs.length > 0) {
      await bounded(Promise.allSettled(jobs), cfg.timeoutMs, undefined, () => controller?.abort());
    }
    const keyed = messageID !== undefined && messageID !== null;
    return {
      kind: kindForSession({ known: entry.titleAt !== null, parentID: entry.parentID, compacting: entry.compacting }),
      sessionTitle: entry.title,
      // A turn counted for a different user message is not this call's turn.
      turn: keyed ? (entry.turnMessageId === messageID ? entry.turn : null) : entry.turn,
    };
  }

  /** Fold a pushed opencode bus event (`session.created`/`session.updated`) in. */
  function observe(event) {
    const type = isObject(event) ? event.type : undefined;
    if (type !== 'session.created' && type !== 'session.updated') return;
    const properties = isObject(event.properties) ? event.properties : null;
    const info = properties === null ? null : properties.info;
    if (!isObject(info) || typeof info.id !== 'string') return;
    const entry = cache.get(info.id);
    if (entry === undefined) return; // a session this process is not gating
    const title = cleanTitle(info.title);
    if (title !== null) {
      entry.title = title;
      entry.titleAt = now();
    }
    entry.parentID = typeof info.parentID === 'string' ? info.parentID : null;
    entry.compacting = isCompacting(info);
    entry.titleAttempt = now();
  }

  return { describe, observe, configured: cfg, usable: canGet || canCount };
}

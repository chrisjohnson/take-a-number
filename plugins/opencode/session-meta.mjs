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
//   * abortable from the outside: the gate hands a signal in and cancels the
//     in-flight SDK requests when its own ceiling expires,
//   * errors swallowed — a rejected or malformed lookup is simply "unknown",
//   * a failed lookup backs off, so a broken server costs one call, not all.
//
// With nothing known, `describe()` returns all-null and the gate falls back to
// the plugin's historical generic description. Fail-open is the whole point.

import { bounded, cleanTitle, kindForSession, promptSnippet, KIND } from './naming.mjs';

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
  // How many messages opencode is asked for in the cheap first read. A window
  // that comes back full cannot prove an ordinal, so it is followed by one
  // unbounded read of the whole history (see userMessageIds).
  messagesLimit: 200,
  // User turns remembered per session before the oldest is dropped.
  turnCacheSize: 16,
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

/** The words the user typed: the first real text part (opencode's own synthetic and ignored parts are not theirs), as a snippet. */
function userText(item) {
  const parts = Array.isArray(item.parts) ? item.parts : [];
  for (const part of parts) {
    if (isObject(part) && part.type === 'text' && part.synthetic !== true && part.ignored !== true && typeof part.text === 'string') {
      const snippet = promptSnippet(part.text);
      if (snippet !== null) return snippet;
    }
  }
  return null;
}

/**
 * [{id, text()}] for every user message, oldest first. `text()` is the snippet of
 * what was typed (or null), computed only for the one message a call answers: a
 * long session full of large pasted prompts must not pay for all of them.
 */
function userMessages(list) {
  const out = [];
  for (const item of list) {
    const info = isObject(item) ? item.info : undefined;
    if (isObject(info) && info.role === 'user' && typeof info.id === 'string') out.push({ id: info.id, text: () => userText(item) });
  }
  return out;
}

/** Let the caller's abort (the gate's ceiling) cancel this call's lookups. */
function linkSignal(controller, signal) {
  if (controller === null || !isObject(signal)) return;
  if (signal.aborted === true) {
    controller.abort();
    return;
  }
  if (typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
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
    turnCacheSize: positive(options.turnCacheSize, DEFAULTS.turnCacheSize),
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
        // "the session was read" — decides whether the kind may be inferred,
        // which is not the same question as "a usable title is held".
        known: false,
        title: null,
        titleAt: null,
        titleAttempt: null,
        titleJob: null,
        parentID: null,
        compacting: false,
        turn: null,
        prompt: null,
        turnAt: null,
        turnFailAt: null,
        turnByMessage: new Map(),
        promptByMessage: new Map(),
        turnJobs: new Map(),
      };
      cache.set(sessionID, entry);
    }
    return entry;
  }

  function needsTitle(entry) {
    if (!canGet) return false;
    if (entry.titleAttempt !== null && now() - entry.titleAttempt < cfg.titleRetryMs) return false;
    if (!entry.known || entry.title === null) return true;
    return now() - entry.titleAt > cfg.titleTtlMs;
  }

  function needsTurn(entry, messageID) {
    if (!canCount) return false;
    const keyed = messageID !== undefined && messageID !== null;
    if (keyed && entry.turnByMessage.has(messageID)) return false;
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
      // Read counts as read whether or not it produced a usable title.
      entry.known = true;
      entry.parentID = typeof info.parentID === 'string' ? info.parentID : null;
      entry.compacting = isCompacting(info);
      entry.title = cleanTitle(info.title);
      if (entry.title !== null) entry.titleAt = now();
    })()
      .catch(() => {})
      .finally(() => {
        entry.titleJob = null;
      });
    return entry.titleJob;
  }

  /**
   * The user messages of a session (id + a snippet of what was typed), complete
   * or nothing. opencode's `session.messages` takes only `limit` and returns the
   * TAIL of the history (there is no `before`/cursor parameter), so a full window
   * means older messages were left out and an ordinal counted inside it would be
   * wrong. In that case the whole history is read once — still under the same
   * ceiling and abort — and the result is cached per user message, so it is not
   * a per-call cost.
   */
  async function userMessageList(sessionID, signal) {
    const window = unwrap(
      await api.messages(withSignal({ path: { id: sessionID }, query: { limit: cfg.messagesLimit } }, signal)),
    );
    if (!Array.isArray(window)) throw new Error('session.messages returned no list');
    if (window.length < cfg.messagesLimit) return userMessages(window);
    const full = unwrap(await api.messages(withSignal({ path: { id: sessionID } }, signal)));
    if (!Array.isArray(full)) throw new Error('session.messages returned no full history');
    return userMessages(full);
  }

  function rememberTurn(entry, messageID, turn, prompt) {
    entry.turn = turn;
    entry.prompt = prompt;
    entry.turnAt = now();
    entry.turnFailAt = null;
    if (messageID === undefined || messageID === null) return;
    entry.turnByMessage.set(messageID, turn);
    entry.promptByMessage.set(messageID, prompt);
    while (entry.turnByMessage.size > cfg.turnCacheSize) {
      const oldest = entry.turnByMessage.keys().next().value;
      entry.turnByMessage.delete(oldest);
      entry.promptByMessage.delete(oldest);
    }
  }

  /** One job per message id: two concurrent turns never share a counted result. */
  function fetchTurn(entry, sessionID, messageID, signal) {
    const key = messageID ?? null;
    const running = entry.turnJobs.get(key);
    if (running !== undefined) return running;
    const job = (async () => {
      const users = await userMessageList(sessionID, signal);
      // A message id that is not in the history (not persisted yet, or unknown)
      // yields no turn — never a plausible-looking guess.
      const turn = key === null ? users.length : users.findIndex((user) => user.id === key) + 1;
      if (!(Number.isInteger(turn) && turn >= 1)) throw new Error('no user turn found');
      rememberTurn(entry, key, turn, users[turn - 1].text());
    })()
      .catch(() => {
        entry.turnFailAt = now();
      })
      .finally(() => {
        entry.turnJobs.delete(key);
      });
    entry.turnJobs.set(key, job);
    return job;
  }

  /**
   * Naming for one outgoing call. Never rejects, never slower than `timeoutMs`,
   * and honours the caller's `signal` so the gate can cancel the lookups it is
   * no longer willing to wait for.
   * @returns {Promise<{kind:string, sessionTitle:string|null, turn:number|null, prompt:string|null}>}
   *   `prompt` is a snippet of the user message this call answers, for naming a call
   *   whose session has no title yet.
   */
  async function describe({ sessionID, messageID, signal } = {}) {
    const unknown = { kind: KIND.unknown, sessionTitle: null, turn: null, prompt: null };
    if (typeof sessionID !== 'string' || sessionID === '' || (!canGet && !canCount)) return unknown;
    const entry = entryFor(sessionID);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    linkSignal(controller, signal);
    // A caller that has already given up gets the cache, not more work.
    const abandoned = isObject(signal) && signal.aborted === true;
    const jobs = [];
    if (!abandoned) {
      if (needsTitle(entry)) jobs.push(fetchTitle(entry, sessionID, controller?.signal));
      if (needsTurn(entry, messageID)) jobs.push(fetchTurn(entry, sessionID, messageID, controller?.signal));
    }
    if (jobs.length > 0) {
      await bounded(Promise.allSettled(jobs), cfg.timeoutMs, undefined, () => controller?.abort());
    }
    const keyed = messageID !== undefined && messageID !== null;
    return {
      kind: kindForSession({ known: entry.known, parentID: entry.parentID, compacting: entry.compacting }),
      sessionTitle: entry.title,
      turn: keyed ? entry.turnByMessage.get(messageID) ?? null : entry.turn,
      prompt: keyed ? entry.promptByMessage.get(messageID) ?? null : entry.prompt,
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
    // The event proves the session exists and what it descends from, even when
    // it still carries the placeholder title.
    entry.known = true;
    entry.parentID = typeof info.parentID === 'string' ? info.parentID : null;
    entry.compacting = isCompacting(info);
    const title = cleanTitle(info.title);
    if (title === null) return; // no usable title: do not stall the real lookup
    entry.title = title;
    entry.titleAt = now();
    entry.titleAttempt = now();
  }

  return { describe, observe, configured: cfg, usable: canGet || canCount };
}

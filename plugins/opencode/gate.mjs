// take-a-number opencode plugin: the queue gate. Pure logic — inject a
// TanClient (or a fake with the same surface: acquire/waitFor/release/cancel)
// and you get a `gate()` that returns the headers for one outgoing LLM
// request. No opencode imports, no I/O: unit-testable.
//
// The gate ACQUIRES a dynamic lease and returns x-tan-client + x-tan-claim
// headers; the admission proxy checks the lease out via the claim token and
// RELEASES it when the forwarded response completes or aborts. The plugin
// never releases a grant — opencode 1.18.34 has no response hook, so release
// is proxy-owned. The one leak path (a granted lease whose request never
// reaches the proxy) is bounded by the daemon's grant-TTL sweep.
//
// Card naming mirrors dsh's plugin: an injected async
// `describe({sessionID, messageID, signal})` supplies `{kind, sessionTitle,
// turn}` from opencode's own session data, and the description is composed in
// dsh's format. The lookup is bounded, abortable and fault-swallowed: when it
// yields nothing the call keeps the generic `opencode · <agent>` label it
// always had. `provider` is deliberately NOT sent: the daemon reads it as an
// admission ROUTING key (queues.js queueFor falls back to it), never as card
// metadata, so sending it could move a call to another queue.

import { bounded, cleanTitle, describeCall, kindForAgent, promptSnippet, sanitizeText } from './naming.mjs';

const DEFAULT_ACQUIRE_TIMEOUT_MS = 600_000;
// How long a model the daemon called unmapped is left alone (discovery mode only).
const DEFAULT_UNMAPPED_TTL_MS = 60_000;
// Ceiling on the naming lookup, well inside the client's own ~300 ms fail-open.
const DEFAULT_DESCRIBE_TIMEOUT_MS = 250;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

export function createGate({
  tan,
  instance,
  queues,
  unmappedTtlMs = DEFAULT_UNMAPPED_TTL_MS,
  acquireTimeoutMs = DEFAULT_ACQUIRE_TIMEOUT_MS,
  describeTimeoutMs = DEFAULT_DESCRIBE_TIMEOUT_MS,
  now = Date.now,
  describe,
} = {}) {
  if (!tan) throw new Error('createGate needs a tan client');
  if (typeof instance !== 'string' || instance === '') throw new Error('createGate needs an instance name');
  // Which models are gated. Two modes:
  //   * `queues` is an array (even an empty one): the plugin's own view of the
  //     daemon's queue map. A model absent from it passes through with no
  //     round-trip, and one present here but absent there comes back `unlimited`
  //     and degrades to pass-through. The daemon stays authoritative.
  //   * `queues` omitted: nothing to keep in sync. Every model is offered to the
  //     daemon, which knows its own map; one it calls unmapped is remembered for
  //     `unmappedTtlMs` so it costs one round-trip a minute, not one a call.
  // The second is the default because the first, left unconfigured, gated
  // nothing at all and the cards were never named.
  const discover = !Array.isArray(queues);
  const mapped = new Set();
  if (!discover) for (const q of queues) for (const m of q?.models ?? []) if (typeof m === 'string' && m !== '') mapped.add(m);
  const unmappedUntil = new Map();

  function isGated(model) {
    if (!discover) return mapped.has(model);
    const until = unmappedUntil.get(model);
    if (until === undefined) return true;
    if (now() >= until) {
      unmappedUntil.delete(model);
      return true;
    }
    return false;
  }

  function rememberUnmapped(model) {
    if (!discover) return;
    // bounded: a stream of distinct model names must not grow this forever
    if (unmappedUntil.size >= 256) unmappedUntil.delete(unmappedUntil.keys().next().value);
    unmappedUntil.set(model, now() + unmappedTtlMs);
  }

  function claimHeaders(grant) {
    // A grant without a claim token cannot be claimed at the proxy; passing it
    // through (no headers) is the only safe move — never half-identify.
    return grant?.claimToken ? { 'x-tan-client': instance, 'x-tan-claim': grant.claimToken } : {};
  }

  /** Session naming: never throws, never later than `describeTimeoutMs`. */
  async function naming(sessionID, messageID) {
    if (typeof describe !== 'function') return {};
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      // The ceiling aborts the lookup: an abandoned naming round must not leave
      // SDK requests running behind the call that gave up on them.
      const meta = await bounded(
        describe({ sessionID, messageID, signal: controller?.signal }),
        describeTimeoutMs,
        {},
        () => controller?.abort(),
      );
      return isObject(meta) ? meta : {};
    } catch {
      return {};
    }
  }

  function fieldsFor({ model, sessionID, agent }, meta) {
    // Everything here is re-sanitised because `describe` is injectable and
    // opencode supplies the ids: whatever reaches the wire must be a
    // single-line, clamped string the daemon can echo verbatim without risking
    // the 64 KiB frame.
    // An opencode housekeeping agent (title, compaction, summary) names the call
    // better than the session can; otherwise the session decides the kind.
    const rawKind = kindForAgent(agent) ?? (typeof meta.kind === 'string' && meta.kind !== '' ? meta.kind : 'opencode');
    const kind = sanitizeText(rawKind) ?? 'opencode';
    // The session's own title when it has one; until then (opencode names a session
    // with a call that runs alongside the first turn) what the user asked for, so a
    // card is never headed by a bare process identity.
    const realTitle = cleanTitle(meta.sessionTitle);
    const title = realTitle ?? promptSnippet(meta.prompt);
    const turn = Number.isInteger(meta.turn) && meta.turn >= 1 ? meta.turn : null;
    // The agent name is what the old generic description carried; keep it
    // queryable in `meta` (stored and audited verbatim) now that the card reads
    // like dsh's.
    const who = sanitizeText(agent);
    const fields = { model, kind };
    const session = sanitizeText(sessionID);
    if (session !== null) fields.session = session;
    fields.description = describeCall({ kind, turn, title, agent: who });
    if (title !== null) fields.sessionTitle = title;
    if (turn !== null) fields.turn = turn;
    if (who !== null || (title !== null && realTitle === null)) {
      fields.meta = {};
      if (who !== null) fields.meta.agent = who;
      if (title !== null && realTitle === null) fields.meta.titleFrom = 'prompt'; // not the session's title: the user's words
    }
    return fields;
  }

  async function gate({ model, sessionID, agent, messageID } = {}) {
    if (typeof model !== 'string' || model === '') return {};
    if (!isGated(model)) return {};
    const meta = await naming(sessionID, messageID);
    const fields = fieldsFor({ model, sessionID, agent }, meta);
    let result;
    try {
      result = await tan.acquire(fields);
    } catch (error) {
      // Daemon refused (queue full, reject mode, protocol): fail open. The
      // proxy's hard path is the backstop for admission policy.
      if (error?.code === 'UNMAPPED_REJECTED') rememberUnmapped(model);
      return {};
    }
    if (result.status === 'degraded') return {};
    if (result.status === 'unlimited') {
      // Stale plugin map: the daemon says unmapped. Pass through and release
      // the synthetic lease at once (it counts against nothing).
      tan.release(result.leaseId);
      rememberUnmapped(model);
      return {};
    }
    if (result.status === 'granted') return claimHeaders(result);
    // Queued: long-poll to the grant, bounded so an abandoned call cannot hang
    // the turn forever (chat.headers carries no abort signal). On timeout:
    // cancel the waiter and pass through — the request then hard-queues at the
    // proxy (still gated, just unattributed).
    const deadline = now() + acquireTimeoutMs;
    const { waiterId } = result;
    for (;;) {
      if (now() >= deadline) {
        tan.cancel(waiterId);
        return {};
      }
      let w;
      try {
        w = await tan.waitFor({ waiterId });
      } catch {
        return {};
      }
      if (w.status === 'granted') return claimHeaders(w);
      if (w.status === 'degraded') {
        tan.cancel(waiterId);
        return {};
      }
      if (w.status === 'cancelled') return {};
      // 'still-queued': the long-poll expired; loop.
    }
  }

  return { gate };
}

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

import { bounded, cleanTitle, describeCall, kindForAgent, sanitizeText } from './naming.mjs';

const DEFAULT_ACQUIRE_TIMEOUT_MS = 600_000;
// Ceiling on the naming lookup, well inside the client's own ~300 ms fail-open.
const DEFAULT_DESCRIBE_TIMEOUT_MS = 250;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

export function createGate({
  tan,
  instance,
  queues = [],
  acquireTimeoutMs = DEFAULT_ACQUIRE_TIMEOUT_MS,
  describeTimeoutMs = DEFAULT_DESCRIBE_TIMEOUT_MS,
  now = Date.now,
  describe,
} = {}) {
  if (!tan) throw new Error('createGate needs a tan client');
  if (typeof instance !== 'string' || instance === '') throw new Error('createGate needs an instance name');
  // Plugin-side view of the daemon's queue map. The daemon stays authoritative:
  // a model absent here passes through with no round-trip, and a model present
  // here but absent there comes back `unlimited` and degrades to pass-through.
  const mapped = new Set();
  for (const q of queues) for (const m of q?.models ?? []) if (typeof m === 'string' && m !== '') mapped.add(m);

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
    const title = cleanTitle(meta.sessionTitle);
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
    if (who !== null) fields.meta = { agent: who };
    return fields;
  }

  async function gate({ model, sessionID, agent, messageID } = {}) {
    if (typeof model !== 'string' || model === '') return {};
    if (!mapped.has(model)) return {};
    const meta = await naming(sessionID, messageID);
    const fields = fieldsFor({ model, sessionID, agent }, meta);
    let result;
    try {
      result = await tan.acquire(fields);
    } catch {
      // Daemon refused (queue full, reject mode, protocol): fail open. The
      // proxy's hard path is the backstop for admission policy.
      return {};
    }
    if (result.status === 'degraded') return {};
    if (result.status === 'unlimited') {
      // Stale plugin map: the daemon says unmapped. Pass through and release
      // the synthetic lease at once (it counts against nothing).
      tan.release(result.leaseId);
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

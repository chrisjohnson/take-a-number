// take-a-number proxy: report one request's generation progress to the daemon,
// so the dashboard can chart tokens/sec and show prefill. Telemetry only — every
// path here is fire-and-forget and must never be able to affect the request.
//
// Reports are throttled leading + trailing: the first token goes out immediately
// (so the end of prefill is timestamped accurately), then at most one report per
// `flushMs`, carrying everything that arrived in between. Per request that is
// ~4 tiny messages a second on a loopback socket, however fast the model streams.

const NOOP = Object.freeze({ prefill() {}, tokens() {}, close() {} });

export function createProgressReporter({ client, leaseId, flushMs = 250 } = {}) {
  // A null lease (daemon down / fail-open) or a client without `progress` (a
  // fake in a unit test, an older client) reports nothing.
  if (!leaseId || typeof client?.progress !== 'function') return NOOP;
  let pending = 0;
  let cooldown = null;
  let closed = false;

  const send = () => {
    const tokens = pending;
    pending = 0;
    try {
      client.progress(leaseId, { tokens });
    } catch {
      // telemetry never disturbs the request
    }
  };
  const arm = () => {
    cooldown = setTimeout(() => {
      cooldown = null;
      if (pending > 0 && !closed) {
        send();
        arm();
      }
    }, flushMs);
    if (typeof cooldown.unref === 'function') cooldown.unref();
  };

  return {
    /** The request is out and no token has come back yet. */
    prefill() {
      try {
        client.progress(leaseId, { phase: 'prefill' });
      } catch {
        // telemetry
      }
    },
    /** `count` generated tokens just streamed through. */
    tokens(count) {
      if (closed || !(count > 0)) return;
      pending += count;
      if (cooldown === null) {
        send();
        arm();
      }
    },
    /** Flush what is pending. Call BEFORE releasing the lease (same socket, so ordered). */
    close() {
      if (closed) return;
      closed = true;
      if (cooldown !== null) {
        clearTimeout(cooldown);
        cooldown = null;
      }
      if (pending > 0) send();
    },
  };
}

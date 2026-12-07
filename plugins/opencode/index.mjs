// take-a-number opencode plugin (opencode 1.18.34, plain JS, zero runtime
// deps). Gates every model call through the take-a-number queue: the
// `chat.headers` hook acquires a dynamic lease and returns the claim headers;
// the admission proxy checks the lease out via the claim token and releases
// it when the forwarded response completes or aborts.
//
// Cards are named the way dsh names them: the session title and the user-turn
// ordinal come from opencode's own SDK client (`input.client`), cached per
// session and read under a hard 250 ms ceiling, so a card reads
// `interactive-chat · turn 7 · “Fix the deploy script”` instead of
// `opencode · build`. Every lookup is optional: no client, a slow server or a
// failed read falls back to the generic label.
//
// Fail-open everywhere: daemon down, unmapped model, stale map, or a plugin
// fault → no headers → the call proceeds (the proxy still gates). The plugin
// never releases a grant: 1.18.34 has no response hook, so release is
// proxy-owned and the only leak path is bounded by the daemon's grant TTL.

import { TanClient } from '../../client/index.mjs';
import { createGate } from './gate.mjs';
import { createSessionMeta } from './session-meta.mjs';

export const id = 'opencode-take-a-number';

function positiveOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const server = async (input, options = {}) => {
  if (options.enabled === false) return {};
  const instance = typeof options.instance === 'string' && options.instance !== '' ? options.instance : 'opencode';
  const tan = new TanClient({
    // undefined falls through to the client's own default: $TAN_SOCK / $TAN_TCP, then the built-ins
    sock: typeof options.sock === 'string' && options.sock !== '' ? options.sock : undefined,
    tcp: typeof options.tcp === 'string' && options.tcp !== '' ? options.tcp : undefined,
    harness: 'opencode',
    instance,
    capability: 'dynamic',
  });
  await tan.connect();
  // One knob, two ceilings: the lookup bounds itself AND the gate abandons (and
  // aborts) it after the same time, so a configured ceiling is never silently
  // cut down to the default.
  const metaTimeoutMs = positiveOr(options.metaTimeoutMs, 250);
  const meta = createSessionMeta({ client: input?.client, timeoutMs: metaTimeoutMs });
  const { gate } = createGate({
    tan,
    instance,
    queues: Array.isArray(options.queues) ? options.queues : [],
    acquireTimeoutMs: positiveOr(options.acquireTimeoutMs, 600_000),
    describeTimeoutMs: metaTimeoutMs,
    describe: (args) => meta.describe(args),
  });
  return {
    'chat.headers': async (hookInput, output) => {
      try {
        const headers = await gate({
          model: hookInput?.model?.id,
          sessionID: hookInput?.sessionID,
          agent: hookInput?.agent,
          messageID: hookInput?.message?.id,
        });
        output.headers = { ...(output.headers ?? {}), ...headers };
      } catch {
        // A plugin fault must never brick a model call: leave headers as-is.
      }
    },
    // opencode pushes the generated session title on the bus; folding it in
    // keeps a card named without spending a lookup on it.
    event: async ({ event } = {}) => {
      try {
        meta.observe(event);
      } catch {
        // naming is never worth failing a call over
      }
    },
    dispose: () => {
      tan.close();
    },
  };
};

export default { id, server };

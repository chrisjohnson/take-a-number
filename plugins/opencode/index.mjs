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
//
// The daemon is reached over its socket by default; with `http` (or $TAN_HTTP)
// configured it is reached over the network through the daemon's HTTP lease API
// instead, which is what a container or a remote box has. Same gate either way.

import { TanClient, TanHttpClient } from '../../client/index.mjs';
import { createGate } from './gate.mjs';
import { createSessionMeta } from './session-meta.mjs';

export const id = 'opencode-take-a-number';

function positiveOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Option, then environment, then the empty string (meaning: not configured). */
function configured(options, key, env) {
  const fromOptions = options[key];
  if (typeof fromOptions === 'string' && fromOptions !== '') return fromOptions;
  return typeof process.env[env] === 'string' ? process.env[env] : '';
}

/**
 * The model id the request will carry, which is what the proxy and the daemon's
 * queue map know it by. opencode's `model.id` is the provider's config KEY
 * (`default`), while `model.api.id` is the id sent on the wire when the config
 * overrides it (`"id": "mana-vault/default"`); with no override they are equal.
 * Gating on the key made every such model look unmapped and pass through ungated.
 */
export function wireModelId(model) {
  const wire = model?.api?.id;
  if (typeof wire === 'string' && wire !== '') return wire;
  return typeof model?.id === 'string' ? model.id : undefined;
}

export const server = async (input, options = {}) => {
  if (options.enabled === false) return {};
  const instance = typeof options.instance === 'string' && options.instance !== '' ? options.instance : 'opencode';
  const identity = { harness: 'opencode', instance, capability: 'dynamic' };
  // Where opencode runs with no route to the daemon's socket — a container, a pod
  // on another machine — point it at the daemon's HTTP port instead and the gate
  // is unchanged: the lease, the claim token and the proxy-side release all work
  // the same way (docs/network.md). Unset means the local socket, as always.
  const http = configured(options, 'http', 'TAN_HTTP');
  const tan = http === ''
    ? new TanClient({
      // undefined falls through to the client's own default: $TAN_SOCK / $TAN_TCP, then the built-ins
      sock: typeof options.sock === 'string' && options.sock !== '' ? options.sock : undefined,
      tcp: typeof options.tcp === 'string' && options.tcp !== '' ? options.tcp : undefined,
      ...identity,
    })
    : new TanHttpClient({
      url: http,
      token: configured(options, 'token', 'TAN_AUTH_TOKEN'),
      ...identity,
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
    // omitted = ask the daemon which models are queued; an array pins the plugin's own view
    queues: Array.isArray(options.queues) ? options.queues : undefined,
    unmappedTtlMs: positiveOr(options.unmappedTtlMs, 60_000),
    acquireTimeoutMs: positiveOr(options.acquireTimeoutMs, 600_000),
    describeTimeoutMs: metaTimeoutMs,
    describe: (args) => meta.describe(args),
  });
  return {
    'chat.headers': async (hookInput, output) => {
      try {
        const headers = await gate({
          model: wireModelId(hookInput?.model),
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

// take-a-number proxy: the admission gate in front of a litellm (or any
// OpenAI-compatible) upstream. Pipes bytes unmodified (SSE included) and adds
// one local round-trip to the take-a-number daemon per request. Compliant
// clients (x-tan-client header) forward on a lease they already reserved;
// everyone else is hard-queued with the request held open until their turn.
//
//   node proxy/main.js --upstream 127.0.0.1:4000 --listen 127.0.0.1:4140 \
//     --sock /run/take-a-number/tan.sock --instance tan-proxy
//
// Every flag has an environment variable (see --help); flag > env > default.

import http from 'node:http';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TanClient, TanError } from '../client/index.mjs';
import { createAdmitter } from './lib/admit.js';
import { createRouterCache, DEFAULT_ROUTER_CACHE_TTL_MS } from './lib/router-cache.js';
import { createTokenCounter } from './lib/sse-tokens.js';
import { createProgressReporter } from './lib/progress.js';
import { createUsageTap } from './lib/usage-tap.js';

const BODY_CAP = 64 * 1024 * 1024;
// A held lease whose response produces no bytes for this long is a hung
// generation (wedged worker, client stuck mid-stream). The proxy kills the
// upstream leg and releases the lease with reason "watchdog". 15 minutes of
// silence is far beyond any cold start, so a legitimate slow generation is
// never touched; the threshold is "no bytes", not "total duration".
const STALL_MS = 15 * 60 * 1000;
// Hop-by-hop headers never cross a proxy (RFC 7230 §6.1) plus host/content-length,
// which the proxy recomputes for the upstream leg.
const STRIP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailing-headers', 'transfer-encoding', 'upgrade', 'host', 'content-length',
  // Proxy-internal admission headers: never forwarded to the upstream model.
  'x-tan-client', 'x-tan-claim', 'x-tan-session',
]);

function parseArgs(argv) {
  const envStall = process.env.TAN_STALL_MS === undefined || process.env.TAN_STALL_MS === '' ? NaN : Number(process.env.TAN_STALL_MS);
  const envRouterCache = process.env.TAN_ROUTER_CACHE_MS === undefined || process.env.TAN_ROUTER_CACHE_MS === '' ? NaN : Number(process.env.TAN_ROUTER_CACHE_MS);
  const args = {
    upstream: process.env.TAN_UPSTREAM || '127.0.0.1:4000',
    listen: process.env.TAN_LISTEN || '127.0.0.1:4140',
    sock: process.env.TAN_SOCK || '/run/take-a-number/tan.sock',
    tcp: process.env.TAN_TCP || '127.0.0.1:4100',
    instance: process.env.TAN_INSTANCE || 'tan-proxy',
    stallMs: Number.isFinite(envStall) && envStall >= 0 ? envStall : STALL_MS,
    routerCacheMs: Number.isFinite(envRouterCache) && envRouterCache >= 0 ? envRouterCache : DEFAULT_ROUTER_CACHE_TTL_MS,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--help' || key === '-h') args.help = true;
    else if (key === '--upstream') { args.upstream = value; i += 1; }
    else if (key === '--listen') { args.listen = value; i += 1; }
    else if (key === '--sock') { args.sock = value; i += 1; }
    else if (key === '--tcp') { args.tcp = value; i += 1; }
    else if (key === '--instance') { args.instance = value; i += 1; }
    else if (key === '--stall-ms') {
      const ms = Number(value);
      args.stallMs = Number.isFinite(ms) && ms >= 0 ? ms : STALL_MS;
      i += 1;
    } else if (key === '--router-cache-ms') {
      const ms = Number(value);
      args.routerCacheMs = Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_ROUTER_CACHE_TTL_MS;
      i += 1;
    } else {
      process.stderr.write(`take-a-number proxy: unknown argument: ${key}\n`);
      process.exit(2);
    }
  }
  return args;
}

const HELP = `take-a-number admission proxy

usage: node proxy/main.js [options]

Sits in front of an OpenAI-compatible server and makes every request take a
number in the daemon's queue. Flag > environment variable > default.

  --upstream HOST:PORT  server to forward to          $TAN_UPSTREAM  (default 127.0.0.1:4000)
  --listen HOST:PORT    where the proxy accepts calls $TAN_LISTEN    (default 127.0.0.1:4140)
  --sock PATH           daemon UDS                    $TAN_SOCK      (default /run/take-a-number/tan.sock)
  --tcp HOST:PORT       daemon TCP fallback           $TAN_TCP       (default 127.0.0.1:4100)
  --instance NAME       identity the proxy registers  $TAN_INSTANCE  (default tan-proxy)
  --stall-ms MS         kill a generation that sends  $TAN_STALL_MS   (default 900000 = 15 min,
                        no bytes for this long                         0 disables)
  --router-cache-ms MS  how long the cached router  $TAN_ROUTER_CACHE_MS
                        config (alias -> candidates) stays
                        usable on the degraded path
                        (default 300000 = 5 min; 0 = never
                        trusted, aliases fail closed)
`;

function splitHostPort(value, fallbackPort) {
  const [host, port] = value.split(':');
  // port '0' is a valid (ephemeral) port and must not fall through to the default.
  const parsed = port === undefined || port === '' ? fallbackPort : Number(port);
  return { host: host || '127.0.0.1', port: Number.isFinite(parsed) ? parsed : fallbackPort };
}

function stripHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (STRIP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_CAP) {
        reject(new Error(`body exceeds ${BODY_CAP} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// The OpenAI-compatible `model` field selects the queue. Unparseable or absent
// means "unmapped" (forwarded without queueing a specific GPU). `stream: true`
// marks a request whose response will be an SSE token stream — the only kind
// whose tokens (and prefill) the proxy can watch happen in real time.
//
// `conversation` is the fallback session key (below) and `shape` the
// request-shape features (below), both computed in this same parse pass — no
// extra pass over the body.
function extractRequest(body) {
  if (body === null || body.length === 0) return { model: null, stream: false, conversation: null, shape: null, modality: null };
  try {
    const obj = JSON.parse(body.toString('utf8'));
    const shape = shapeFeatures(obj);
    return {
      model: obj && typeof obj.model === 'string' && obj.model !== '' ? obj.model : null,
      stream: obj?.stream === true,
      conversation: conversationKey(obj),
      shape,
      // Only claim a modality when the body actually carries messages; a
      // non-chat body (or an unparseable one) has no modality to report.
      modality: shape === null || shape.messageCount === 0 ? null : (shape.hasImage ? 'image' : 'text'),
    };
  } catch {
    return { model: null, stream: false, conversation: null, shape: null, modality: null };
  }
}

// Request-shape features for the router's audit trail, extracted in the SAME
// parse pass as everything above — no extra pass over the body. Counts and
// flags ONLY (character lengths, a message count, an image flag, two echoed
// request params): never prompt text, message contents or anything reversible
// — the audit stream lands on shared storage. Cheap by construction: one
// shallow walk of the messages array and `.length` on strings; no deep walks,
// no re-serialisation. The daemon records them verbatim on the `routed` event
// and NEVER reads them: routing behaviour is identical with or without them.
export function shapeFeatures(obj) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const messages = Array.isArray(obj.messages) ? obj.messages : null;
  let promptChars = 0;
  let hasImage = false;
  if (messages !== null) {
    for (const m of messages) {
      const content = m !== null && typeof m === 'object' ? m.content : undefined;
      if (typeof content === 'string') {
        promptChars += content.length;
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (part === null || typeof part !== 'object') continue;
          if (typeof part.text === 'string') promptChars += part.text.length;
          if (part.type === 'image_url' || part.type === 'image') hasImage = true;
        }
      }
    }
  }
  // The requested token cap, whichever spelling the caller used; null when
  // absent or not a number. The reasoning effort likewise: null when absent
  // or not a string/number. Both are echoed as given, never interpreted.
  const maxTokens = Number.isFinite(obj.max_tokens)
    ? obj.max_tokens
    : Number.isFinite(obj.max_completion_tokens)
      ? obj.max_completion_tokens
      : null;
  const effort = obj.reasoning_effort ?? obj.reasoningEffort;
  const reasoningEffort = typeof effort === 'string' || typeof effort === 'number' ? effort : null;
  return { promptChars, messageCount: messages === null ? 0 : messages.length, hasImage, maxTokens, reasoningEffort };
}

// Fallback conversation key for callers that carry no session metadata: most
// production traffic arrives here, non-compliant, and without a session key
// the router would flip a conversation between candidate models every turn —
// breaking the session-lock contract. Deterministic by construction: every
// turn of the same conversation carries the same FIRST user message, so the
// key is stable for the conversation and differs between conversations.
// Text parts only (a multimodal content array contributes its text parts);
// no user message or no text → no key (the caller simply has no affinity).
function conversationKey(obj) {
  const messages = obj?.messages;
  if (!Array.isArray(messages)) return null;
  const first = messages.find((m) => m !== null && typeof m === 'object' && m.role === 'user');
  if (first === undefined) return null;
  let text = null;
  const content = first.content;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter((part) => part !== null && typeof part === 'object' && (part.type === 'text' || typeof part.text === 'string'))
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('\n');
  }
  if (text === null || text === '') return null;
  return `conv-${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)}`;
}

// The single exception to "gate, not a transformer": when the daemon routed
// this request (the model was a router alias and the response carries the
// concrete candidate it chose), the forwarded body's `model` field becomes
// that candidate — the model the lease actually landed on. ONLY that one
// field changes; every other byte of the (already-buffered) JSON body is
// re-serialised verbatim. Fail-open: anything unexpected forwards the original
// body unchanged — the router is never a reason a call fails.
function rewriteModel(body, chosenModel) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return body;
    obj.model = chosenModel;
    return Buffer.from(JSON.stringify(obj), 'utf8');
  } catch {
    return body;
  }
}

// Pipe one request to the upstream and the response back, unmodified. Resolves
// (and calls onSettled exactly once with { stalled }) when the response
// finishes, the client goes away, the upstream errors, or the watchdog fires.
// Never throws.
//
// `onResponse(upstreamRes)` fires when the upstream's headers arrive and
// `onData(chunk)` for every response byte chunk, both observe-only (the bytes are
// piped unmodified either way; a throwing observer is ignored).
//
// `stallMs` (0 = off): a resettable silence timer on the response bytes. If no
// byte arrives for `stallMs`, the generation is declared hung: the upstream leg
// is destroyed (frees the GPU) and the settle is flagged `stalled`, so the
// caller can release the lease with a distinct, auditable reason.
function forward(req, res, body, upstream, { signal, onSettled, onResponse, onData, stallMs = 0 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stalled = false;
    let stallTimer = null;
    const clearStall = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      clearStall();
      try {
        onSettled?.({ stalled });
      } catch {
        // caller problem, not a forwarding problem
      }
      resolve();
    };
    const armStall = () => {
      if (stallMs <= 0) return;
      clearStall();
      stallTimer = setTimeout(() => {
        stallTimer = null;
        stalled = true;
        upstreamReq.destroy();
        // Cut the client's response cleanly: deliver the bytes seen so far,
        // then end, so the caller doesn't hang on a dead stream.
        if (res.headersSent && !res.writableEnded) res.end();
        settle();
      }, stallMs);
      if (typeof stallTimer.unref === 'function') stallTimer.unref();
    };
    if (signal?.aborted) {
      settle();
      return;
    }
    const upstreamReq = http.request(
      { host: upstream.host, port: upstream.port, method: req.method, path: req.url, headers: stripHeaders(req.headers), agent: upstream.agent },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, stripHeaders(upstreamRes.headers));
        try {
          onResponse?.(upstreamRes);
        } catch {
          // observer problem, not a forwarding problem
        }
        upstreamRes.pipe(res);
        upstreamRes.on('data', (chunk) => {
          armStall();
          try {
            onData?.(chunk);
          } catch {
            // observer problem, not a forwarding problem
          }
        });
        upstreamRes.on('end', settle);
        upstreamRes.on('close', settle);
      },
    );
    upstreamReq.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ error: 'upstream_error', message: String(error?.message ?? error) }));
      settle();
    });
    if (signal) signal.addEventListener('abort', () => { upstreamReq.destroy(); settle(); }, { once: true });
    res.on('close', () => { upstreamReq.destroy(); settle(); });
    armStall();
    upstreamReq.end(body);
  });
}

function health(res, { degraded, startedAt }) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, degraded, uptimeMs: Date.now() - startedAt }));
}

export async function startProxy({
  upstream, listen, sock, tcp, instance, stallMs = STALL_MS, routerCacheMs = DEFAULT_ROUTER_CACHE_TTL_MS,
  client = new TanClient({ sock, tcp, harness: 'tan-proxy', instance, degradedAfterMs: 500 }),
} = {}) {
  const up = splitHostPort(upstream, 4000);
  const agent = new http.Agent({ keepAlive: true });
  // The daemon's router config (alias -> candidates), cached while the daemon
  // is reachable: the degraded path needs it to keep the invariant that a
  // router alias never reaches the upstream (see lib/router-cache.js).
  const routerCache = createRouterCache({ client, ttlMs: routerCacheMs });
  const admit = createAdmitter({ client, routerCache });
  const startedAt = Date.now();

  await client.connect();
  // Refresh on every successful daemon contact: now, on each (re)register,
  // and periodically while connected (an unref'd interval at half the TTL).
  void routerCache.refresh();
  client.on('registered', () => { void routerCache.refresh(); });
  routerCache.start();

  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/health')) {
      return health(res, { degraded: client.degraded, startedAt });
    }
    const controller = new AbortController();
    // Client abort = the response connection closes before we finished writing.
    // (req's 'close' fires on normal body consumption, so it is the wrong signal.)
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    let body = Buffer.alloc(0);
    try {
      body = await readBody(req);
    } catch {
      if (!res.headersSent) res.writeHead(413, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'body_too_large' }));
    }
    const { model, stream, conversation, shape, modality } = extractRequest(body);
    // Self-identification, not a secret: the client's instance name (e.g. "web"),
    // matching the instance it registered with the take-a-number daemon.
    const instance = typeof req.headers['x-tan-client'] === 'string' ? req.headers['x-tan-client'] : null;
    // Dynamic clients also present the one-time claim token minted at grant
    // (x-tan-claim). Static clients omit it; the daemon ignores it for them.
    const claimToken = typeof req.headers['x-tan-claim'] === 'string' && req.headers['x-tan-claim'] !== '' ? req.headers['x-tan-claim'] : undefined;
    // Session affinity key for routed models (optional): the daemon keeps a
    // session's candidate within the router's TTL. Never forwarded upstream.
    // Callers that present none get the deterministic conversation fingerprint
    // above — a conversation must not flip models between turns.
    const session = typeof req.headers['x-tan-session'] === 'string' && req.headers['x-tan-session'] !== ''
      ? req.headers['x-tan-session']
      : conversation ?? undefined;
    try {
      // `shape`/`modality` ride the same admission call as the session: the
      // daemon records the shape features verbatim on the `routed` audit event
      // (the router classifier dataset) and the modality on the grant. Both
      // are optional — an older proxy sends neither and nothing changes.
      const decision = await admit({ model, instance, claimToken, session, shape, modality, signal: controller.signal });
      const leaseId = decision.leaseId;
      // Degraded + router alias: the daemon is down, so there is no decision
      // to rewrite with — but an alias must never reach the upstream. The
      // admitter resolved a cached candidate instead (or threw
      // ROUTER_UNAVAILABLE, below). Make the fallback visible in the log.
      if (decision.degradedFallback === true && typeof decision.chosenModel === 'string') {
        // eslint-disable-next-line no-console
        console.error(`take-a-number proxy: daemon unreachable — router alias "${model}" forwarded to cached candidate "${decision.chosenModel}" (no queueing; an alias must never reach the upstream)`);
      }
      // Routed request: the daemon chose a concrete candidate for the router
      // alias the body carries. Rewrite that ONE field before forwarding, so
      // the upstream sees the model the lease landed on.
      if (typeof decision.chosenModel === 'string' && decision.chosenModel !== '' && decision.chosenModel !== model) {
        body = rewriteModel(body, decision.chosenModel);
      }
      // Generation telemetry for the dashboard's tok/s graph. Streaming requests
      // only: a non-streaming response arrives in one piece, so there is nothing
      // to watch until it is over. From the moment the request goes out until the
      // first token comes back the call is in PREFILL.
      // An unmapped model (source 'unlimited') has no queue to chart.
      const progress = stream && decision.source !== 'unlimited' ? createProgressReporter({ client, leaseId }) : null;
      let counter = null;
      // Outcome tap for NON-streaming (JSON) responses: a bounded copy of the
      // bytes the proxy is piping anyway, parsed once at settle for
      // `usage.completion_tokens` / `finish_reason`. Gated on a live lease:
      // with no lease there is no release to carry an outcome (fail-open path
      // stays byte-identical to before). Counts and enums only — never text.
      let tap = null;
      progress?.prefill();
      await forward(req, res, body, { ...up, agent }, {
        signal: controller.signal,
        stallMs,
        onResponse: (upstreamRes) => {
          // Only an SSE body is a token stream; an upstream error (JSON 4xx/5xx)
          // is not, and stays "prefill" until the lease is released.
          // A compressed body cannot be read as text, so it is not counted either.
          const sse = String(upstreamRes.headers['content-type'] ?? '').includes('text/event-stream');
          const plain = !upstreamRes.headers['content-encoding'] || upstreamRes.headers['content-encoding'] === 'identity';
          if (progress !== null && sse && plain) {
            counter = createTokenCounter();
          } else if (!sse && plain && leaseId) {
            tap = createUsageTap();
          }
        },
        onData: (chunk) => {
          if (counter !== null) {
            const count = counter.push(chunk);
            if (count > 0) progress.tokens(count);
          } else if (tap !== null) {
            tap.push(chunk);
          }
        },
        onSettled: ({ stalled }) => {
          // Flush pending tokens first: same socket as the release, so ordered.
          progress?.close();
          // What the response said about its own outcome: the streaming counter's
          // tally (exact `usage` when the upstream sent one, else chunk count),
          // or the one parse of a non-streaming JSON body. Null when neither is
          // available — absence is normal and the release simply omits the fields.
          const outcome = counter !== null ? counter.outcome() : tap !== null ? tap.outcome() : null;
          // A watchdog kill releases with its own reason so the audit can tell
          // a hung-generation abort from a normal settle.
          if (leaseId) client.release(leaseId, stalled ? 'watchdog' : undefined, outcome);
        },
      });
    } catch (error) {
      if (error?.code === 'ABORTED') return; // client went away; nothing left to send
      // A router alias with no fresh cached candidate list: fail CLOSED with
      // a clear 503. Forwarding the alias would guarantee an upstream 400.
      const routerUnavailable = error instanceof TanError && error.code === 'ROUTER_UNAVAILABLE';
      if (!res.headersSent) res.writeHead(routerUnavailable ? 503 : 502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: routerUnavailable ? 'router_unavailable' : 'proxy_error', message: String(error?.message ?? error) }));
    }
  });

  const { host, port } = splitHostPort(listen, 4140);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  // eslint-disable-next-line no-console
  console.error(`take-a-number proxy: listening on ${listen}, upstream ${upstream}, instance "${instance}"`);
  return {
    server,
    client,
    routerCache,
    close: () => new Promise((resolve) => {
      agent.destroy();
      routerCache.stop();
      client.close();
      server.close(() => resolve());
    }),
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  startProxy(args).catch((error) => {
    // eslint-disable-next-line no-console
    console.error('take-a-number proxy failed to start:', error);
    process.exit(1);
  });
}

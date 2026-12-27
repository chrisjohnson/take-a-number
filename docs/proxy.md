# Admission proxy

Client-side plugins make queueing **opt-in per harness**. Anything else that talks to your
model server directly — a raw `curl`, another agent, a benchmark — would bypass the queue
and trample the GPU. The admission proxy closes that gap: it sits in front of an
OpenAI-compatible server (LiteLLM, vLLM, llama.cpp server, Ollama's `/v1`, …) and makes
queueing **mandatory for every request**, while keeping two entry postures that share one
FIFO queue.

```
 client ──► proxy :4140 ──► your model server :4000
               │
               └── daemon (UDS): checkout / acquire / release / progress
```

- **Compliant clients** have already reserved their turn in the daemon (they idle their own
  loop while they wait). Their request carries an `x-tan-client: <instance>` header; the proxy
  `checkout`s the matching held lease and forwards it straight through. No second acquire,
  no double counting.
- **Non-compliant clients** send a normal request. The proxy `acquire`s a lease on their
  behalf and **holds the HTTP request open** until their turn, then forwards. To the caller
  it is just a slow response.

The proxy is a **gate, not a transformer**: request and response bytes pass through
unmodified (SSE token streams included). The single exception is a [routed](configuration.md#routers-model-aliases)
request — when the daemon resolves a router alias to a concrete candidate, the proxy
rewrites that one `model` field in the (already-buffered) request body to the candidate
before forwarding; everything else, byte for byte, is untouched. It adds one local
round-trip to the daemon per request, about 0.4 ms measured (`test/proxy-perf.test.js`
asserts a generous bound on every test run).

```sh
node proxy/main.js --upstream 127.0.0.1:4000 --listen 127.0.0.1:4140
```

Flags and environment variables: [configuration](configuration.md#proxy).

## Behaviour

- **Model selection.** The `model` field of the (buffered, ≤ 64 MB) JSON body selects the
  queue, using the daemon's own model→queue map. Missing or unparseable model = unmapped.
- **Compliant admission.** `x-tan-client: <instance>` (plus `x-tan-claim: <token>` for
  dynamic clients) and a mapped model → `checkout`. The instance name is the client's
  self-identity, the name it registered with the daemon; it is not a secret. What admits the
  request depends on the identity's registered **capability**:
  - **static** (the default; for callers that cannot inject a per-call header): admitted by
    identity alone, **one request per grant**. The first request claims the held lease, a
    second falls to the hard queue. Name spoofing is possible but visible in the audit, and
    your model server's own API key is still the security layer.
  - **dynamic** (callers that can present a header): the daemon mints a **one-time claim
    token** at grant, valid for 30 s. The client presents it as `x-tan-claim`; the daemon
    validates and consumes it. A missing, lapsed or wrong token falls to the hard queue.
- **Grant TTL.** A granted slot not claimed within 30 s is freed back to the queue.
  In-flight and unlimited leases are exempt.
- **Hard queue / unmapped.** `acquire` (a real lease for a mapped model, an unlimited lease
  for an unmapped one), long-poll until granted, forward, release when the response settles.
- **Routed models.** A request whose `model` is a configured [router](configuration.md#routers-model-aliases)
  alias is decided by the daemon before admission: the lease lands on the chosen candidate's
  queue, the grant/checkout response carries `chosenModel`, and the proxy rewrites that
  single `model` field in the forwarded body to match. An optional `x-tan-session: <key>`
  header rides to the daemon as the acquire's `session` metadata, which is what session
  affinity keys on (it is stripped before forwarding, like the other `x-tan-*` headers). A
  router failure never fails the call: the request degrades to its unmapped handling.
- **Conversation fingerprint.** Most traffic arrives non-compliant — no `session` metadata —
  and a conversation that flips between candidate models every turn breaks the session-lock
  contract. So when no `x-tan-session` header is present and the (already-buffered) JSON body
  carries a `messages` array, the proxy derives a key in that same parse pass:
  `session = "conv-" + sha256(<first user message text, text parts only>).slice(0, 16)`.
  Every turn of a conversation carries the same first user message → the same key → the
  daemon's affinity keeps the conversation on one candidate; different conversations differ.
  Compliant clients that send `session` themselves are untouched, and a body without a user
  message gets no key (each call decides fresh).
- **Request-shape features.** In that same parse pass the proxy also extracts cheap
  aggregate shape features of the request — `promptChars` (total content length, text
  parts only), `messageCount`, `hasImage`, the requested `maxTokens` and
  `reasoningEffort` — and rides them to the daemon on the admission call. The daemon
  records them verbatim on the `routed` audit event (the dataset a future content-aware
  router classifier trains on — they cannot be backfilled) and derives the grant's
  `modality` (`text` vs `image`) from the same data. **Counts and flags only — never
  prompt text or anything reversible**, because the audit stream lands on shared
  storage. They are recorded, never read: the routing decision is identical with or
  without them, and an older proxy that sends none keeps working unchanged.
- **Fail-open.** Daemon unreachable → forward without queueing (logged). The one
  exception is the invariant **a router alias never reaches the upstream**: an alias is
  not a model the upstream serves, so forwarding it unrewritten is a guaranteed 400.
  While the daemon is reachable the proxy caches its router config (alias → candidates,
  from `status`/`/api/status`, `--router-cache-ms`, default 5 min) and, on the degraded
  path, forwards the **first cached candidate** for a requested alias (logged, body
  rewritten like any routed request). With no fresh cached list for that alias the proxy
  **fails closed**: a 503 `router_unavailable` and nothing forwarded. An ordinary model
  keeps the plain fail-open behavior exactly.
- **Abort.** A client that goes away while queued cancels its waiter. While forwarding, the
  upstream leg is destroyed and the lease released.
- **Watchdog.** A held lease whose response produces **no bytes for 15 minutes** (a wedged
  worker, a client stuck mid-stream) is a hung generation. The proxy kills the upstream leg,
  ends the client's response cleanly and releases the lease with the audited reason
  `watchdog`. The threshold is *no bytes*, not *total duration*, so long generations are
  never touched. Tune with `--stall-ms` (0 disables).
- **`/healthz`** returns 200 for health checks and is never queued.

`release` is idempotent, so split ownership is safe: the proxy releases when the forwarded
request settles and a compliant client may also release its own lease; the second one is
a no-op.

## Throughput telemetry

Only the proxy sees the response stream, so for **streaming** requests (`"stream": true`) it
watches the SSE bytes as they pass (still unmodified) and sends `progress` messages to the
daemon: `prefill` when the request goes out, then batched token counts (≤ 4 messages/s per
request). That feeds the dashboard's tokens-per-second graph.

A **token is one SSE chunk that carries generated text** (content, reasoning or tool-call
deltas). Servers emit one chunk per token, so this is an approximation by design; a server
that batches several tokens per chunk reads low. Non-streaming requests and calls that do
not go through the proxy report nothing, and telemetry is fire-and-forget: it can never
block or fail a call.

## Outcome proxies

Throughput says how fast a call ran; it does not say how much work the time bought. So
the proxy also reads each completed response's **outcome** and sends it to the daemon on
the release it already makes: `tokensOut` — the generated token count — and `finishReason`
(a short enum like `stop`, never content). With `runMs` on the same `released` audit
event, that is tokens/second per call for free, and it separates "this box is slower"
from "this box was worse": the same model on a slower GPU produces the same `tokensOut`
in more milliseconds.

- **Streaming:** the SSE watcher already parses every chunk for the throughput graph.
  The exact count comes from the upstream's `usage.completion_tokens` when it sends one
  (the usage trailer); without it, the chunk count stands in. No second parser: the same
  parse that counts tokens reads these two fields.
- **Non-streaming:** the response JSON is tapped once (a bounded copy of the bytes being
  piped anyway, 4 MiB cap) and parsed once at settle for `usage.completion_tokens` and
  `choices[0].finish_reason`.
- **Neither available → nothing.** `tokensOut`/`finishReason` are optional fields on the
  release; when the outcome is unobservable the release carries neither and the `released`
  event is exactly what an older proxy produced. Counts and enums only — response text is
  never kept, and the fields are recorded verbatim, never read by any routing decision.

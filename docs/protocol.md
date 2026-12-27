# Protocol

This is the wire contract between the daemon and its clients. Adding fields is
backwards compatible; renaming or removing one is a breaking change (bump the major/minor
version and say so in the release notes).

Newline-delimited JSON over a Unix socket (preferred) or TCP (same protocol; the TCP
port also serves HTTP, which the daemon tells apart by the first line of the connection).
Every request carries a client-chosen `id`; the response echoes it. A caller that can do
neither — it is in a container, on another machine — speaks the same requests as JSON over
HTTP instead; see [the lease routes](#lease-routes) and [network.md](network.md).

The first request on a connection must be `register`. **Identity lifetime is connection
lifetime**: when a connection dies, its leases are released and its waiters cancelled,
immediately. There are no TTL timers in the state machine, so a crashed process cannot
hold a slot. An HTTP lease session has no connection to close, so it carries an idle
deadline instead, swept outside the state machine ([network.md](network.md#session-lifetime)).

| request         | response (when ok) |
| --------------- | ------------------ |
| `register`      | `{ identityId }`. First message on a connection; carries `harness`, `instance`, `pid`, `host`, `user`, `version` and `capability` (`static` default, or `dynamic`). |
| `acquire`       | `{ status: 'granted', leaseId, queue, claimToken?, chosenModel? }` · `{ status: 'queued', waiterId, queue, position, chosenModel? }` · `{ status: 'unlimited' }`. `chosenModel` appears when the requested model was a [router](#routers) alias: the concrete candidate the daemon chose before admission. |
| `wait`          | long-poll, ≤ 25 s: `{ status: 'granted', leaseId, queue, waitedMs, claimToken?, chosenModel? }` · `{ status: 'still-queued', position }` · `{ status: 'cancelled' }`. |
| `release`       | `{ released }`. Idempotent: a second release is a no-op. An optional `reason` string is audited verbatim (default `released`; the proxy sends `watchdog` for a hung generation). Optional outcome fields — `tokensOut` (non-negative integer: the generated token count, from the upstream's `usage.completion_tokens` or the proxy's counted stream) and `finishReason` (short enum, e.g. `stop`) — are validated and audited verbatim on the `released` event; absent when the caller could not observe them. Counts and enums only, never response text. |
| `checkout`      | `{ leaseId, queue, chosenModel? }` · `{ leaseId: null }`. Admit a request by `(model, instance[, token])`; used by the [proxy](proxy.md). `chosenModel` appears when the held lease was a [router](#routers) decision. |
| `cancel`        | `{ cancelled }`. Cancels one waiter. |
| `force-release` | `{ released }`. Operations: free a stuck lease. |
| `status`        | full snapshot: `queues` (active leases, waiters, throughput), `identities`, `totals`, `settings`, `routers` (the configured model aliases: `id`, `models`, `policy`). |
| `progress`      | `{ applied }`. Generation telemetry for a held lease: `{ leaseId, phase?: 'prefill', tokens?: n }`. Sent by the proxy as a response streams; not audited; harmless (`applied: false`) for an unknown or released lease. |
| `events`        | the connection becomes an NDJSON status stream (150 ms coalesced, with keep-alives). |
| `set-limits`    | reconfigure queues live (`queues`, `queueLimit`, `unmapped`, `routers`) and persist to the config file. A queue entry without `models` keeps the models it already serves; one without `title` keeps its display title (`""` clears it). A body without `routers` keeps the configured routers. |

Responses are `{ id, ok: true, ...fields }`; errors are `{ id, ok: false, error: { code, message, details? } }`. Codes include
`QUEUE_FULL`, `UNMAPPED_REJECTED`, `NO_SUCH_QUEUE`, `NO_SUCH_WAITER`, `BAD_REQUEST`,
`BAD_CONFIG`.

## Call metadata

`acquire` carries metadata that is stored, echoed in `status` and written to the audit log
**verbatim**; the daemon never interprets it:

| field | notes |
| --- | --- |
| `model` | selects the queue |
| `kind` | open string, e.g. `interactive-chat`, `set-title`, `compaction`, `subagent`, `judge`, `generate`, `image-gen`, `call` |
| `description` | free text, clamped to 160 characters, e.g. `interactive-chat · turn 7 · "Fix the deploy script"` |
| `session`, `sessionTitle`, `turn` | which conversation the call belongs to. `session` may be proxy-derived for a caller that presents none: a `conv-` fingerprint of the conversation's first user message, so routed conversations keep their candidate across turns (see [proxy.md](proxy.md#behaviour)). |
| `modality` | `text` · `image` · `embedding` · `other` |
| `meta` | free-form object |
| `shape` | optional request-shape features the [admission proxy](proxy.md) records for router decisions: `{ promptChars, messageCount, hasImage, maxTokens, reasoningEffort }` — counts and flags only, **never prompt text** (the audit stream lands on shared storage). Stored and audited verbatim on the `routed` event; never read by the routing decision. Absent for callers that present none (e.g. an older proxy). |

## Routers

A config [`routers`](configuration.md#routers-model-aliases) entry names a model alias the
daemon resolves to one concrete candidate model **before admission**, so the lease lands on
the chosen candidate's queue and the concrete queue's limits still apply. Two wire additions
come with it, both optional fields — adding fields is backwards compatible, as at the top of
this document:

- **`chosenModel`** (string) on grant-bearing responses — `acquire` granted/queued, `wait`
  granted, `checkout` — when the request was routed: the concrete candidate the decision
  picked. The admission proxy rewrites the forwarded request body's single `model` field to
  it ([proxy.md](proxy.md)); other clients may ignore it.
- **`routed`** audit event, written at decision time:
  `{"event":"routed","router":"<id>","requested":"<alias>","chosen":"<model>","reason":"affinity|alternate|fixed|queue|router_error","session":"...","turn":N,"kind":"...","shape":{"promptChars":N,"messageCount":N,"hasImage":bool,"maxTokens":N|null,"reasoningEffort":"..."|null},"slotsFree":{"<queueId>":N,...}}`
  — `session`/`turn`/`kind`/`shape` are omitted when the acquire metadata did not carry them, and
  `slotsFree` snapshots the free slots of the candidate queues at decision time
  (`null` = unlimited).

The decision itself (session affinity, the fixed/alternate policies, the fewest-waiters
fallback) and its fail-open behaviour are described in
[configuration.md](configuration.md#how-the-choice-is-made). A router failure never fails a
call: it degrades to the request's unmapped handling and is audited with reason
`router_error`.

## Fail-open

When the daemon is unreachable, `acquire` degrades to an un-gated pass-through after
~300 ms instead of blocking (`{ leaseId: null }` from the client library). The queue is an
optimisation, never a dependency for a model call.

## HTTP API

On the TCP port, with `?token=…` required when an auth token is set (the dashboard page,
its static assets and `/metrics` stay open):

| route | |
| --- | --- |
| `GET /` , `GET /static/*` | the dashboard |
| `GET /metrics` | Prometheus text format, see [deployment](deployment.md#metrics) |
| `GET /api/status` | the same snapshot as the `status` request |
| `GET /api/events` | NDJSON stream of status frames |
| `GET /api/audit?limit=N` | newest-first audit events |
| `POST /api/cancel` `{ waiterId }` | cancel a waiter |
| `POST /api/force-release` `{ leaseId }` | free a lease |
| `POST /api/set-limits` | same body as the `set-limits` request |

### Lease routes

`POST /api/lease/{open,acquire,wait,release,cancel,close}` carry the requests above to a
client that has no route to the socket — a container, another machine. Each takes a JSON
body with the protocol request's fields and answers with its response fields, unwrapped
(the `{ id, ok }` envelope is a framing detail of NDJSON); a refusal is a 4xx carrying
`{ error: { code, message } }` with the same code the socket would have used
(`QUEUE_FULL`/`TOO_MANY_SESSIONS` → 429, `UNMAPPED_REJECTED` → 403, `NO_SUCH_WAITER` → 404,
a session that is gone → 410). `open` is bounded by the daemon's `--max-http-sessions`.
`checkout` is not among them: claiming a lease stays the admission proxy's job.

The token is also accepted as `Authorization: Bearer <token>`, which is how a network
client should send it. See [network.md](network.md) for the design and the session
lifetime these routes need.

# Architecture

```
                 ┌────────────────────────── daemon ──────────────────────────┐
 chat app ─┐     │  UDS  /run/take-a-number/tan.sock   (protocol)              │
 agent ────┼ tan ├─ TCP  127.0.0.1:4100 (protocol + HTTP API + dashboard)      │
 opencode ─┤ client                                                            │
 tan CLI ──┘     │  one FIFO per queue · leases · identities · audit           │
                 └───────────────────────────▲─────────────────────────────────┘
                                             │ checkout / acquire / release / progress
                          ┌──────────────────┴─────────────┐
 any HTTP client ────────►│ admission proxy (proxy/main.js) ├──► OpenAI-compatible server
 (curl, agents, benches)  └─────────────────────────────────┘
```

## Components

| path | what |
| --- | --- |
| `daemon/lib/queues.js` | the state machine: queues, leases, waiters, identities. Pure; no I/O, no timers. |
| `daemon/lib/protocol.js` | connection protocol, long-polls, the event feed |
| `daemon/lib/config.js` | queue config parsing and validation |
| `daemon/lib/throughput.js` | per-queue tokens/s, busy and prefill ring (500 ms buckets) |
| `daemon/lib/http.js` | HTTP surface: dashboard, JSON API, lease API, optional token auth |
| `daemon/lib/metrics.js` | Prometheus exposition, rendered by hand |
| `daemon/lib/audit.js` | append-only JSONL audit, 14-day retention |
| `daemon/main.js` | entrypoint: UDS + TCP, routing by first line, lifecycle, the sweeps |
| `client/index.mjs` | `TanClient` (UDS/TCP), `TanHttpClient` (HTTP) and `withLease` (zero dependencies) |
| `proxy/` | the admission proxy; `lib/admit.js` is its pure admission decision |
| `plugins/opencode/` | an [opencode](https://opencode.ai) plugin that gates its calls |
| `bin/tan` | CLI: `status`, `acquire`, `tail`, `force-release`, `version` |
| `dashboard/` | static dashboard, served by the daemon; `sim.js` is its offline simulator |

## Invariants

These are what the test suite protects; changes should not weaken them.

1. **Identity lifetime = connection lifetime.** Close ⇒ leases released, waiters cancelled.
   No TTL timers anywhere in the state machine, so a crashed process frees its slots without
   a clock. (The daemon runs one coarse sweep that frees *granted-but-never-claimed* slots,
   outside the state machine.) An HTTP lease session has no connection, so it is retired by
   that same sweep once it has been quiet for two minutes *and* holds no lease — which is
   what keeps the clock from ever cutting a live call short. Socket identities stay
   connection-owned. See [network.md](network.md#session-lifetime).
2. **Fail-open.** The client degrades to pass-through when the daemon is down (~300 ms).
   The queue is never a hard dependency for a model call.
3. **Strict FIFO per queue.** No preemption, no priorities. Draining only promotes the head
   of the line.
4. **A drain-promoted lease keeps its own id** and can be released by it.
5. **Tearing down an identity cancels its waiters before releasing its leases**, so a drain
   never re-promotes the identity being torn down.
6. **Loopback only.** The daemon refuses any TCP bind that is not 127.0.0.1/localhost
   unless explicitly told it is inside a container.
7. **Metadata is verbatim.** `kind`, `description`, `session`, `sessionTitle`, `turn`,
   `modality` and `meta` are stored, echoed and audited as given (description clamped to
   160 characters). The daemon does not interpret them.
8. **Zero runtime dependencies** in the daemon, client, proxy, CLI and dashboard.

## The throughput graph

The dashboard's headline chart is **tokens per second over the last two minutes**, per queue
and stacked across all queues, drawn on a canvas that glides left in real time. It answers
"are we humming along, or are sessions taxing the GPU?":

- the bold filled line is throughput: the queue's tokens per second, smoothed with a causal
  exponential moving average (1.5 s time constant). It is a smoothed *instantaneous* rate,
  not a running average since some start;
- behind it, **one thin line per request**, each in its own colour: that request's raw
  500 ms rate, drawn from its first token to its last (and on to the live edge while it
  still holds its slot, so a stalled request visibly drops to zero). Their sum is the
  queue's raw rate, so you can see which request is taking the GPU. A single-queue chart
  only; the all-queues chart has none. A daemon that sends no per-request data gets the
  old faint raw line instead;
- hatched orange bands with a solid strip on the floor mark **prefill**: a call's prompt
  being processed, no token back yet;
- the dashed step line is **call / no call**: high while at least one call holds a slot.

Hover for the numbers under the cursor, including which requests were producing tokens in
that bucket. The legend lists the requests running now; a card's colour dot is its line.
Idle time is not averaged into anything: the line sits at zero. The daemon keeps a ring of
500 ms wall-clock-aligned buckets per queue, advanced lazily like the rest of the state
machine, exposed as `queue.throughput` in `status`:
`{ bucketMs, endAt, tokens[], busy[], prefill[], open, total, requests[] }`.

`requests[]` is one `{ id, label, live, from, tokens[], open }` per request that produced
tokens in the window, in first-seen order. `id` is the lease id, `label` is the session
title (prefixed with the call kind when it is not an ordinary chat turn, so a session's
title call and its chat call differ) or else the description, and `live` says the lease
still holds its slot. `tokens` is the request's own series on the same buckets as the
aggregate, **trimmed** to the stretch between its first and last non-empty bucket:
`tokens[k]` belongs to bucket `from + k` (0 is the oldest) and everything outside is zero.
`open` is its share of the still-filling bucket. Up to 64 requests are kept (the quietest
is dropped first); attribution needs the token report to carry the lease, which the proxy's
progress messages do. The dashboard tracks the daemon's clock from each frame's `asOf`, so
a browser clock that is off by seconds does not misplace the graph.

## Dashboard without a daemon

`dashboard/sim.js` mints daemon-shaped frames locally. **Simulate Load** (in the page
footer) starts it on demand, and it starts by itself when the live feed goes offline, so
the page is never dead and can be demoed with no daemon at all. `test/sim.test.js` checks
simulated frames against a snapshot built by the real state machine, so the two cannot
drift apart.

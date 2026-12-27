# Reaching a daemon over the network

By default a daemon serves one machine: a Unix socket for the protocol and a loopback TCP
port that carries the protocol, the HTTP API and the dashboard on one socket. Tools on that
machine connect with `TAN_SOCK`/`TAN_TCP` and their leases die with their connection.

A tool that is *not* on that machine — a container, a pod, another box — cannot use that
path: the protocol is newline-delimited JSON on a raw socket, and nothing but a raw socket
reaches it. This page describes the HTTP lease API, which lets a remote caller take a number
from the same queue over plain HTTPS.

```
 opencode in a pod ──HTTPS──► gateway ──► daemon :4100  /api/lease/*   (take a number)
 model call         ──HTTPS──► gateway ──► proxy  :4140  /v1/...        (spend it)
```

## Why HTTP and not the raw protocol

The obvious alternative — publish the daemon's TCP port through a TCP route — needs a new
listener, a new network policy and a new place to terminate TLS, and it still has no
authentication story. The daemon's HTTP port is already exposed in these deployments (it is
how the dashboard is reached), it already has a token, and a gateway can route it. Adding
`/api/lease/*` routes to the port that is already published means **no new port, route or
network policy**: the reachable surface grows only in what the existing port is allowed to
do.

The trade is the daemon's central crash-safety trick. A socket client's identity dies with
its connection, so a crashed process frees its slot with no clock. HTTP has no connection to
die, so an HTTP lease session is a small stateful object with an idle deadline instead
(see [Session lifetime](#session-lifetime)).

## The lease API

`POST /api/lease/<verb>` with a JSON body, on the daemon's HTTP port. Every route mirrors a
protocol request and answers with the same fields, so a client can be written against
[protocol.md](protocol.md) and speak either transport.

| route | body | answer |
| --- | --- | --- |
| `/api/lease/open` | `harness`, `instance`, `pid`, `host`, `user`, `version`, `capability` | `{ identityId }` — opens a session |
| `/api/lease/acquire` | `identityId` + the [call metadata](protocol.md#call-metadata) | `{ status: 'granted' \| 'queued' \| 'unlimited', ... }`, same as `acquire` |
| `/api/lease/wait` | `identityId`, `waiterId`, `timeoutMs` | long-poll, ≤ 25 s, same as `wait` |
| `/api/lease/release` | `identityId`, `leaseId`, `reason?`, `tokensOut?`, `finishReason?` | `{ released }` |
| `/api/lease/cancel` | `identityId`, `waiterId` | `{ cancelled }` |
| `/api/lease/close` | `identityId` | `{ released, cancelled }` — ends the session now |

A daemon error is answered with the protocol's code and a 4xx status
(`QUEUE_FULL` → 429, `UNMAPPED_REJECTED` → 403, `NO_SUCH_WAITER` → 404, a session that is
gone → 410 `NO_SUCH_IDENTITY`), so a client can tell "the queue refused me" from "the daemon
is not there".

`checkout` is deliberately **not** exposed: claiming a lease is the admission proxy's job,
and it runs beside the daemon.

## Authentication

**Set `TAN_AUTH_TOKEN` whenever the HTTP port is reachable from anywhere but loopback.**
The lease routes let a caller take a number, hold a slot in your queue and cancel its own
waiters; the dashboard's write routes already let it change your limits. With the token set,
every one of those routes requires it. A network caller should present it as a header, not a
query string, because query strings end up in access logs:

```
Authorization: Bearer <TAN_AUTH_TOKEN>
```

`?token=…` still works (that is how the dashboard carries it), and the comparison is
`timingSafeEqual` on either path. The token is only as strong as whatever can read it: it is
a shared secret, not a per-caller credential, so every holder is trusted the way every local
process is trusted today. Per-caller credentials are on the [roadmap](roadmap.md).

With no token configured the lease API is open to whatever can reach the port. That is
acceptable on loopback, and on a network segment you own and would already let drive the
dashboard — but it is not a posture to publish, so an unauthenticated daemon keeps the
loopback bind and stops there.

## Session lifetime

`open` registers an identity the same way `register` does on a socket, and marks it
`transport: "http"`. Every lease request refreshes its `lastSeenAt`. A sweep in the daemon
(the one that already frees granted-but-unclaimed slots) drops an HTTP session that has been
quiet for two minutes **and holds no lease**:

- a session that died mid-wait leaves a waiter in the FIFO; the sweep cancels it, which is
  what a closed socket would have done;
- a session holding a granted-but-unclaimed lease is left alone until the existing 30 s
  grant TTL frees the slot first;
- a session whose lease was checked out is never touched: that lease belongs to the
  in-flight request and the proxy releases it, however long the generation takes.

Socket identities are never reaped — their lifetime is still their connection, and the
state machine still has no timers of its own. The deadline lives in the daemon entrypoint,
which is where the other clock already is.

Because a session is retired by a deadline rather than by a closed connection, `open` is also
**bounded**: at most `--max-http-sessions` (default 128, `0` disables the bound) may be live
at once, and further calls are refused with `TOO_MANY_SESSIONS` / HTTP 429. That is the
memory and queue-position bound for a daemon whose port is reachable by more than the
machines you administer; raise it if you genuinely run more concurrent remote callers than
that. A `TanHttpClient` treats the refusal as a back-off signal — it degrades for its retry
window like any other outage — so a capped caller passes its calls through rather than
hammering `open`.

## Fail-open

A remote daemon is a network peer, and network peers are sometimes unreachable. The client
treats every transport failure — refused, DNS error, timeout, a 401 from a wrong token, a
5xx — the same way it treats a dead socket: the session is marked degraded, further calls
return `{ status: 'degraded' }` without touching the network for a retry window (30 s), and
the model call proceeds unattributed. A queue that is down is never a reason a model call
fails. The queue's own refusals (`QUEUE_FULL`, `UNMAPPED_REJECTED`) still surface as errors,
because those are answers, not outages.

## Configuring a client

| | |
| --- | --- |
| `TAN_HTTP` | the daemon's base URL, e.g. `https://take-a-number.example.net` — set it and the client uses HTTP instead of the socket |
| `TAN_AUTH_TOKEN` | the bearer token, if the daemon requires one |

`TanClient` (UDS/TCP) and `TanHttpClient` (HTTP) expose the same surface —
`connect`/`acquire`/`waitFor`/`release`/`cancel`/`close` — so `withLease` and the plugins work
with either:

```js
import { TanHttpClient, withLease } from 'take-a-number/client';

const tan = new TanHttpClient({ harness: 'my-app', instance: 'remote-1' });
await tan.connect();
const out = await withLease(tan, { model: 'llama-3.1-8b', kind: 'call' }, (leaseId) => callModel(leaseId));
```

The [opencode plugin](../plugins/opencode/README.md) picks the transport on its own: pass
`http` (or set `TAN_HTTP`) and it queues over the network, otherwise it uses the local
socket as before.

## What this does not change

- The daemon still binds loopback unless told it is in a container; publishing port 4100 is
  a deployment decision, not something this code does.
- The queue is still one FIFO per queue, and a remote caller waits in the same line as a
  local one.
- The proxy still owns release for a claimed lease, and the grant TTL still bounds the leak
  path of a caller that never shows up.
- Nothing about the wire protocol changed: these are additional routes on the HTTP port, and
  every field name matches the protocol table.

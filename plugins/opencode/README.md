# opencode-take-a-number

opencode plugin that gates every model call through the [take-a-number](../../README.md)
queue. opencode 1.18+, plain JS, zero runtime dependencies.

## How it works

opencode 1.18.34 has no `http.*` hooks and no response hook, so a plugin can inject
request headers but cannot observe response completion. The design leans on that:

1. **`chat.headers` hook** (the only gate): for a model in the queue map, the plugin
   acquires a **dynamic** lease from the daemon (awaiting the grant) and sets
   `x-tan-client: <instance>` + `x-tan-claim: <one-time token>` on the outgoing
   request. Session attribution rides on the lease (`session`, `kind`, `description`).
2. **The admission proxy** checks the lease out via the claim token and **releases it
   when the forwarded response completes or aborts**. Release is proxy-owned; the
   plugin never releases a grant.
3. **Fail-open everywhere.** Unmapped model, daemon down, stale queue map, a grant
   without a token, or a plugin fault → no headers → the call proceeds (the proxy
   still gates it on the hard path). The queue is never a hard dependency for a model
   call.

The one leak path — a granted lease whose request never reaches the proxy (e.g. the
user interrupts inside the hook) — is bounded by the daemon's 30 s grant-TTL sweep.
`chat.headers` carries no abort signal, so an in-flight acquire cannot be cancelled by
a user interrupt; it is bounded by `acquireTimeoutMs` (default 10 min), after which
the waiter is cancelled and the call passes through (the proxy then hard-queues it).

## Card naming

A card is named from the same fields the dsh harness uses for its cards, so the two
look alike on the dashboard:

| field          | where it comes from                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `kind`         | the agent when opencode is doing housekeeping (`title` → `set-title`, `compaction` → `compaction`, `summary` → `summary`), otherwise the session: `subagent` if it has a `parentID`, `compaction` while `time.compacting` is set, `interactive-chat` for a normal chat session (`opencode` when none of that could be read) |
| `session`      | `chat.headers` input `sessionID`                                                                        |
| `sessionTitle` | `client.session.get` → `title`, control-stripped and clamped to 160. opencode's own default titles (`New session - <ISO>`, `Child session - <ISO>`) do not count as a title. **Until the session has a real title, the user's instruction stands in** (see below) |
| `turn`         | ordinal of the current user message among the session's user messages, read from `client.session.messages` (see *Counting the turn*) |
| `description`  | dsh's composition: `kind · turn N · “title”`, clamped to 160 chars                                       |
| `meta`         | `{ agent }` — the opencode agent (`build`, `plan`, `general`, …), which the old generic label carried; plus `titleFrom: 'prompt'` when `sessionTitle` is the user's instruction rather than the session's title |

`provider` is deliberately **not** sent. The daemon reads `provider` on an acquire as
an admission routing key (`queues.js` `queueFor` falls back to it) and never stores it
on the lease, so sending it could move a call into a different queue while adding
nothing to the card.

`summary` is the one opencode housekeeping agent with no counterpart in dsh's kind
vocabulary (call, interactive-chat, subagent, judge, set-title, compaction, generate,
image-gen), so it joins the open set of kinds under its own name.

Before / after for the same call:

```
opencode · build
interactive-chat · turn 3 · “Migrate the billing schema”
```

A subagent's first call reads `subagent · turn 1 · “Research index options (@general
subagent)”`. opencode's own title call runs once, on the first user turn, while the
session still carries its placeholder title, so it reads plain `set-title · turn 1`.

### Before the session has a title

opencode names a session with a model call that runs *alongside* the first turn, so the
first call of every session is gated before any title exists (and a session that never gets
one stays untitled). Rather than head that card with a bare process identity, the plugin
uses what the user asked for: the first real text part of the user message the call
answers (opencode's own `synthetic` and `ignored` parts are skipped), whitespace collapsed
and cut to 80 characters at a word boundary. It goes in `sessionTitle` and `description` like
a title would, and `meta.titleFrom` is `'prompt'` so anything reading the audit can tell the
difference. The moment the session has a real title, that wins. The text comes from the same
`session.messages` read that counts the turn, so it costs nothing extra, and only the message
a call answers is ever turned into a snippet.

### Counting the turn

`session.messages` takes only `limit`, and it returns the **tail** of the history —
there is no `before`/cursor parameter — so a window that comes back full has older
messages missing and any ordinal counted inside it would be wrong. In that case the
plugin reads the whole history once (same ceiling, same abort) and caches the result
per user message, so it is not a per-call cost. If the message id cannot be found in
a history it could count completely — not persisted yet, unknown, or the full read
failed — the turn is simply omitted rather than guessed.

`naming.mjs` reimplements dsh's `composeDescription` locally (this repo has zero
runtime dependencies, so `dsh-plugins` cannot be imported) and its tests assert the
byte-identical output for dsh's documented examples.

### Naming is disposable

Every lookup goes through the SDK client opencode hands the plugin (`input.client`),
duck-typed so nothing is imported. It is cached per session — a title once (re-read
after `titleTtlMs`, or filled for free from the `session.updated` bus event the plugin
folds in via the `event` hook) and a turn once per user message — and the whole round
is bounded by `metaTimeoutMs` (default **250 ms**): a slow, failing, or absent client
costs at most that much, then the call proceeds with whatever is already cached.
Nothing known yet means the generic `opencode · <agent>` description, exactly as
before. A failed lookup backs off (`titleRetryMs` / `turnRetryMs`) so a broken server
costs one call rather than every call, and a lookup that ran past its ceiling is
aborted — through a signal the gate hands every `describe()` — rather than left to
pile up behind calls that already gave up on it.

## Configure

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "/path/to/take-a-number/plugins/opencode",
      {
        "instance": "opencode",
        "queues": [
          { "queue": "gpu-0", "models": ["llama-3.1-70b", "qwen-72b-*"] },
          { "queue": "gpu-1", "models": ["llama-3.1-8b", "qwen-7b-*"] }
        ]
      }
    ]
  ]
}
```

Options (all optional):

| key | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | set `false` to load a no-op plugin |
| `instance` | `opencode` | the client's self-identity (shown in the daemon/dashboard) |
| `queues` | *(omitted)* | omitted: every model is offered to the daemon, which knows its own queue map; a model it calls unmapped is left alone for `unmappedTtlMs`. An array pins the plugin's own mirror of that map instead (models absent from it pass through with no round-trip; `[]` gates nothing). A stale mirror degrades to pass-through, never to a brick. |
| `unmappedTtlMs` | `60000` | how long a model the daemon called unmapped is skipped before the daemon is asked again (omitted-`queues` mode only) |
| `sock` | `$TAN_SOCK`, else `/run/take-a-number/tan.sock` | daemon UDS |
| `tcp` | `$TAN_TCP`, else `127.0.0.1:4100` | daemon TCP fallback |
| `http` | `$TAN_HTTP` | daemon HTTP base URL — set it to reach a daemon the socket cannot (see below) |
| `token` | `$TAN_AUTH_TOKEN` | bearer token, if the daemon requires one |
| `acquireTimeoutMs` | `600000` | bounded wait for a grant while queued |
| `metaTimeoutMs` | `250` | hard ceiling on the session title/turn lookup before a call is gated |

The provider `baseURL` must point at the admission proxy (e.g.
`http://127.0.0.1:4140/v1`), not the model server directly — the proxy is what claims and
releases the lease.

## Running opencode away from the daemon

opencode inside a container, a pod or a VM has no route to the daemon's Unix socket and
usually none to its TCP port either: the queue's protocol is newline-delimited JSON on a
raw socket, and an HTTP gateway will not carry that. Set `http` (or `TAN_HTTP`) and the
plugin takes its number from the daemon's HTTP [lease API](../../docs/network.md) instead:

```jsonc
{
  "plugin": [
    [
      "github:you/take-a-number#v0.11.0",
      {
        "instance": "opencode",
        "http": "https://take-a-number.example.net",
        "queues": [{ "queue": "gpu-0", "models": ["llama-3.1-70b"] }]
      }
    ]
  ]
}
```

Nothing else changes. The lease is still a dynamic one, the hook still returns
`x-tan-client` + `x-tan-claim`, and the proxy — which does sit beside the daemon — still
claims and releases it. The card is named exactly as it is over the socket.

The token goes in the environment, not in `opencode.json`:

```sh
export TAN_AUTH_TOKEN=…   # sent as Authorization: Bearer …
```

Fail-open is what makes this safe to turn on: a network hiccup, a wrong token, a daemon
behind a dead gateway, one too old to know these routes, or one already at its
`--max-http-sessions` cap costs the *attribution* only. The call goes out unattributed and
the proxy still queues it on the hard path. The HTTP client never blocks a call waiting for
a queue it cannot reach — it opens with a 1.5 s ceiling, gives each lease call 5 s, and after
any failure stops probing for 30 s.

A session that goes quiet is retired by the daemon after two minutes; the next call re-opens
one transparently, so a long-lived opencode process keeps its cards without keeping
anything open.

## Tests

```sh
node --test plugins/opencode/test/*.test.js
```

`gate.test.js` is pure unit tests against a fake client; `naming.test.js` pins the
description format to dsh's documented examples; `session-meta.test.js` drives the
title/turn lookup against a fake SDK client (cache, cooldown, malformed answers,
stalls and aborts); `integration.test.js` runs the gate against a real UDS daemon
(acquire → token → proxy-style checkout → release, queueing behind a hold, grant-TTL
sweep, and the dsh-style fields the daemon actually records); `http.test.js` runs the same
hook against a daemon reached over HTTP, with the proxy claiming the lease on the socket
side, and pins the fail-open paths (unreachable daemon, rejected token).

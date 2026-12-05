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

A card is named from the same fields dsh names its cards from, so the two harnesses
look alike on the dashboard:

| field          | where it comes from                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `kind`         | the agent when opencode is doing housekeeping (`title` → `set-title`, `compaction` → `compaction`, `summary` → `summary`), otherwise the session: `subagent` if it has a `parentID`, `compaction` while `time.compacting` is set, `interactive-chat` for a normal chat session (`opencode` when none of that could be read) |
| `session`      | `chat.headers` input `sessionID`                                                                        |
| `sessionTitle` | `client.session.get` → `title`, control-stripped and clamped to 160. opencode's own default titles (`New session - <ISO>`, `Child session - <ISO>`) do not count as a title |
| `turn`         | ordinal of the current user message among the session's user messages, read from `client.session.messages` (see *Counting the turn*) |
| `description`  | dsh's composition: `kind · turn N · “title”`, clamped to 160 chars                                       |
| `meta`         | `{ agent }` — the opencode agent (`build`, `plan`, `general`, …), which the old generic label carried     |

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
interactive-chat · turn 3 · “Amanda Ohio carport solar permitting”
```

A subagent's first call reads `subagent · turn 1 · “Research Ohio carport codes (@general
subagent)”`. opencode's own title call runs once, on the first user turn, while the
session still carries its placeholder title, so it reads plain `set-title · turn 1`.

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
          { "queue": "strix-apu", "models": ["small-dense", "big-moe", "small-moe", "image-gen"] },
          { "queue": "r9700-egpu", "models": ["medium-dense", "medium-moe"] }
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
| `queues` | `[]` | mirror of the daemon's model→queue map; models absent here pass through with no daemon round-trip. A stale view degrades to pass-through, never to a brick. |
| `sock` | `/run/take-a-number/tan.sock` | daemon UDS |
| `tcp` | `127.0.0.1:4100` | daemon TCP fallback |
| `acquireTimeoutMs` | `600000` | bounded wait for a grant while queued |
| `metaTimeoutMs` | `250` | hard ceiling on the session title/turn lookup before a call is gated |

The provider `baseURL` must point at the admission proxy (e.g.
`http://127.0.0.1:4140/v1`), not litellm directly — the proxy is what claims and
releases the lease.

## Tests

```sh
node --test plugins/opencode/test/*.test.js
```

`gate.test.js` is pure unit tests against a fake client; `naming.test.js` pins the
description format to dsh's documented examples; `session-meta.test.js` drives the
title/turn lookup against a fake SDK client (cache, cooldown, malformed answers,
stalls and aborts); `integration.test.js` runs the gate against a real UDS daemon
(acquire → token → proxy-style checkout → release, queueing behind a hold, grant-TTL
sweep, and the dsh-style fields the daemon actually records).

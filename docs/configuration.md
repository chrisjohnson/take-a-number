# Configuration

take-a-number has three moving parts, and each is configured the same way:
**command-line flag > environment variable > built-in default.** Nothing needs root;
the defaults are system paths only because that is what a service install wants.

- [Queue config file](#queue-config-file) — what queues exist and which models they serve
- [Routers](#routers-model-aliases) — model aliases the daemon resolves to a concrete model
- [Daemon](#daemon) · [Proxy](#proxy) · [Client, CLI and plugins](#client-cli-and-plugins)
- [Running as a regular user](#running-as-a-regular-user)

## Queue config file

A JSON file (`--config` / `TAN_CONFIG`, default `/etc/take-a-number/config.json`).
A complete example is in [`examples/config.json`](../examples/config.json).

```json
{
  "queues": [
    { "id": "gpu-0", "limit": 1, "models": ["llama-3.1-70b", "qwen-72b-*"] },
    { "id": "gpu-1", "limit": 3, "models": ["llama-3.1-8b", "qwen-7b-*"] },
    { "id": "cloud", "unlimited": true, "models": ["gpt-*", "claude-*"] }
  ],
  "unmapped": "unlimited",
  "queueLimit": 1000
}
```

| key | default | meaning |
| --- | --- | --- |
| `queues[].id` | *(required)* | queue name, shown on the dashboard and in metrics. Unique. |
| `queues[].title` | *(the id)* | display name for the dashboard (the queue card and the throughput legend); metrics and the API still key on `id`. Optional, up to 120 characters. |
| `queues[].limit` | `1` | concurrency: how many calls may hold a lease at once. Integer ≥ 1. Match it to what the hardware can really run in parallel (e.g. the server's number of parallel slots). |
| `queues[].unlimited` | `false` | `true` (or `"limit": null`) removes the cap but keeps the queue on the dashboard — useful to *watch* a backend you do not want to throttle. |
| `queues[].models` | `[]` | model names this queue serves. Exact names, or names with `*` wildcards (`qwen-*`, `*-mini`). Exact names win over patterns; among patterns the first one listed wins. A model may belong to only one queue. |
| `unmapped` | `"unlimited"` | what to do with a model that matches no queue: `"unlimited"` lets it through ungated, `"reject"` refuses the call. |
| `queueLimit` | `1000` | maximum waiters per queue; further callers are rejected with `QUEUE_FULL`. |
| `routers` | `[]` | optional model aliases the daemon resolves to a concrete candidate model before admission — see [Routers](#routers-model-aliases). |

The file is validated at start-up. A mistake — duplicate queue id, a model listed under
two queues, `limit: 0`, a malformed `models` list, a router id a queue also serves — stops
the daemon with an exit code
of 2 and a message naming the file and the field; unknown keys (usually typos) print a
warning. Check a file without starting anything:

```sh
node daemon/main.js --check --config ./config.json
```

A missing file is not an error: the daemon starts with no queues and every call passes
through ungated (visible on the dashboard, handy for a first look).

## Routers (model aliases)

An optional top-level `routers` array lets one model name stand for a *choice* between
concrete models. When a caller requests a router's `id` as its `model`, the daemon picks
one of the router's candidate `models` **before admission**, so the lease lands on the
chosen candidate's queue and the concrete queue's limits still apply:

```json
{
  "routers": [
    {
      "id": "smart-router",
      "models": ["llama-3.1-70b", "llama-3.1-8b"],
      "policy": { "type": "alternate", "ttlMinutes": 30, "ttlPerModel": { "llama-3.1-70b": 60 } }
    }
  ]
}
```

| key | default | meaning |
| --- | --- | --- |
| `routers[].id` | *(required)* | the model name this router answers. Unique among routers; must not appear in any queue's `models` list. |
| `routers[].models` | *(required)* | candidate model names, in order (the fixed policy uses the first; `alternate` walks the list). Non-empty. A candidate that maps to no queue is a warning — a call routed there passes through unmapped. |
| `routers[].policy.type` | `"fixed"` | `"fixed"` (always the first candidate) or `"alternate"` (walks the candidates). |
| `routers[].policy.ttlMinutes` | `0` (no affinity) | session-affinity window: a session that was routed to a candidate keeps it this long. Positive number, in minutes. |
| `routers[].policy.ttlPerModel` | *(none)* | optional per-candidate override of `ttlMinutes` (keys must be one of the router's `models`; values positive numbers, in minutes). |

The block is validated with the same rules as the queues (exit code 2, message names the
file and the field), `--check` covers it, and the `set-limits` request accepts `routers`
and persists them to the config file like queues — a `set-limits` body **without**
`routers` keeps the existing ones (the same semantics an omitted `models`/`title` has on
a queue). The status snapshot (`status` request, `/api/status`, the event stream) carries
the configured routers (`id`, `models`, `policy`) so dashboards and API consumers can see
them.

### How the choice is made

When an `acquire` arrives with a router's `id` as its `model`, the daemon decides which
concrete candidate serves the call **before admission** — the lease (and any FIFO wait)
lands on the chosen candidate's queue, so the concrete hardware limits still apply. The
lease keeps the requested alias verbatim as its `model`; the candidate rides alongside as
`chosenModel`, which grant-bearing responses carry (see
[protocol.md](protocol.md#routers)).

1. **Affinity.** The acquire's `session` metadata is the affinity key: a session routed
   within `ttlMinutes` (or the candidate's `ttlPerModel` override) keeps its candidate
   (`reason: "affinity"`). No session → no affinity, the decision is made fresh.
2. **`fixed`** always picks the first candidate (`reason: "fixed"`).
3. **`alternate`** walks the candidates: a persisted parity counter flips per decision,
   and among the candidates whose queue currently has a free slot (active leases < limit;
   an unlimited queue always has one) the candidate at the parity position is chosen
   (`reason: "alternate"`).
4. **Fallback.** When *no* candidate has a free slot, the candidate whose queue has the
   fewest waiters is chosen (`reason: "queue"`) — normal FIFO admission then queues it.

Every decision is audited as a `routed` event with a `slotsFree` snapshot of the candidate
queues at decision time (schema in [protocol.md](protocol.md#routers)).

**Fail-open.** The router is never a reason a call fails: any error inside the decision
degrades the request to its unmapped handling (the configured `unmapped` policy) and is
audited with reason `router_error`.

The decision state — session affinity and the alternation parity — persists to a small
JSON file (`--router-state`, default `<audit-dir>/router-state.json`): loaded at startup,
written debounced on change and flushed on shutdown. A missing or corrupt file starts
empty (affinity and parity reset); it is an optimisation, never a dependency.

The **Limits** dialog on the dashboard (and the `set-limits` protocol request) changes
limits, the unmapped policy, the queue bound and the routers live, and writes them back to this file
so they survive a restart. If the file is read-only the change still applies until the
next restart and a warning is logged.

Which name is matched? The proxy matches the request body's `"model"` field; the
client/plugins match the `model` they pass to `acquire`. Use the names your callers
actually send (for LiteLLM that is the `model_name`, not the underlying provider id).

## Daemon

`node daemon/main.js [options]`

| flag | env | default | |
| --- | --- | --- | --- |
| `--sock PATH` | `TAN_SOCK` | `/run/take-a-number/tan.sock` | Unix socket for the protocol (mode 0777: any local user may connect) |
| `--tcp HOST:PORT` | `TAN_TCP` | `127.0.0.1:4100` | protocol + HTTP API + dashboard. Loopback only. |
| `--config PATH` | `TAN_CONFIG` | `/etc/take-a-number/config.json` | the [queue config](#queue-config-file) |
| `--audit DIR` | `TAN_AUDIT` | `/var/lib/take-a-number/audit` | daily JSONL audit files, 14-day retention |
| `--dashboard DIR` | `TAN_DASHBOARD` | `<repo>/dashboard` | static dashboard files |
| `--auth-token T` | `TAN_AUTH_TOKEN` | *(empty: open)* | require the token on `/api/*` (as `?token=` or `Authorization: Bearer`) |
| `--max-http-sessions N` | `TAN_MAX_HTTP_SESSIONS` | `128` | live HTTP lease sessions before `/api/lease/open` answers 429; `0` = no bound |
| `--router-state PATH` | `TAN_ROUTER_STATE` | `<audit-dir>/router-state.json` | the [routers](#how-the-choice-is-made) decision state (session affinity + alternation parity); missing or corrupt starts empty |
| `--allow-non-loopback` | `TAN_ALLOW_NON_LOOPBACK=1` | off | permit a non-loopback `--tcp`; containers only |
| `--check` | | | validate the config and exit |
| `--version` / `--help` | | | |

The daemon refuses to bind TCP anywhere but loopback unless `--allow-non-loopback` is
given. That is deliberate: there is no authentication on the protocol, so the security
model is "only local processes can reach it". See [deployment](deployment.md) for exposing
the dashboard safely.

**If the HTTP port is reachable from beyond loopback, set `--auth-token`.** It is the only
thing between a caller and your queue: the [lease API](network.md) takes numbers, the
dashboard's write routes change limits.

## Proxy

`node proxy/main.js [options]` — see [proxy.md](proxy.md) for what it does.

| flag | env | default | |
| --- | --- | --- | --- |
| `--upstream HOST:PORT` | `TAN_UPSTREAM` | `127.0.0.1:4000` | the OpenAI-compatible server to forward to |
| `--listen HOST:PORT` | `TAN_LISTEN` | `127.0.0.1:4140` | where the proxy accepts model traffic |
| `--sock PATH` | `TAN_SOCK` | `/run/take-a-number/tan.sock` | daemon socket |
| `--tcp HOST:PORT` | `TAN_TCP` | `127.0.0.1:4100` | daemon TCP fallback |
| `--instance NAME` | `TAN_INSTANCE` | `tan-proxy` | identity the proxy registers under |
| `--stall-ms MS` | `TAN_STALL_MS` | `900000` | kill a generation that sends no bytes for this long (`0` disables) |
| `--router-cache-ms MS` | `TAN_ROUTER_CACHE_MS` | `300000` | how long the proxy's cached router config (alias → candidates) stays usable on the degraded path, when the daemon is unreachable and an alias must not be forwarded (see [proxy.md](proxy.md#behaviour)); `0` never trusts it — aliases fail closed |

## Client, CLI and plugins

`TanClient` (and therefore the `tan` CLI, the proxy and the opencode plugin) reads
`TAN_SOCK` and `TAN_TCP` when no explicit `sock`/`tcp` option is passed, so pointing a
whole machine at a non-default daemon is two environment variables:

```sh
export TAN_SOCK=$XDG_RUNTIME_DIR/tan.sock
export TAN_TCP=127.0.0.1:4100
tan status
```

If the daemon is unreachable the client degrades to a pass-through after ~300 ms
(`degradedAfterMs`); see the fail-open invariant in the [architecture notes](architecture.md).

A caller that cannot reach the socket at all — a container, another machine — points at the
daemon's HTTP port instead. Set `TAN_HTTP` to its base URL and `TanHttpClient` takes over
(the opencode plugin switches to it on the same variable); with a token on the daemon, send
it in `TAN_AUTH_TOKEN`:

```sh
export TAN_HTTP=https://take-a-number.example.net
export TAN_AUTH_TOKEN=…            # only if the daemon sets one
```

| variable | default | |
| --- | --- | --- |
| `TAN_SOCK` | `/run/take-a-number/tan.sock` | daemon UDS |
| `TAN_TCP` | `127.0.0.1:4100` | daemon TCP fallback |
| `TAN_HTTP` | *(unset)* | daemon HTTP base URL; set it to queue over the network ([network.md](network.md)) |
| `TAN_AUTH_TOKEN` | *(unset)* | the bearer token the daemon requires, if any |

Nothing about the queue changes with the transport: a remote caller waits in the same FIFO,
and a daemon it cannot reach still costs nothing — every failure degrades the call to
pass-through rather than blocking it.

## Running as a regular user

No root, no system directories:

```sh
mkdir -p ~/.local/share/take-a-number
cp examples/config.json ~/.config/take-a-number.json      # edit the queues and models

export TAN_SOCK="${XDG_RUNTIME_DIR:-/tmp}/take-a-number.sock"
export TAN_CONFIG=~/.config/take-a-number.json
export TAN_AUDIT=~/.local/share/take-a-number/audit

node daemon/main.js                  # terminal 1
tan status                           # terminal 2 (same env)
```

Then open <http://127.0.0.1:4100/>.

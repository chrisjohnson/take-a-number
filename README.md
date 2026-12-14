# take-a-number

**A fair, shared queue for the model calls on your machine.**

Local GPUs are a scarce, shared resource, and every tool you run (chat UIs, coding agents,
batch jobs, a stray `curl`) tramples it independently. Two processes hitting the same GPU
at once is a race, and a queue that only one process can see is not a queue.

take-a-number moves the serialisation point out of the tools and into one small daemon.
Every model call takes a number, waits in its GPU's FIFO line, runs under a lease stamped
with *who* is calling and *why*, and releases when done. A live dashboard shows the whole
machine at a glance.

![The take-a-number dashboard: KPIs, a live tokens-per-second chart with prefill bands, and per-GPU queues of active and waiting calls](docs/media/dashboard.png)

*Named after the deli counter: you take a number, you wait, you get called. The counter is a
GPU; the food is a model slot.*

## Features

- **One FIFO per queue**, with a concurrency limit you set (one call at a time, or as many
  parallel slots as your server really has).
- **Mandatory or opt-in.** Put the [admission proxy](docs/proxy.md) in front of any
  OpenAI-compatible server and *all* traffic queues, or let cooperating tools reserve their
  turn through the client library.
- **Crash-safe by construction.** A lease lives exactly as long as its connection. A dead
  process frees its slot instantly, with no timeouts to tune.
- **Fail-open.** If the daemon is down, callers pass straight through after ~300 ms. The
  queue never becomes a reason your models are unreachable.
- **Live dashboard** with real-time tokens/second, prefill detection, per-call cards, force
  release and cancel, and live limit changes.
- **Auditable.** Every grant, wait and release is logged as JSONL; Prometheus metrics at
  `/metrics`.
- **Zero runtime dependencies.** Node 20+ and nothing else, for the daemon, client, proxy,
  CLI and dashboard alike.

## Quick start

```sh
git clone https://github.com/chrisjohnson/take-a-number && cd take-a-number

# 1. describe your queues (see docs/configuration.md)
cp examples/config.json my-config.json     # edit queue ids, limits and model names

# 2. run the daemon, no root needed
TAN_SOCK=/tmp/tan.sock TAN_CONFIG=./my-config.json TAN_AUDIT=./audit node daemon/main.js

# 3. open the dashboard
open http://127.0.0.1:4100/
```

Then send your model traffic through the proxy so it queues (or use an [integration](#integrations)):

```sh
node proxy/main.js --upstream 127.0.0.1:8000 --listen 127.0.0.1:4140   # your OpenAI-compatible server
curl http://127.0.0.1:4140/v1/chat/completions -d '{"model":"llama-3.1-8b","messages":[{"role":"user","content":"hi"}]}'
```

Point your tools' base URL at `http://127.0.0.1:4140/v1` instead of the server itself and
every call takes a number. Try the CLI too:

```sh
export TAN_SOCK=/tmp/tan.sock
node bin/tan status                                            # queues, leases, waiters, identities
node bin/tan acquire --model llama-3.1-8b --kind demo --hold-ms 30000
node bin/tan tail --limit 20                                   # recent audit events
```

No GPU handy? Open the dashboard and press **Simulate Load** at the bottom of the page.

## Integrations

Plugins make a tool queue **before** it calls the model, so it can show "waiting, position 2"
instead of a hung request. Each names its calls on the dashboard (session title, turn,
kind) and is fail-open.

### opencode

The plugin ships in this repo ([`plugins/opencode`](plugins/opencode/README.md)). Add it to
`opencode.json` and point the provider's `baseURL` at the [admission proxy](docs/proxy.md)
(the proxy is what claims and releases the lease):

```jsonc
{
  "plugin": [
    ["/path/to/take-a-number/plugins/opencode", {
      "queues": [
        { "queue": "gpu-0", "models": ["llama-3.1-70b", "qwen-72b-*"] },
        { "queue": "gpu-1", "models": ["llama-3.1-8b"] }
      ]
    }]
  ]
}
```

### dsh (DeepSeek Harness)

The plugin lives in [`dsh-plugins`](https://github.com/chrisjohnson/dsh-plugins/tree/main/packages/take-a-number)
(`dsh-take-a-number`), which is where `dsh plugin add` installs from. It also adds an
Activity page and a composer dock for queued sessions:

```sh
dsh plugin --profile web add "git+https://github.com/chrisjohnson/dsh-plugins.git#dsh-take-a-number-v0.1.10&path:/packages/take-a-number"
```

### Anything else

Put the [admission proxy](docs/proxy.md) in front of the model server and point the tool's
base URL at it: no plugin needed, every request queues. To queue from your own code, use the
client library:

```js
import { TanClient, withLease } from 'take-a-number/client';

const tan = new TanClient({ harness: 'my-app', instance: 'worker-1' });
await tan.connect();

// Waits in line if needed, runs fn under the lease, always releases.
const result = await withLease(
  tan,
  { model: 'llama-3.1-8b', kind: 'interactive-chat', description: 'turn 7 · "Fix the deploy script"' },
  (leaseId) => callModel(leaseId),   // leaseId === null means the daemon is down: pass-through
);
```

The `harness`/`instance` pair is the caller's identity on the dashboard; `description`,
`session`, `sessionTitle`, `turn` and `kind` are shown on the call's card verbatim. The
wire contract for other languages is in [docs/protocol.md](docs/protocol.md).

## Documentation

| | |
| --- | --- |
| [Configuration](docs/configuration.md) | queue config file, every flag and `TAN_*` variable, running unprivileged |
| [Admission proxy](docs/proxy.md) | making queueing mandatory in front of any OpenAI-compatible server |
| [Over the network](docs/network.md) | letting a container or another machine take a number from this queue |
| [Protocol](docs/protocol.md) | the wire contract and HTTP API, for writing your own client |
| [Deployment](docs/deployment.md) | systemd, Docker, auth token, Prometheus metrics, audit log |
| [Architecture](docs/architecture.md) | components, invariants, how the throughput graph works |
| [Roadmap](docs/roadmap.md) | what is planned and what is deliberately left out |
| [Contributing](CONTRIBUTING.md) | development setup and the rules the code is held to |

## Security model

The daemon has no accounts: it binds **loopback only** and trusts local processes (the
Unix socket is world-connectable by design). To reach the dashboard remotely, put a
reverse proxy with TLS in front of it and set `TAN_AUTH_TOKEN`; see
[deployment](docs/deployment.md#exposing-the-dashboard).

That same published port also carries the [lease API](docs/network.md), so a tool in a
container or on another machine can queue here over HTTPS — with the token as its only
credential, trusted exactly as a local process is today. Per-caller credentials are on the
[roadmap](docs/roadmap.md); until then, do not expose the port to a network you do not own.

## License

[MIT](LICENSE)

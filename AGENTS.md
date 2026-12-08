# AGENTS.md — take-a-number

## What this repo is

A fair, shared FIFO queue for the model calls on a machine: daemon, client, CLI, admission
proxy and dashboard. A general-purpose open-source project: keep docs, defaults and sample
data generic (no site-specific hostnames, queue names or paths). Zero runtime dependencies everywhere (daemon, client, CLI, dashboard) —
that is a hard constraint, not an aspiration. Node 20+ (developed on 22), ESM.

## Develop and test

```sh
npm test        # = node --test test/*.test.js plugins/opencode/test/*.test.js
```

Suites in `test/` (`queues.test.js` pure state machine, `protocol.test.js` real UDS server,
`client.test.js` TanClient against a real server, plus proxy/admit/http) and
`plugins/opencode/test/` (the opencode plugin gate: unit + real-UDS integration). A live smoke run:
`node daemon/main.js --sock /tmp/tan.sock --tcp 127.0.0.1:4100 --config <cfg> --audit <dir>`,
then `TAN_TCP=127.0.0.1:4100 node bin/tan status`. Always use private paths and a spare port for
throwaway daemons (`--sock`, `--tcp`, `--audit`): never touch a real instance.

## Invariants — do not break these

1. **Identity lifetime = connection lifetime.** Close ⇒ `identityDown` ⇒ leases released,
   waiters cancelled. No TTL timers anywhere in the state machine. A crashed process must
   free its slots without a clock.
2. **Fail-open.** The client degrades to pass-through when the daemon is down (~300 ms).
   The queue must never be a hard dependency for a model call.
3. **Strict FIFO per queue.** No preemption, no priorities (yet). `drain` only promotes the
   head of the line.
4. **The lease id must survive promotion.** When a waiter is promoted by `drain`, the new
   lease's `id` must not be clobbered by the waiter's own `id` (regression-tested:
   "a drain-promoted lease can be released by its own id").
5. **`identityDown` cancels waiters before releasing leases.** Releasing drains the queue;
   a drain must never re-promote the identity being torn down (regression-tested).
6. **Loopback only.** The daemon refuses any TCP bind that is not 127.0.0.1/localhost.
7. **Metadata is verbatim.** `kind`/`description`/`session`/`sessionTitle`/`turn`/`modality`/
   `meta` are stored, echoed in `status`, and audited as given (description clamped to 160
   chars). The daemon does not interpret them.

## Protocol changes

The protocol table in `docs/protocol.md` is the contract. Clients in other repos
(e.g. `dsh-plugins/packages/take-a-number`, which pins this repo by git tag) depend on field names.
Adding fields is fine; renaming or removing them is a breaking change — bump the version,
retag, and update the pins.

## Configuration

Every daemon/proxy option is a flag, an environment variable (`TAN_*`) and a documented
default, in that precedence. A config change touches `daemon/lib/config.js` (validation),
`test/config.test.js`, `docs/configuration.md` and `examples/config.json` together.

## Maintainer notes (deployment)

This repo is consumed by the maintainer's own deployment (a systemd/compose service pulled
from `main`) and by `dsh-plugins` (depends on the `client/` subpath by git tag). Deploying a
new daemon version = push to `main`, then the deployment repo's own flow. Bumping what dsh
uses: retag this repo, bump the pin in dsh-plugins, re-tag the plugin, bump the pin in
dsh-deploy. Do not deploy over a running real instance without asking the owner.

## Hard stops

- No runtime dependencies. Dev-only tooling (jsdom for dashboard DOM tests) stays out of
  `package.json` dependencies.
- No non-loopback binds, no auth (loopback-only is the security model).
- The audit directory is append-only per day; never rewrite past days.

# Contributing

Thanks for helping. The project is small on purpose; these are the ground rules.

## Develop

Node 20+ (developed on 22). There is nothing to install.

```sh
npm test            # the whole suite: node --test, no dependencies
```

Suites live in `test/` (state machine, protocol over a real Unix socket, client, proxy,
HTTP, config, dashboard DOM and simulator) and `plugins/opencode/test/`.

For a live run, start a daemon on private paths and ports so it never collides with a real
one:

```sh
node daemon/main.js --sock /tmp/tan.sock --tcp 127.0.0.1:4199 --config examples/config.json --audit /tmp/tan-audit
TAN_SOCK=/tmp/tan.sock TAN_TCP=127.0.0.1:4199 node bin/tan status
```

The dashboard needs no daemon to look at: open it and press **Simulate Load**.

## Rules the code is held to

- **No runtime dependencies**, in the daemon, client, proxy, CLI or dashboard. Dev-only
  tooling (for example jsdom for dashboard DOM tests) must stay out of `dependencies`.
- **Keep the invariants** in [docs/architecture.md](docs/architecture.md#invariants):
  identity lifetime = connection lifetime, fail-open, strict FIFO, loopback-only, verbatim
  metadata. Each has a regression test; a change that needs one of them to bend needs a
  discussion first.
- **Protocol changes** are documented in [docs/protocol.md](docs/protocol.md). Adding fields
  is fine; renaming or removing one is breaking and needs a version bump.
- **Config changes** update `daemon/lib/config.js` (validation), its tests,
  `docs/configuration.md` and `examples/config.json` together.
- The audit directory is append-only per day; never rewrite past days.

## Pull requests

Small, focused changes with tests. Say what changed and why; if it touches the dashboard,
include a screenshot.

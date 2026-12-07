# Roadmap

Ideas, roughly in the order they are likely to be picked up. None are promised; issues and
pull requests are welcome.

- **Model → queue auto-discovery.** Rebuild the model map from a model server's own listing
  (for example on `SIGHUP`), so swapping which GPU serves a model no longer needs a config
  edit.
- **Generated-token counter in `/metrics`**, so a Prometheus/Grafana setup can keep the long
  history of the signal the dashboard shows live, plus exact token counts from the final
  `usage` chunk to calibrate the one-chunk-per-token approximation.
- **Per-identity throughput** on the dashboard.
- **Multi-machine mode.** Let a second machine's tools queue on the same daemon, behind a
  shared secret on the protocol path. This deliberately relaxes the loopback-only model, so
  it needs a real design for authentication first.
- **Priorities / weights.** Strict FIFO is a core invariant. Letting interactive calls jump
  ahead of batch work would change queue semantics, so it is deferred until there is data
  about who actually needs it.
- **More harness plugins** alongside the opencode one.

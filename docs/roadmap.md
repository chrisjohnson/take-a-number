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
- **Per-caller credentials on the network path.** The [lease API](network.md) authenticates
  with one shared token, so a remote caller is trusted exactly as a local process is and the
  audit trail distinguishes harnesses, not principals. Per-harness tokens (or a real
  identity provider in front of the route) is the next step for a daemon that leaves a
  network you own.
- **Priorities / weights.** Strict FIFO is a core invariant. Letting interactive calls jump
  ahead of batch work would change queue semantics, so it is deferred until there is data
  about who actually needs it.
- **More harness plugins** alongside the opencode one.

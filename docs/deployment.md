# Deployment

## Native (systemd)

[`examples/take-a-number.service`](../examples/take-a-number.service) runs the daemon as
an unprivileged service user, with the config at `/etc/take-a-number/config.json` and audit
under `/var/lib/take-a-number`. Put the proxy in a second unit if you use it, with
`ExecStart=/usr/bin/node /opt/take-a-number/proxy/main.js --upstream HOST:PORT`.

## Container

```sh
docker run --rm -it \
  -p 127.0.0.1:4100:4100 \
  -v /run/take-a-number:/run/take-a-number \
  -v /var/lib/take-a-number/audit:/var/lib/take-a-number/audit \
  -v /etc/take-a-number/config.json:/etc/take-a-number/config.json \
  take-a-number
```

Build the image with `docker build -t take-a-number .`. The same image runs the proxy with
a command override:

```sh
docker run --rm -it -p 127.0.0.1:4140:4140 \
  -v /run/take-a-number:/run/take-a-number \
  take-a-number \
  node proxy/main.js --upstream host.docker.internal:4000 --listen 0.0.0.0:4140
```

[`examples/docker-compose.yml`](../examples/docker-compose.yml) wires both together.

The image's defaults: UDS at `/run/take-a-number/tan.sock`, TCP on `0.0.0.0:4100` inside the
container, config at `/etc/take-a-number/config.json`, audit under
`/var/lib/take-a-number/audit`. Everything can be overridden with the `TAN_*` variables in
[configuration](configuration.md).

- The daemon's native default binds `127.0.0.1` only and refuses anything else. The image
  passes `--allow-non-loopback` because Docker port publishing forwards to the container's
  bridge address, which a loopback bind never sees. The isolation is the host-side publish
  (`127.0.0.1:HOSTPORT:4100`) plus the container's network namespace.
- Run the container as the uid that owns the mounted socket and audit directories
  (`user: "uid:gid"`).
- A stale socket file from a previous run is unlinked on start and on shutdown.

CI builds and pushes `ghcr.io/<owner>/<repo>:<sha>` and `:latest` on every push to `main`.

## Exposing the dashboard

The daemon has no user accounts. Keep it on loopback and, if you need to reach the
dashboard from elsewhere, put a reverse proxy (Caddy, nginx, Traefik) in front of it and set
an auth token:

```sh
TAN_AUTH_TOKEN="$(openssl rand -hex 24)" node daemon/main.js
# open http://host:4100/?token=...
```

With a token set, every `/api/*` route requires it — as `?token=…` or as an
`Authorization: Bearer …` header; the dashboard page and `/metrics` stay open (the page
needs to load before it can read the token from its URL, and a static Prometheus scraper
has nowhere to put a query token). Use TLS at the reverse proxy so the token is not sent in
clear text. For anything stronger, rely on the reverse proxy's own authentication.

## Letting a remote tool queue here

The same published port carries the [lease API](network.md), so a tool that cannot reach the
socket — a container, another box — takes its number over HTTPS with no extra listener,
route or firewall rule:

```sh
# on the remote caller
export TAN_HTTP=https://take-a-number.example.net
export TAN_AUTH_TOKEN=…
```

Three things to know before you do it:

- **Set `TAN_AUTH_TOKEN`.** Whenever the HTTP port is reachable from beyond loopback, the
  token is not optional: it is the only thing between a caller and your queue.
- **The token is the whole authentication.** Whoever holds it may take leases, wait in your
  queue and cancel their own waiters, exactly as any local process may today. It is a shared
  secret, not a per-user credential; per-`harness` tokens are not a thing yet.
- **A remote session has no connection to die.** Its leases are freed by the grant TTL (a
  granted slot nobody claims, 30 s) and by the idle session sweep (2 minutes quiet, and only
  once it holds nothing), not by a socket close, and at most `--max-http-sessions` (default
  128) may be live at once. See [session lifetime](network.md#session-lifetime).

With no token the lease API is open to whatever can reach the port — the same trust the
dashboard's write buttons already have. That is a loopback or own-your-network posture, not
a published one.

## Metrics

`GET /metrics` on the daemon's HTTP port, in the Prometheus text exposition format, rendered
by hand (no client library). It exposes nothing the dashboard does not already show.

- **Gauges:** `tan_up{version}`, `tan_uptime_seconds`, `tan_identities`,
  `tan_queue_depth{queue}`, `tan_queue_limit{queue}` (0 = unlimited),
  `tan_queue_active{queue}`, `tan_queue_longest_wait_seconds{queue}`,
  `tan_queue_longest_lease_age_seconds{queue}`, `tan_identity_leases{identity}`,
  `tan_identity_waiters{identity}`.
- **Counters** (reset on daemon restart; use `increase()`/`rate()`):
  `tan_grants_total{queue,identity}`, `tan_releases_total{queue,reason}`,
  `tan_cancellations_total{queue,reason}`, `tan_rejections_total{queue,reason}`,
  `tan_identity_ups_total`. `queue` is `unmapped` for unmapped-model traffic.
- **Histograms:** `tan_wait_seconds{queue}` (time queued before a grant) and
  `tan_run_seconds{queue}` (how long a lease ran).

```yaml
scrape_configs:
  - job_name: take-a-number
    metrics_path: /metrics
    static_configs:
      - targets: ["localhost:4100"]
```

## Audit log

Every grant, release, cancellation, rejection and identity change is appended as one JSON
line to `<audit dir>/YYYY-MM-DD.jsonl`, with 14 days of retention. `tan tail --limit 20`
and `GET /api/audit` read it back. Past days are never rewritten.

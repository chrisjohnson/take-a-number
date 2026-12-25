// take-a-number daemon entrypoint.
//
// Listens on a UDS (protocol only) and a TCP port (protocol + HTTP + dashboard,
// routed by sniffing the first line of each connection). The HTTP surface
// (dashboard + JSON API, optional ?token= auth) lives in lib/http.js.

import { createServer } from 'node:net';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostname, userInfo } from 'node:os';

import { Queues } from './lib/queues.js';
import { Audit } from './lib/audit.js';
import { EventFeed, handleConnection, connectEvents } from './lib/protocol.js';
import { httpHandler } from './lib/http.js';
import { createMetrics } from './lib/metrics.js';
import { ConfigError, readConfigFile, serializeConfig } from './lib/config.js';
import { createRouter, createRouterState } from './lib/router.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// The release version lives in package.json (the Dockerfile ships it beside daemon/).
// '0.0.0-unknown' only appears if that file is missing, which should be loud, not a
// plausible-looking old number.
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version || '0.0.0-unknown';
  } catch {
    return '0.0.0-unknown';
  }
})();

function parseArgs(argv) {
  const args = {
    sock: process.env.TAN_SOCK || '/run/take-a-number/tan.sock',
    tcp: process.env.TAN_TCP || '127.0.0.1:4100',
    config: process.env.TAN_CONFIG || '/etc/take-a-number/config.json',
    audit: process.env.TAN_AUDIT || '/var/lib/take-a-number/audit',
    dashboard: process.env.TAN_DASHBOARD || join(__dirname, '..', 'dashboard'),
    authToken: process.env.TAN_AUTH_TOKEN ?? '',
    allowNonLoopback: process.env.TAN_ALLOW_NON_LOOPBACK === '1',
    maxHttpSessions: process.env.TAN_MAX_HTTP_SESSIONS ?? '128',
    routerState: process.env.TAN_ROUTER_STATE ?? '',
    version: false,
    help: false,
    check: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--sock': args.sock = argv[++i]; break;
      case '--tcp': args.tcp = argv[++i]; break;
      case '--config': args.config = argv[++i]; break;
      case '--audit': args.audit = argv[++i]; break;
      case '--dashboard': args.dashboard = argv[++i]; break;
      case '--auth-token': args.authToken = argv[++i]; break;
      case '--max-http-sessions': args.maxHttpSessions = argv[++i]; break;
      case '--router-state': args.routerState = argv[++i]; break;
      case '--allow-non-loopback': args.allowNonLoopback = true; break;
      case '--check': args.check = true; break;
      case '--version': args.version = true; break;
      case '--help': args.help = true; break;
      default:
        process.stderr.write(`unknown argument: ${arg}\n`);
        process.exit(2);
    }
  }
  // Default: beside the audit files — the routing state is daemon bookkeeping
  // like the audit log, and both belong to the same service directory.
  if (args.routerState === '') args.routerState = join(args.audit, 'router-state.json');
  return args;
}

const HELP = `take-a-number daemon ${VERSION}

usage: node daemon/main.js [options]

Every option can also be set with an environment variable; a flag wins over the
variable, which wins over the default.

  --sock PATH        UDS path                         $TAN_SOCK    (default /run/take-a-number/tan.sock)
  --tcp HOST:PORT    TCP listen address; protocol,    $TAN_TCP     (default 127.0.0.1:4100)
                     HTTP API and dashboard. Loopback only.
  --config PATH      queue config JSON                $TAN_CONFIG  (default /etc/take-a-number/config.json)
  --audit DIR        audit JSONL directory            $TAN_AUDIT   (default /var/lib/take-a-number/audit)
  --dashboard DIR    dashboard static files           $TAN_DASHBOARD (default <repo>/dashboard)
  --auth-token T     require ?token=T on the HTTP API $TAN_AUTH_TOKEN (default: empty = open).
                     The dashboard page itself stays open so its JS can read the
                     token from the URL and carry it on every API call.
  --max-http-sessions N
                     live HTTP lease sessions allowed before    $TAN_MAX_HTTP_SESSIONS
                     /api/lease/open answers 429. 0 = no bound    (default 128)
                     Only HTTP needs a bound: a socket connection that dies is
                     noticed immediately, a session is retired by its idle bound.
  --allow-non-loopback
                     permit --tcp on a non-loopback   $TAN_ALLOW_NON_LOOPBACK=1
                     address. Containerized deployments only: docker port publishing
                     forwards to the container's bridge IP, which a loopback bind never
                     sees. The isolation then comes from the host-side publish
                     (127.0.0.1:HOSTPORT:4100). Never use this for a native service.
  --router-state PATH router state JSON (session affinity +   $TAN_ROUTER_STATE
                      alternation parity for model aliases).   (default <audit>/router-state.json)
                      Loaded at start, written debounced on
                      change; missing or corrupt starts empty.
  --check            validate the config file and exit (0 = ok)
  --version          print the version
  --help             this text

Running as a regular user (no /run or /etc access):

  TAN_SOCK=$XDG_RUNTIME_DIR/tan.sock TAN_CONFIG=./tan.config.json TAN_AUDIT=./audit \\
    node daemon/main.js

Config reference: docs/configuration.md
`;

const args = parseArgs(process.argv.slice(2));
// Kept as text until validated: Number('') is 0, and 0 already means "no bound",
// so an empty environment variable must not silently unbind the cap.
if (!/^\d+$/.test(String(args.maxHttpSessions))) {
  process.stderr.write(`take-a-number: --max-http-sessions / $TAN_MAX_HTTP_SESSIONS must be an integer >= 0 (0 = no bound), got ${JSON.stringify(args.maxHttpSessions)}\n`);
  process.exit(2);
}
args.maxHttpSessions = Number(args.maxHttpSessions);
if (args.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (args.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

// --- config -----------------------------------------------------------------

function loadConfig(path) {
  let loaded;
  try {
    loaded = readConfigFile(path);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`take-a-number: invalid config: ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
  if (!loaded.found) {
    process.stderr.write(`take-a-number: no config at ${path}; starting with no queues (all calls unlimited)\n`);
  }
  for (const warning of loaded.warnings) process.stderr.write(`take-a-number: config warning: ${warning}\n`);
  return loaded.config;
}

const config = loadConfig(args.config);
if (args.check) {
  const routers = config.routers.length === 0 ? '' : `, ${config.routers.length} router${config.routers.length === 1 ? '' : 's'}`;
  process.stdout.write(`${args.config}: ok (${config.queues.length} queue${config.queues.length === 1 ? '' : 's'}${routers})\n`);
  process.exit(0);
}

// --- core --------------------------------------------------------------------

const startedAt = Date.now();
const uptimeMs = () => Date.now() - startedAt;

const audit = new Audit(args.audit, (line) => process.stderr.write(`take-a-number: ${line}\n`));
const queues = new Queues({
  queues: config.queues,
  unmapped: config.unmapped,
  queueLimit: config.queueLimit,
  routers: config.routers,
});
// Smart router: session affinity + alternation parity live in a small JSON
// state file (loaded at startup, written debounced on change, flushed on
// shutdown). A missing or corrupt file starts empty — routing state is an
// optimisation, and a router failure degrades to the unmapped policy, never
// to a failed call. The router reads the queue state (free slots, waiters)
// and the live router definitions straight off `queues`.
const routerState = createRouterState({ path: args.routerState });
queues.router = createRouter({ queues, state: routerState });
const feed = new EventFeed();
feed.setFrameBuilder(() => ({ type: 'status', asOf: Date.now(), uptimeMs: uptimeMs(), version: VERSION, ...queues.snapshot() }));
connectEvents(queues, feed, audit);

// Prometheus /metrics: observe the event stream (counters/histograms) and
// read the snapshot at scrape time (gauges). Observing never gates the queue.
const metrics = createMetrics({ queues, version: VERSION, startedAt });
const baseOnEvent = queues.onEvent;
queues.onEvent = (type, payload) => {
  baseOnEvent(type, payload);
  try {
    metrics.observe(type, payload);
  } catch {
    // a metrics bug must never break the queue
  }
};

// Free granted slots that were never claimed within the grant TTL (a static
// client that never sent its request, or a dynamic client whose claim token
// lapsed), and drop lapsed claim tokens. The Queues class itself is timer-free;
// this is the one daemon-side clock that drives the sweep.
//
// The same sweep retires HTTP lease sessions (docs/network.md): an HTTP caller
// has no connection to close when it dies, so a session that has gone quiet and
// holds nothing is torn down here the way a socket close would have torn it down.
// Socket identities are never eligible, so identity lifetime is still connection
// lifetime for everything that speaks the protocol.
const grantSweepMs = 5000;
const httpSessionIdleMs = 120000;
const grantSweep = setInterval(() => {
  try {
    queues.sweepStaleGrants();
  } catch {
    // a sweep failure must never take the daemon down
  }
  try {
    queues.reapIdleHttpSessions(httpSessionIdleMs);
  } catch {
    // ditto
  }
}, grantSweepMs);
grantSweep.unref();

// Live reconfiguration (dashboard "Limits", `set-limits`) is written back to the
// config file so it survives a restart. Persistence is best-effort — the in-memory
// change stands even when the file is read-only — but a failure is logged once per
// attempt rather than swallowed silently.
const persistConfig = () => {
  const snapshot = {
    queues: queues.entries(),
    unmapped: queues.unmapped,
    queueLimit: queues.queueLimit,
    routers: queues.routers,
  };
  try {
    mkdirSync(dirname(args.config), { recursive: true });
    writeFileSync(args.config, serializeConfig(snapshot), 'utf8');
  } catch (error) {
    process.stderr.write(`take-a-number: could not persist config to ${args.config}: ${error.message} (change applies until restart)\n`);
    throw error;
  }
};

audit.record({ event: 'daemon_started', version: VERSION, pid: process.pid, queues: config.queues.map((q) => ({ id: q.id, limit: q.limit === Infinity ? null : q.limit, models: q.models ?? [] })) });

// --- servers -----------------------------------------------------------------

const handleHttp = httpHandler({ queues, audit, feed, version: VERSION, uptimeMs, persistConfig, dashboard: args.dashboard, authToken: args.authToken, metrics, maxHttpSessions: args.maxHttpSessions });

function routeConnection(socket, initialData) {
  const firstLine = initialData.toString('utf8').split('\r\n')[0].split('\n')[0];
  const isHttp = /^GET |^POST |^HEAD |^PUT |^DELETE /.test(firstLine);
  if (isHttp) {
    handleHttp(socket, firstLine, initialData);
    return;
  }
  handleConnection(socket, { queues, audit, feed, version: VERSION, uptimeMs, persistConfig }, initialData);
}

const { host, port } = (() => {
  const [h, p] = args.tcp.split(':');
  return { host: h ?? '127.0.0.1', port: Number(p) };
})();
if (host !== '127.0.0.1' && host !== 'localhost' && !args.allowNonLoopback) {
  process.stderr.write('take-a-number: TCP must bind loopback (127.0.0.1); refusing (pass --allow-non-loopback for containerized deployments)\n');
  process.exit(2);
}
if (host !== '127.0.0.1' && host !== 'localhost') {
  process.stderr.write('take-a-number: warning: TCP bound to non-loopback ' + host + ' (--allow-non-loopback)\n');
}

// A peer that resets its connection (a client closing with unread data, a pod killed mid-request) emits 'error' on the
// socket. With no listener Node rethrows it and the whole daemon dies, taking every in-memory lease with it. The socket is
// closed right after ('close' follows 'error'), which is all there is to do.
const ignoreSocketError = (socket) => socket.on('error', () => {});

const tcpServer = createServer((socket) => {
  ignoreSocketError(socket);
  socket.once('data', (chunk) => routeConnection(socket, chunk));
});
const udsServer = createServer((socket) => {
  ignoreSocketError(socket);
  socket.once('data', (chunk) => handleConnection(socket, { queues, audit, feed, version: VERSION, uptimeMs, persistConfig }, chunk));
});

const shutdown = (signal) => {
  process.stderr.write(`take-a-number: ${signal} received, shutting down\n`);
  audit.record({ event: 'daemon_stopped', pid: process.pid });
  try {
    routerState.flush(); // persist affinity/parity now instead of waiting for the debounce
  } catch {
    // best effort
  }
  feed.close();
  tcpServer.close();
  udsServer.close();
  try {
    writeFileSync(args.sock + '.down', String(Date.now()));
    unlinkSync(args.sock);
  } catch {
    // best effort
  }
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

tcpServer.listen(port, host, () => {
  process.stderr.write(`take-a-number ${VERSION}: TCP http+protocol on http://${host}:${port}\n`);
});
try {
  // A previous instance (or a container restart) may have left the socket
  // file behind; listen() would EADDRINUSE on it.
  if (existsSync(args.sock)) unlinkSync(args.sock);
} catch {
  // best effort — a failure surfaces as a listen error below
}
udsServer.listen(args.sock, () => {
  try {
    // 0777, not the umask default: the queue is a machine-wide service and
    // every local user's harness (dsh, opencode, the CLI) must be able to
    // connect. Node creates the socket srwxr-xr-x, which makes connect()
    // EACCES for everyone but tan — the daemon is the only authority here
    // (per-connection identity, loopback box), so world-connect is the point.
    chmodSync(args.sock, 0o777);
  } catch {
    // a mode failure is surfaced by clients as degraded, not fatal
  }
  process.stderr.write(`take-a-number ${VERSION}: UDS protocol on ${args.sock}\n`);
});
tcpServer.on('error', (error) => {
  process.stderr.write(`take-a-number: TCP listen error: ${error.message}\n`);
  process.exit(1);
});
udsServer.on('error', (error) => {
  process.stderr.write(`take-a-number: UDS listen error: ${error.message}\n`);
  process.exit(1);
});

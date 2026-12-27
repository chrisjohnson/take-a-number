// The daemon's HTTP surface: the dashboard (GET /, /static/*), Prometheus
// metrics (GET /metrics), the JSON API (GET /api/status, GET /api/audit,
// GET /api/events NDJSON, POST /api/cancel, POST /api/force-release,
// POST /api/set-limits) and the lease API (POST /api/lease/*), which lets a
// caller that cannot reach the socket take a number over HTTP (docs/network.md).
//
// Optional token auth: when `authToken` is non-empty, every route except the
// dashboard shell, its static assets and /metrics requires the token, presented
// as `?token=<authToken>` (how the dashboard carries it) or as an
// `Authorization: Bearer <authToken>` header (how a network client should: query
// strings end up in access logs). The shell stays open so the page's JS can read
// the token from the URL and carry it on every API call; /metrics exposes nothing
// the dashboard already shows and the port is loopback-only by invariant, so
// a plain static Prometheus scraper (which has nowhere to put a query token)
// can read it.

import { readFileSync, existsSync } from 'node:fs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

import { identityInfoFrom, pick, ACQUIRE_FIELDS } from './protocol.js';
import { normalizeRouters } from './config.js';
import { TanError } from './queues.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// The lease verbs a network client may call. Each mirrors one protocol request
// and answers with the same fields; `checkout` is deliberately absent — claiming
// a lease is the admission proxy's job, and it runs beside the daemon.
const LEASE_VERBS = new Set(['open', 'acquire', 'wait', 'release', 'cancel', 'close']);

// A lease `wait` long-polls for at most this long, exactly like the socket request.
const LEASE_WAIT_MAX_MS = 25000;

// How many HTTP lease sessions may be live at once (0 = no bound). A socket
// connection that dies is noticed instantly; a session is only retired by its idle
// bound, so an unbounded `open` would let a caller (or a bug) accumulate identity
// records faster than the sweep clears them.
const DEFAULT_MAX_HTTP_SESSIONS = 128;

// TanError code -> HTTP status. A client needs to tell "the queue refused me"
// (a real answer it can surface) from "the daemon is not there" (fail open).
const LEASE_STATUS = {
  BAD_REQUEST: 400,
  METHOD_NOT_ALLOWED: 405,
  UNMAPPED_REJECTED: 403,
  NO_SUCH_WAITER: 404,
  NO_SUCH_QUEUE: 404,
  NO_SUCH_ROUTE: 404,
  NO_SUCH_IDENTITY: 410,
  QUEUE_FULL: 429,
  TOO_MANY_SESSIONS: 429,
};

const STATUS_TEXT = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  410: 'Gone',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
};

const statusLine = (code) => `${code} ${STATUS_TEXT[code] ?? 'Error'}`;

export function httpHandler({ queues, audit, feed, version, uptimeMs, persistConfig, dashboard, authToken = '', metrics = null, maxHttpSessions = DEFAULT_MAX_HTTP_SESSIONS }) {
  function readBody(rawHead, maxBytes = 64 * 1024) {
    const head = Buffer.isBuffer(rawHead) ? rawHead.toString('utf8') : rawHead;
    const headerEnd = head.indexOf('\r\n\r\n');
    if (headerEnd === -1) return Promise.reject(new Error('incomplete request head'));
    const headerText = head.slice(0, headerEnd);
    let acc = head.slice(headerEnd + 4);
    const m = /Content-Length: (\d+)/i.exec(headerText);
    const wanted = m ? Number(m[1]) : 0;
    if (wanted > maxBytes) return Promise.reject(new Error('body too large'));
    if (Buffer.byteLength(acc) >= wanted) return Promise.resolve(acc.slice(0, wanted));
    return (socket) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.removeListener('data', onData);
          reject(new Error('body timeout'));
        }, 5000);
        const onData = (chunk) => {
          acc += chunk.toString('utf8');
          if (Buffer.byteLength(acc) >= wanted) {
            clearTimeout(timer);
            socket.removeListener('data', onData);
            resolve(acc.slice(0, wanted));
          }
        };
        socket.on('data', onData);
      });
  }

  // readBody settles to the body at once when it arrived with the request head,
  // and otherwise hands back a reader that waits for the rest on the socket.
  async function readBodyFrom(head, socket) {
    const body = await readBody(head);
    return typeof body === 'function' ? body(socket) : body;
  }

  function httpRespond(socket, status, contentType, body, extraHeaders = []) {
    const head = `HTTP/1.1 ${status}\r\nContent-Type: ${contentType}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\n${extraHeaders.map((h) => `${h}\r\n`).join('')}Connection: close\r\n\r\n`;
    socket.end(`${head}${body}`);
  }

  // A network client presents the token in a header so it stays out of access
  // logs; the dashboard keeps using ?token= because a page cannot read its own
  // request headers. Only the header block is scanned: a request body that
  // contains an `Authorization:` line (a forwarded request, a pasted transcript)
  // is data, not this request's credentials.
  function bearerFrom(head) {
    const raw = Buffer.isBuffer(head) ? head.toString('utf8') : String(head ?? '');
    const headerEnd = raw.search(/\r?\n\r?\n/);
    const text = headerEnd === -1 ? raw : raw.slice(0, headerEnd);
    const match = /^authorization:[ \t]*bearer[ \t]+(\S+?)[ \t]*$/im.exec(text);
    return match ? match[1] : '';
  }

  const authorized = (url, head) => {
    const presented = url.searchParams.get('token') || bearerFrom(head);
    return presented !== ''
      && Buffer.byteLength(presented) === Buffer.byteLength(authToken)
      && timingSafeEqual(Buffer.from(presented), Buffer.from(authToken));
  };

  // --- lease API (docs/network.md) -------------------------------------------
  //
  // The same requests the socket speaks, one JSON POST each, for a caller that
  // has no socket: a container, a pod, another machine. A session is opened once
  // (`open`) and refreshed by every call; the daemon's sweep retires one that goes
  // quiet, which is as close as HTTP gets to "identity lifetime = connection
  // lifetime". Whatever can present the token is trusted, exactly as whatever can
  // reach the socket is trusted today.

  function leaseFail(socket, error) {
    const code = typeof error?.code === 'string' ? error.code : 'INTERNAL';
    const message = String(error?.message ?? error);
    const status = code === 'INTERNAL' ? 500 : (LEASE_STATUS[code] ?? 400);
    return httpRespond(socket, statusLine(status), 'application/json', JSON.stringify({ error: { code, message } }));
  }

  /** The session a lease call runs in; a socket identity is not drivable over HTTP. */
  function leaseSession(payload) {
    const identityId = typeof payload.identityId === 'string' ? payload.identityId : '';
    const info = identityId === '' ? undefined : queues.identities.get(identityId);
    if (info === undefined || info.transport !== 'http') {
      throw new TanError('NO_SUCH_IDENTITY', 'no such lease session; POST /api/lease/open first');
    }
    queues.touchHttpIdentity(identityId);
    return identityId;
  }

  /**
   * Long-poll one waiter inside a single request. The socket transport parks a
   * pending wait on the connection; here the request *is* the wait, and it
   * settles on a grant, on a cancellation, or when the window expires and the
   * client is told where it still stands.
   */
  function leaseWait(waiterId, timeoutMs) {
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(value);
      };
      queues.attachWaiter(waiterId, {
        onGranted: (result) => finish({ status: 'granted', leaseId: result.lease.id, queue: result.queue, waitedMs: result.waitedMs, claimToken: result.lease.claimToken ?? null, ...(result.lease.chosenModel ? { chosenModel: result.lease.chosenModel } : {}) }),
        onRejected: () => finish({ status: 'cancelled' }),
      });
      if (settled) return; // attachWaiter drained the queue synchronously: already granted
      timer = setTimeout(() => {
        const queue = queues.snapshot().queues.find((q) => q.waiters.some((w) => w.waiterId === waiterId));
        finish({
          status: 'still-queued',
          position: queue ? queue.waiters.find((w) => w.waiterId === waiterId).position : 0,
          active: queue ? queue.used : 0,
          limit: queue ? queue.limit : null,
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  async function handleLease(socket, verb, method, payload, respond) {
    if (!LEASE_VERBS.has(verb)) throw new TanError('NO_SUCH_ROUTE', `unknown lease verb "${verb}"`);
    if (method !== 'POST') throw new TanError('METHOD_NOT_ALLOWED', `lease ${verb} needs POST`);
    switch (verb) {
      case 'open': {
        const info = identityInfoFrom(payload);
        if (info === null) throw new TanError('BAD_REQUEST', 'open needs a harness');
        if (maxHttpSessions > 0 && queues.httpSessionCount() >= maxHttpSessions) {
          // A refusal, not an outage: the daemon is there and answering, it is just
          // not taking more sessions. TanHttpClient still backs off on it (see its
          // #request), so a capped caller passes through for a while rather than
          // hammering `open`.
          throw new TanError('TOO_MANY_SESSIONS', `this daemon serves at most ${maxHttpSessions} concurrent HTTP lease sessions`);
        }
        const identityId = randomUUID();
        queues.registerIdentity(identityId, { ...info, transport: 'http', lastSeenAt: queues.now() });
        return respond({ identityId });
      }
      case 'acquire': {
        const identityId = leaseSession(payload);
        const result = queues.acquire({ identityId, ...pick(payload, ACQUIRE_FIELDS) });
        if (result.status === 'queued') {
          return respond({ status: 'queued', waiterId: result.waiter.id, queue: result.queue, position: result.position, active: result.active, limit: result.limit, ...(result.chosenModel ? { chosenModel: result.chosenModel } : {}) });
        }
        return respond({ status: result.status, leaseId: result.lease.id, queue: result.queue, claimToken: result.lease.claimToken ?? null, ...(result.chosenModel ? { chosenModel: result.chosenModel } : {}) });
      }
      case 'wait': {
        leaseSession(payload);
        const { waiterId, timeoutMs } = payload;
        if (typeof waiterId !== 'string') throw new TanError('BAD_REQUEST', 'wait needs a waiterId');
        if (queues.waiters.get(waiterId) === undefined) {
          // The waiter may have been promoted while no poll was in flight.
          const grant = queues.takeGrant(waiterId);
          if (grant !== undefined) {
            return respond({ status: 'granted', leaseId: grant.leaseId, queue: grant.queue, waitedMs: grant.waitedMs, claimToken: grant.claimToken ?? null, ...(grant.chosenModel ? { chosenModel: grant.chosenModel } : {}) });
          }
          throw new TanError('NO_SUCH_WAITER', `unknown waiter "${waiterId}"`);
        }
        const timeout = Math.min(Math.max(Number(timeoutMs) || LEASE_WAIT_MAX_MS, 1000), LEASE_WAIT_MAX_MS);
        return respond(await leaseWait(waiterId, timeout));
      }
      case 'release': {
        leaseSession(payload);
        if (typeof payload.leaseId !== 'string') throw new TanError('BAD_REQUEST', 'release needs a leaseId');
        const reason = typeof payload.reason === 'string' && payload.reason !== '' ? payload.reason : 'released';
        // Optional outcome fields (generated-token count / finish reason) pass
        // through to the same verbatim audit as the socket route; Queues validates.
        return respond({ released: queues.release(payload.leaseId, reason, { tokensOut: payload.tokensOut, finishReason: payload.finishReason }) });
      }
      case 'cancel': {
        leaseSession(payload);
        if (typeof payload.waiterId !== 'string') throw new TanError('BAD_REQUEST', 'cancel needs a waiterId');
        return respond({ cancelled: queues.cancel(payload.waiterId) });
      }
      default: { // close
        const identityId = leaseSession(payload);
        return respond({ closed: true, ...queues.identityDown(identityId) });
      }
    }
  }

  async function handleHttp(socket, requestLine, initialData) {
    const [method, target] = requestLine.split(' ');
    const url = new URL(target, 'http://localhost');
    const path = url.pathname;
    if (authToken !== '') {
      const open = method === 'GET' && (path === '/' || path === '/index.html' || path === '/metrics' || path.startsWith('/static/'));
      if (!open && !authorized(url, initialData)) {
        return httpRespond(socket, '401 Unauthorized', 'application/json', JSON.stringify({ error: 'missing or invalid token' }));
      }
    }
    if (method === 'OPTIONS') {
      return httpRespond(socket, '204 No Content', 'text/plain', '');
    }
    try {
      if (path.startsWith('/api/lease/')) {
        const verb = path.slice('/api/lease/'.length);
        let payload;
        try {
          const body = await readBodyFrom(initialData, socket);
          payload = body === '' ? {} : JSON.parse(body);
        } catch (error) {
          return leaseFail(socket, new TanError('BAD_REQUEST', `unreadable body: ${error?.message ?? error}`));
        }
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
          return leaseFail(socket, new TanError('BAD_REQUEST', 'body must be a JSON object'));
        }
        // A lease call answers with the protocol's fields, unwrapped; the socket
        // transport's `{ id, ok }` envelope is a framing detail of NDJSON.
        const respond = (fields) => {
          try {
            httpRespond(socket, '200 OK', 'application/json', JSON.stringify(fields));
          } catch {
            // the caller hung up mid-wait; the session's idle bound cleans up
          }
        };
        try {
          return await handleLease(socket, verb, method, payload, respond);
        } catch (error) {
          return leaseFail(socket, error);
        }
      }

      if (method === 'GET' && path === '/metrics') {
        if (metrics === null) return httpRespond(socket, '404 Not Found', 'application/json', JSON.stringify({ error: 'not found' }));
        return httpRespond(socket, '200 OK', 'text/plain; version=0.0.4; charset=utf-8', metrics.render());
      }
      if (method === 'GET' && path === '/api/status') {
        return httpRespond(socket, '200 OK', 'application/json', JSON.stringify({ uptimeMs: uptimeMs(), version, ...queues.snapshot() }));
      }
      if (method === 'GET' && path === '/api/audit') {
        const { lines, total, truncated } = audit.query({
          identity: url.searchParams.get('identity') ?? undefined,
          queue: url.searchParams.get('queue') ?? undefined,
          model: url.searchParams.get('model') ?? undefined,
          kind: url.searchParams.get('kind') ?? undefined,
          modality: url.searchParams.get('modality') ?? undefined,
          from: url.searchParams.has('from') ? Number(url.searchParams.get('from')) : undefined,
          to: url.searchParams.has('to') ? Number(url.searchParams.get('to')) : undefined,
          limit: Math.min(Math.max(Number(url.searchParams.get('limit') ?? 200), 1), 2000),
        });
        return httpRespond(socket, '200 OK', 'application/json', JSON.stringify({ lines, total, truncated }));
      }
      if (method === 'GET' && path === '/api/events') {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-cache\r\nAccess-Control-Allow-Origin: *\r\nConnection: keep-alive\r\n\r\n');
        const unsubscribe = feed.subscribe((line) => {
          try {
            socket.write(line);
          } catch {
            // gone
          }
        });
        socket.on('close', unsubscribe);
        return; // keep the socket open
      }
      if (method === 'POST' && path === '/api/cancel') {
        const body = await readBodyFrom(initialData, socket);
        const { waiterId } = body === '' ? {} : JSON.parse(body);
        if (typeof waiterId !== 'string') return httpRespond(socket, '400 Bad Request', 'application/json', JSON.stringify({ error: 'waiterId required' }));
        return httpRespond(socket, '200 OK', 'application/json', JSON.stringify({ cancelled: queues.cancel(waiterId) }));
      }
      if (method === 'POST' && path === '/api/force-release') {
        const body = await readBodyFrom(initialData, socket);
        const { leaseId } = body === '' ? {} : JSON.parse(body);
        if (typeof leaseId !== 'string') return httpRespond(socket, '400 Bad Request', 'application/json', JSON.stringify({ error: 'leaseId required' }));
        return httpRespond(socket, '200 OK', 'application/json', JSON.stringify({ released: queues.forceRelease(leaseId) }));
      }
      if (method === 'POST' && path === '/api/set-limits') {
        const body = await readBodyFrom(initialData, socket);
        const payload = JSON.parse(body === '' ? '{}' : body);
        if (!Array.isArray(payload.queues)) {
          return httpRespond(socket, '400 Bad Request', 'application/json', JSON.stringify({ error: 'queues array required' }));
        }
        queues.configure(payload.queues.map((entry) => ({ ...entry, limit: entry.unlimited === true ? Infinity : entry.limit })));
        if (Number.isInteger(payload.queueLimit) && payload.queueLimit >= 1) queues.queueLimit = payload.queueLimit;
        if (payload.unmapped === 'unlimited' || payload.unmapped === 'reject') queues.unmapped = payload.unmapped;
        // Routers omitted = keep the ones already configured (like a queue's
        // omitted models/title); present = validated and replaced.
        if (payload.routers !== undefined) {
          const { routers: normalized } = normalizeRouters(payload.routers, queues.entries());
          queues.configureRouters(normalized);
        }
        try {
          persistConfig();
        } catch {
          // best effort
        }
        return httpRespond(socket, '200 OK', 'application/json', JSON.stringify(queues.snapshot()));
      }
      if (method === 'GET' && (path === '/' || path === '/index.html')) {
        const index = join(dashboard, 'index.html');
        if (existsSync(index)) {
          return httpRespond(socket, '200 OK', MIME['.html'], readFileSync(index, 'utf8'));
        }
        return httpRespond(socket, '200 OK', 'text/plain; charset=utf-8', `take-a-number ${version} — dashboard not installed\n`);
      }
      if (method === 'GET' && path.startsWith('/static/')) {
        const name = path.slice('/static/'.length);
        if (name.includes('..') || name.includes('\0')) return httpRespond(socket, '400 Bad Request', 'text/plain', 'bad path');
        const file = join(dashboard, name);
        if (!file.startsWith(dashboard) || !existsSync(file)) return httpRespond(socket, '404 Not Found', 'text/plain', 'not found');
        const ext = file.slice(file.lastIndexOf('.'));
        return httpRespond(socket, '200 OK', MIME[ext] ?? 'application/octet-stream', readFileSync(file));
      }
      return httpRespond(socket, '404 Not Found', 'application/json', JSON.stringify({ error: 'not found' }));
    } catch (error) {
      try {
        httpRespond(socket, '500 Internal Server Error', 'application/json', JSON.stringify({ error: String(error?.message ?? error) }));
      } catch {
        socket.destroy();
      }
    }
    void initialData;
  }

  return handleHttp;
}

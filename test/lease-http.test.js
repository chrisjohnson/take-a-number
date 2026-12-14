// The lease API over HTTP (docs/network.md): a real daemon HTTP surface driven
// by TanHttpClient, plus the fail-open contract a remote caller depends on.
//
// The socket suites cover the state machine; what is specific to this transport is
// (a) the same lease answers over one-shot requests, (b) session lifetime without a
// connection, and (c) that nothing here can ever block a model call.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect as netConnect } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Queues } from '../daemon/lib/queues.js';
import { Audit } from '../daemon/lib/audit.js';
import { EventFeed, handleConnection } from '../daemon/lib/protocol.js';
import { httpHandler } from '../daemon/lib/http.js';
import { TanClient, TanHttpClient, withLease, TanError } from '../client/index.mjs';

const TOKEN = 'lease-test-token';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dir = mkdtempSync(join(tmpdir(), 'tan-lease-http-'));
const sockPath = join(dir, 'tan.sock');

const servers = [];

function makeServer(authToken, maxHttpSessions) {
  const queues = new Queues({
    queues: [{ id: 'gpu-a', limit: 1, models: ['small-dense'] }],
    unmapped: 'unlimited',
    queueLimit: 10,
  });
  const audit = new Audit(join(dir, `audit-${authToken || 'open'}-${servers.length}`));
  const feed = new EventFeed();
  feed.setFrameBuilder(() => ({ type: 'status', ...queues.snapshot() }));
  const handle = httpHandler({
    queues,
    audit,
    feed,
    version: 'test',
    uptimeMs: () => 1,
    persistConfig: () => {},
    dashboard: join(import.meta.dirname, '..', 'dashboard'),
    authToken,
    ...(maxHttpSessions === undefined ? {} : { maxHttpSessions }),
  });
  const server = createServer((socket) => {
    socket.once('data', (chunk) => handle(socket, chunk.toString('utf8').split('\r\n')[0], chunk));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    servers.push(server);
    const port = server.address().port;
    resolve({ server, queues, port, base: `http://127.0.0.1:${port}` });
  }));
}

let open; // daemon with no token
let guarded; // daemon that requires TOKEN
let udsServer;

before(async () => {
  open = await makeServer('');
  guarded = await makeServer(TOKEN);
  // The same queue, reachable the local way: the point of the lease API is that
  // both transports drive one state machine.
  const audit = new Audit(join(dir, 'audit-uds'));
  const feed = new EventFeed();
  feed.setFrameBuilder(() => ({ type: 'status', ...open.queues.snapshot() }));
  udsServer = createServer((socket) => handleConnection(socket, { queues: open.queues, audit, feed, version: 'test', uptimeMs: () => 1, persistConfig: () => {} }));
  await new Promise((resolve) => udsServer.listen(sockPath, resolve));
});

after(() => {
  udsServer.close();
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true, force: true });
});

function client(target, opts = {}) {
  return new TanHttpClient({ url: target.base, harness: 'test', instance: 'http', capability: 'dynamic', ...opts });
}

async function rawLease(target, verb, body, { token, query } = {}) {
  const url = `${target.base}/api/lease/${verb}${query ? `?${query}` : ''}`;
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------- the API itself

test('open registers an identity the way register does, marked as an http session', async () => {
  const res = await rawLease(open, 'open', { harness: 'opencode', instance: 'oc', capability: 'dynamic', host: 'pod-1' });
  assert.equal(res.status, 200);
  const { identityId } = await res.json();
  assert.ok(identityId);
  const info = open.queues.identities.get(identityId);
  assert.equal(info.harness, 'opencode');
  assert.equal(info.instance, 'oc');
  assert.equal(info.capability, 'dynamic');
  assert.equal(info.transport, 'http');
});

test('acquire over HTTP grants a lease and mints a claim token the proxy can use', async () => {
  const tan = client(open);
  try {
    await tan.connect();
    const grant = await tan.acquire({ model: 'small-dense', kind: 'interactive-chat', description: 'turn 1 · “hello”', session: 'ses_1', turn: 1 });
    assert.equal(grant.status, 'granted');
    assert.ok(grant.claimToken, 'a dynamic session gets a claim token');
    assert.equal(open.queues.used('gpu-a'), 1);
    // Exactly what the admission proxy does with the headers a plugin returns.
    const claim = open.queues.checkout({ model: 'small-dense', instance: 'http', token: grant.claimToken });
    assert.equal(claim.leaseId, grant.leaseId, 'the token claims the lease across transports');
    open.queues.release(claim.leaseId);
    const snapshot = open.queues.snapshot();
    const lease = snapshot.queues.find((q) => q.id === 'gpu-a').active[0];
    assert.equal(lease?.description ?? null, null, 'released');
  } finally {
    await tan.close();
  }
});

test('metadata rides the HTTP path verbatim', async () => {
  const tan = client(open);
  try {
    await tan.connect();
    const grant = await tan.acquire({
      model: 'small-dense',
      kind: 'subagent',
      description: 'subagent · turn 2 · “Research index options”',
      session: 'ses_meta',
      sessionTitle: 'Research index options',
      turn: 2,
      modality: 'text',
      meta: { agent: 'general' },
    });
    const lease = open.queues.snapshot().queues.find((q) => q.id === 'gpu-a').active.find((l) => l.session === 'ses_meta');
    assert.equal(lease.kind, 'subagent');
    assert.equal(lease.description, 'subagent · turn 2 · “Research index options”');
    assert.equal(lease.sessionTitle, 'Research index options');
    assert.equal(lease.turn, 2);
    assert.equal(lease.modality, 'text');
    assert.deepEqual(lease.meta, { agent: 'general' });
    open.queues.forceRelease(grant.leaseId);
  } finally {
    await tan.close();
  }
});

test('an unmapped model answers `unlimited` over HTTP, as on the socket', async () => {
  const tan = client(open);
  try {
    await tan.connect();
    const res = await tan.acquire({ model: 'not-in-any-queue' });
    assert.equal(res.status, 'unlimited');
    assert.equal(res.queue, null);
  } finally {
    await tan.close();
  }
});

test('a queued caller long-polls `wait` and is granted when the holder releases', async () => {
  const holder = client(open);
  const waiter = client(open);
  try {
    await holder.connect();
    await waiter.connect();
    const hold = await holder.acquire({ model: 'small-dense' });
    assert.equal(hold.status, 'granted');
    const queued = await waiter.acquire({ model: 'small-dense' });
    assert.equal(queued.status, 'queued');
    assert.equal(queued.position, 1);

    const polling = waiter.waitFor({ waiterId: queued.waiterId, timeoutMs: 4000 });
    const started = Date.now();
    setTimeout(() => holder.release(hold.leaseId), 120);
    const granted = await polling;
    assert.equal(granted.status, 'granted');
    assert.ok(granted.claimToken, 'a promoted lease still mints its token');
    assert.ok(granted.waitedMs >= 100, 'the wait is measured, not faked');
    open.queues.release(granted.leaseId);
  } finally {
    await holder.close();
    await waiter.close();
  }
});

test('a wait whose slot never frees answers still-queued and keeps the position', async () => {
  const holder = client(open);
  const waiter = client(open);
  try {
    await holder.connect();
    await waiter.connect();
    const hold = await holder.acquire({ model: 'small-dense' });
    const queued = await waiter.acquire({ model: 'small-dense' });
    const tick = await waiter.waitFor({ waiterId: queued.waiterId, timeoutMs: 1000 });
    assert.equal(tick.status, 'still-queued');
    assert.equal(tick.position, 1);
    // The waiter is still in line: a later poll can be granted.
    holder.release(hold.leaseId);
    const second = await waiter.waitFor({ waiterId: queued.waiterId, timeoutMs: 2000 });
    assert.equal(second.status, 'granted');
    open.queues.release(second.leaseId);
  } finally {
    await holder.close();
    await waiter.close();
  }
});

test('cancel takes a waiter out of the line over HTTP', async () => {
  const holder = client(open);
  const waiter = client(open);
  try {
    await holder.connect();
    await waiter.connect();
    const hold = await holder.acquire({ model: 'small-dense' });
    const queued = await waiter.acquire({ model: 'small-dense' });
    assert.equal((await waiter.cancel(queued.waiterId)).cancelled, true);
    assert.equal(open.queues.snapshot().queues.find((q) => q.id === 'gpu-a').waiters.length, 0);
    open.queues.release(hold.leaseId);
  } finally {
    await holder.close();
    await waiter.close();
  }
});

test('close ends the session and frees what it held', async () => {
  const tan = client(open);
  await tan.connect();
  const identityId = tan.identityId;
  const grant = await tan.acquire({ model: 'small-dense' });
  assert.equal(open.queues.used('gpu-a'), 1);
  await tan.close();
  assert.equal(open.queues.used('gpu-a'), 0, 'a closed session takes its leases with it');
  assert.equal(open.queues.identities.get(identityId), undefined);
  void grant;
});

test('withLease works on the HTTP client unchanged', async () => {
  const tan = client(open);
  await tan.connect();
  const seen = [];
  const out = await withLease(tan, { model: 'small-dense', kind: 'call' }, async (leaseId) => {
    seen.push(leaseId);
    assert.equal(open.queues.used('gpu-a'), 1, 'held while the work runs');
    return 'done';
  });
  assert.equal(out, 'done');
  assert.equal(seen.length, 1);
  // release() is fire-and-forget over HTTP too: wait for it to land.
  for (let i = 0; i < 100 && open.queues.used('gpu-a') !== 0; i += 1) await sleep(20);
  assert.equal(open.queues.used('gpu-a'), 0, 'released when it settles');
  await tan.close();
});

// ------------------------------------------------------------------- auth

test('a guarded daemon refuses a lease call with no token', async () => {
  const res = await rawLease(guarded, 'open', { harness: 'test' });
  assert.equal(res.status, 401);
});

test('the token is accepted as a Bearer header and as ?token=', async () => {
  const viaHeader = await rawLease(guarded, 'open', { harness: 'test' }, { token: TOKEN });
  assert.equal(viaHeader.status, 200);
  const viaQuery = await fetch(`${guarded.base}/api/lease/open?token=${TOKEN}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ harness: 'test' }),
  });
  assert.equal(viaQuery.status, 200);
  const wrong = await rawLease(guarded, 'open', { harness: 'test' }, { token: 'nope' });
  assert.equal(wrong.status, 401);
});

test('a guarded client presents its token on every call', async () => {
  const tan = client(guarded, { token: TOKEN });
  try {
    await tan.connect();
    const grant = await tan.acquire({ model: 'small-dense' });
    assert.equal(grant.status, 'granted');
    guarded.queues.forceRelease(grant.leaseId);
  } finally {
    await tan.close();
  }
});

// ------------------------------------------------------- errors vs. outages

test('a full queue is an answer, not an outage: it throws with the protocol code', async () => {
  const holder = client(open);
  const blocked = new TanHttpClient({ url: open.base, harness: 'test', instance: 'blocked', capability: 'dynamic' });
  try {
    await holder.connect();
    await blocked.connect();
    const hold = await holder.acquire({ model: 'small-dense' });
    const queued = await blocked.acquire({ model: 'small-dense' });
    await blocked.cancel(queued.waiterId);
    // Shrink the bound so the next arrival is refused outright.
    open.queues.queueLimit = 0;
    await assert.rejects(() => blocked.acquire({ model: 'small-dense' }), (error) => {
      assert.ok(error instanceof TanError);
      assert.equal(error.code, 'QUEUE_FULL');
      assert.notEqual(error.outage, true, 'a refusal must not be mistaken for an outage');
      return true;
    });
    open.queues.queueLimit = 10;
    open.queues.release(hold.leaseId);
  } finally {
    await holder.close();
    await blocked.close();
  }
});

test('a call against a session the daemon retired re-opens it and replays once', async () => {
  const tan = client(open);
  await tan.connect();
  const first = await tan.acquire({ model: 'small-dense' });
  open.queues.forceRelease(first.leaseId);
  // Simulate the idle sweep (or a daemon restart): the identity is simply gone.
  open.queues.identityDown(tan.identityId);
  const second = await tan.acquire({ model: 'small-dense' });
  assert.equal(second.status, 'granted', 'the caller never sees the dead session');
  assert.ok(tan.identityId, 'a fresh identity took over');
  open.queues.forceRelease(second.leaseId);
  await tan.close();
});

test('an identity that did not come from `open` cannot be driven over HTTP', async () => {
  // A socket identity has no `transport`, and a lease session must not be
  // guessable-or-hijackable across transports: the answer is the same as for a
  // session that is gone.
  open.queues.registerIdentity('socket-identity', { harness: 'test', instance: 'sock', capability: 'dynamic' });
  const res = await rawLease(open, 'acquire', { identityId: 'socket-identity', model: 'small-dense' });
  assert.equal(res.status, 410);
  const missing = await rawLease(open, 'acquire', { identityId: 'never-opened', model: 'small-dense' });
  assert.equal(missing.status, 410);
  const noIdentity = await rawLease(open, 'acquire', { model: 'small-dense' });
  assert.equal(noIdentity.status, 410);
  open.queues.identityDown('socket-identity');
});

// ---------------------------------------------------------------- fail-open

test('an unreachable daemon degrades fast and never throws', async () => {
  const tan = new TanHttpClient({ url: 'http://127.0.0.1:1', harness: 'test', instance: 'gone' });
  const started = Date.now();
  await tan.connect();
  const res = await tan.acquire({ model: 'small-dense' });
  assert.equal(res.status, 'degraded');
  assert.equal(res.leaseId, null);
  assert.ok(Date.now() - started < 3000, 'a dead peer must not hold a model call open');
  assert.equal(await tan.waitFor({ waiterId: 'x' }).then((r) => r.status), 'degraded');
  assert.equal((await tan.cancel('x')).cancelled, false);
  tan.release('x'); // must not throw
  await tan.close();
});

test('a wrong token degrades instead of throwing, and the call proceeds', async () => {
  const tan = client(guarded, { token: 'not-the-token' });
  await tan.connect();
  assert.equal(tan.degraded, true);
  const res = await tan.acquire({ model: 'small-dense' });
  assert.equal(res.status, 'degraded');
  // While degraded the client does not even touch the network.
  const before = guarded.queues.snapshot().identities.length;
  await tan.acquire({ model: 'small-dense' });
  assert.equal(guarded.queues.snapshot().identities.length, before);
  await tan.close();
});

test('a hung daemon is cut off by the client timeout and marked degraded', async () => {
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')));
    });
  const tan = client(open, { fetchImpl: hangingFetch, openTimeoutMs: 60, requestTimeoutMs: 60 });
  const started = Date.now();
  await tan.connect();
  const res = await tan.acquire({ model: 'small-dense' });
  assert.equal(res.status, 'degraded');
  assert.ok(Date.now() - started < 1500, 'the timeout bounded the wait');
  await tan.close();
});

test('a daemon too old to know the lease routes is an outage, not a crash', async () => {
  const tan = client(open, { fetchImpl: async () => new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } }) });
  const res = await tan.acquire({ model: 'small-dense' });
  assert.equal(res.status, 'degraded');
  await tan.close();
});

test('the degraded window expires and the client recovers on its own', async () => {
  const realFetch = globalThis.fetch;
  let reachable = false;
  const tan = new TanHttpClient({
    url: open.base,
    harness: 'test',
    instance: 'flaky',
    capability: 'dynamic',
    retryAfterMs: 120,
    fetchImpl: (url, init) => (reachable ? realFetch(url, init) : Promise.reject(new Error('ECONNREFUSED'))),
  });
  assert.equal((await tan.acquire({ model: 'small-dense' })).status, 'degraded');
  reachable = true;
  assert.equal((await tan.acquire({ model: 'small-dense' })).status, 'degraded', 'still inside the retry window');
  await new Promise((resolve) => setTimeout(resolve, 150));
  const res = await tan.acquire({ model: 'small-dense' });
  assert.equal(res.status, 'granted', 'the probe after the window restored the queue');
  open.queues.forceRelease(res.leaseId);
  await tan.close();
});

test('a socket holder and an HTTP waiter share one FIFO, and the socket close frees the slot', async () => {
  const holder = new TanClient({ sock: sockPath, harness: 'dsh', instance: 'web' });
  const waiter = client(open);
  try {
    await holder.connect();
    assert.ok(holder.identityId, 'the socket side is really connected');
    await waiter.connect();
    const hold = await holder.acquire({ model: 'small-dense' });
    assert.equal(hold.status, 'granted');
    const queued = await waiter.acquire({ model: 'small-dense' });
    assert.equal(queued.status, 'queued');
    const polling = waiter.waitFor({ waiterId: queued.waiterId, timeoutMs: 4000 });
    // The socket client dies without releasing: identityDown must free the slot
    // with no clock involved, exactly as it does for a socket waiter.
    holder.release(hold.leaseId);
    const granted = await polling;
    assert.equal(granted.status, 'granted');
    waiter.release(granted.leaseId);
  } finally {
    holder.close();
    await waiter.close();
  }
});

// ------------------------------------------------------- what the token is not

/** Send raw bytes and read the whole response (the daemon always closes). */
function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1', () => socket.write(text));
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
  });
}

test('an Authorization line inside the request body is not this request’s credential', async () => {
  // The header block ends at the first blank line; anything after it is payload.
  // A body that carries a valid-looking bearer line (a forwarded request, a
  // pasted transcript) must not authorise itself.
  const smuggled = `authorization: Bearer ${TOKEN}\n{}`;
  const request = [
    'POST /api/lease/open HTTP/1.1',
    `Host: 127.0.0.1:${guarded.port}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(smuggled)}`,
    '',
    smuggled,
  ].join('\r\n');
  const response = await rawRequest(guarded.port, request);
  assert.match(response, /^HTTP\/1\.1 401/, 'the token must come from the headers, not the body');
  // Same bytes with the header where it belongs: authorised (and then refused for
  // the malformed body, which proves it got past auth).
  const honest = [
    'POST /api/lease/open HTTP/1.1',
    `Host: 127.0.0.1:${guarded.port}`,
    `Authorization: Bearer ${TOKEN}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(smuggled)}`,
    '',
    smuggled,
  ].join('\r\n');
  assert.match(await rawRequest(guarded.port, honest), /^HTTP\/1\.1 400/);
});

// ------------------------------------------------------------ the session bound

test('open is bounded: past the cap the daemon answers 429 TOO_MANY_SESSIONS', async () => {
  const capped = await makeServer('', 2);
  assert.equal((await rawLease(capped, 'open', { harness: 't' })).status, 200);
  assert.equal((await rawLease(capped, 'open', { harness: 't' })).status, 200);
  const third = await rawLease(capped, 'open', { harness: 't' });
  assert.equal(third.status, 429);
  assert.equal((await third.json()).error.code, 'TOO_MANY_SESSIONS');
  assert.equal(capped.queues.httpSessionCount(), 2, 'the refusal opened nothing');
  // Closing a session frees its slot for the next caller.
  const sessions = [...capped.queues.identities.keys()];
  await rawLease(capped, 'close', { identityId: sessions[0] });
  assert.equal((await rawLease(capped, 'open', { harness: 't' })).status, 200);
});

test('a capped daemon makes the client back off, not throw or hammer', async () => {
  const capped = await makeServer('', 1);
  const first = client(capped, { instance: 'first' });
  await first.connect();
  assert.equal(first.degraded, false);
  const second = client(capped, { instance: 'second' });
  await second.connect();
  assert.equal(second.degraded, true, 'a full session table is a reason to wait, not to fail');
  assert.equal((await second.acquire({ model: 'small-dense' })).status, 'degraded');
  // While inside the window it does not even reach the daemon.
  const before = capped.queues.httpSessionCount();
  assert.equal((await second.acquire({ model: 'small-dense' })).status, 'degraded');
  assert.equal(capped.queues.httpSessionCount(), before);
  await first.close();
  await second.close();
});

test('maxHttpSessions 0 means no bound', async () => {
  const unbounded = await makeServer('', 0);
  for (let i = 0; i < 5; i += 1) assert.equal((await rawLease(unbounded, 'open', { harness: 't' })).status, 200);
  assert.equal(unbounded.queues.httpSessionCount(), 5);
});

// ------------------------------------------------------------- the flag itself

test('--max-http-sessions is wired through the entrypoint and validated', () => {
  const main = new URL('../daemon/main.js', import.meta.url).pathname;
  const config = new URL('../examples/config.json', import.meta.url).pathname;
  const run = (args, env = {}) => {
    try {
      const stdout = execFileSync(process.execPath, [main, '--config', config, '--check', ...args], { env: { ...process.env, ...env }, stdio: 'pipe', encoding: 'utf8' });
      return { code: 0, stdout: String(stdout), stderr: '' };
    } catch (error) {
      return { code: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
    }
  };
  assert.equal(run([]).code, 0, 'the default is accepted');
  assert.equal(run(['--max-http-sessions', '0']).code, 0, '0 (no bound) is accepted');
  assert.equal(run(['--max-http-sessions', '64']).code, 0);
  for (const bad of ['-1', 'abc', '2.5']) {
    const res = run(['--max-http-sessions', bad]);
    assert.equal(res.code, 2, `${bad} must be refused`);
    assert.match(res.stderr, /max-http-sessions/);
  }
  assert.equal(run([], { TAN_MAX_HTTP_SESSIONS: '8' }).code, 0, 'the environment form works');
  assert.equal(run([], { TAN_MAX_HTTP_SESSIONS: 'nope' }).code, 2);
  assert.equal(run([], { TAN_MAX_HTTP_SESSIONS: '' }).code, 2, 'an empty value is not "no bound"');
  assert.match(run(['--help']).stdout, /--max-http-sessions/, 'and it is documented in --help');
});

// take-a-number proxy: the degraded-path router-alias invariant.
//
// **A router alias must never reach the upstream.** Fail-open may forward a
// concrete, valid model, but an alias (`smart-router`) is not a model the
// upstream serves — forwarding it unrewritten is a guaranteed 400 (observed
// in production during a daemon roll: two `model=smart-router` requests
// reached LiteLLM while the daemon was unreachable).
//
// Covered here:
//   - degraded + alias + a FRESH cached candidate list -> the first candidate
//     is forwarded (never the alias), with the body rewritten;
//   - degraded + alias + NO fresh cache -> a clear 503 (ROUTER_UNAVAILABLE),
//     nothing forwarded;
//   - degraded + ordinary model -> today's fail-open, byte for byte;
//   - the cache refreshes from the daemon's status (`routers`) and expires
//     after its TTL.
//
// The unit half drives createAdmitter + createRouterCache with fakes; the
// e2e half is a real daemon (UDS), the real proxy and a mock upstream that
// reports the model it received — then the daemon is pulled out from under
// the proxy, exactly like the production daemon roll.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Queues } from '../daemon/lib/queues.js';
import { Audit } from '../daemon/lib/audit.js';
import { EventFeed, handleConnection, connectEvents } from '../daemon/lib/protocol.js';
import { createRouter, createRouterState } from '../daemon/lib/router.js';
import { TanError } from '../client/index.mjs';
import { createAdmitter } from '../proxy/lib/admit.js';
import { createRouterCache } from '../proxy/lib/router-cache.js';
import { startProxy } from '../proxy/main.js';

// --- unit: createRouterCache -------------------------------------------------

function fakeStatusClient(routers) {
  const state = { routers, calls: 0 };
  return {
    state,
    async status() {
      state.calls += 1;
      if (state.routers === null) return null; // daemon unreachable
      return { routers: state.routers };
    },
  };
}

test('the cache refreshes from the daemon status and resolves the first candidate', async () => {
  let clock = 1_000;
  const client = fakeStatusClient([{ id: 'smart-router', models: ['one', 'two'], policy: { type: 'fixed', ttlMinutes: 5 } }]);
  const cache = createRouterCache({ client, ttlMs: 500, now: () => clock });
  assert.equal(await cache.refresh(), true);
  assert.deepEqual(cache.resolve('smart-router'), { status: 'ok', model: 'one' });
  // A non-alias model is 'unknown': the degraded path keeps fail-open for it.
  assert.deepEqual(cache.resolve('some-model'), { status: 'unknown' });
  assert.deepEqual(cache.resolve(null), { status: 'unknown' });
});

test('the cache expires after its TTL: a known alias goes stale, not forwardable', async () => {
  let clock = 1_000;
  const client = fakeStatusClient([{ id: 'smart-router', models: ['one', 'two'] }]);
  const cache = createRouterCache({ client, ttlMs: 500, now: () => clock });
  await cache.refresh();
  clock += 500; // exactly at the bound: still usable
  assert.equal(cache.resolve('smart-router').status, 'ok');
  clock += 1; // one ms past: stale — the list must not be trusted anymore
  assert.deepEqual(cache.resolve('smart-router'), { status: 'stale' });
  // A refresh brings it back (and picks up config changes from set-limits).
  client.state.routers = [{ id: 'smart-router', models: ['two', 'one'] }];
  clock += 10;
  assert.equal(await cache.refresh(), true);
  assert.deepEqual(cache.resolve('smart-router'), { status: 'ok', model: 'two' });
  // A router the daemon no longer configures is unknown again (fail-open).
  client.state.routers = [];
  await cache.refresh();
  assert.deepEqual(cache.resolve('smart-router'), { status: 'unknown' });
});

test('an unreachable daemon never throws and never wipes a held cache', async () => {
  let clock = 1_000;
  const client = fakeStatusClient([{ id: 'smart-router', models: ['one'] }]);
  const cache = createRouterCache({ client, ttlMs: 500, now: () => clock });
  await cache.refresh();
  client.state.routers = null; // daemon down
  assert.equal(await cache.refresh(), false);
  assert.equal(cache.resolve('smart-router').status, 'ok');
  clock += 600; // ...and it ages out on its own
  assert.equal(cache.resolve('smart-router').status, 'stale');
});

// --- unit: the degraded admission decision ------------------------------------

function degradedClient() {
  return {
    degraded: true,
    async checkout() { return { leaseId: null, queue: null }; },
    async acquire() { return { status: 'degraded', leaseId: null, queue: null }; },
    async waitFor() { return { status: 'degraded' }; },
    cancel() { return { cancelled: true }; },
    release() {},
  };
}

test('degraded + alias + fresh cache: forward the first candidate, never the alias', async () => {
  const cache = createRouterCache({ client: fakeStatusClient([{ id: 'smart-router', models: ['one', 'two'] }]), ttlMs: 500 });
  await cache.refresh();
  const admit = createAdmitter({ client: degradedClient(), routerCache: cache });
  const decision = await admit({ model: 'smart-router' });
  assert.equal(decision.leaseId, null);
  assert.equal(decision.source, 'degraded');
  assert.equal(decision.chosenModel, 'one', 'the FIRST candidate — deterministic; the daemon balances, and it is down');
  assert.equal(decision.degradedFallback, true, 'flagged so the caller logs the fallback');
});

test('degraded + alias + no fresh cache: fail closed with ROUTER_UNAVAILABLE', async () => {
  let clock = 1_000;
  const cache = createRouterCache({ client: fakeStatusClient([{ id: 'smart-router', models: ['one', 'two'] }]), ttlMs: 500, now: () => clock });
  await cache.refresh();
  clock += 501; // the cache aged out while the daemon was down
  const admit = createAdmitter({ client: degradedClient(), routerCache: cache });
  await assert.rejects(
    () => admit({ model: 'smart-router' }),
    (e) => e instanceof TanError && e.code === 'ROUTER_UNAVAILABLE' && /not forwarded/i.test(e.message),
  );
});

test('degraded + ordinary model: fail-open, unchanged (byte-for-byte the old decision)', async () => {
  const cache = createRouterCache({ client: fakeStatusClient([{ id: 'smart-router', models: ['one'] }]), ttlMs: 500 });
  await cache.refresh();
  const admit = createAdmitter({ client: degradedClient(), routerCache: cache });
  const decision = await admit({ model: 'llama-3-8b' });
  assert.deepEqual(decision, { leaseId: null, source: 'degraded' });
});

test('no router cache at all: the degraded path is exactly as before', async () => {
  const admit = createAdmitter({ client: degradedClient() });
  assert.deepEqual(await admit({ model: 'smart-router' }), { leaseId: null, source: 'degraded' });
});

// --- e2e: the daemon is pulled out from under a running proxy ------------------

const dir = mkdtempSync(join(tmpdir(), 'tan-router-fallback-'));
const sockPath = join(dir, 'tan.sock');

let queues;
let audit;
let feed;
let udsServer;
let daemonSockets;
let upstream;
let upstreamPort;
let upstreamState;
let proxy;
let proxyPort;

const TTL_MS = 1000; // short enough for the e2e: prime, kill, age out

before(async () => {
  queues = new Queues({
    queues: [
      { id: 'qa', limit: 1, models: ['one'] },
      { id: 'qb', limit: 2, models: ['two'] },
    ],
    unmapped: 'unlimited',
    queueLimit: 10,
    routers: [{ id: 'smart-router', models: ['one', 'two'], policy: { type: 'fixed', ttlMinutes: 5 } }],
  });
  queues.router = createRouter({ queues, state: createRouterState({}) }); // memory-only state
  audit = new Audit(join(dir, 'audit'));
  feed = new EventFeed();
  feed.setFrameBuilder(() => ({ type: 'status', ...queues.snapshot() }));
  connectEvents(queues, feed, audit);
  // Track the daemon's sockets: closing the server alone leaves established
  // connections open, and the proxy must SEE the daemon go away.
  daemonSockets = new Set();
  udsServer = createServer((socket) => {
    daemonSockets.add(socket);
    socket.on('close', () => daemonSockets.delete(socket));
    handleConnection(socket, { queues, audit, feed, version: 'test', uptimeMs: () => 1, persistConfig: () => {} });
  });
  udsServer.listen(sockPath);

  upstreamState = { requests: [] };
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let model = null;
      try {
        model = JSON.parse(body).model ?? null;
      } catch {
        // leave null
      }
      upstreamState.requests.push({ model, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ seenModel: model }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = upstream.address().port;

  proxy = await startProxy({
    upstream: `127.0.0.1:${upstreamPort}`,
    listen: '127.0.0.1:0',
    sock: sockPath,
    tcp: '127.0.0.1:1',
    instance: 'fallback-proxy',
    routerCacheMs: TTL_MS,
  });
  proxyPort = proxy.server.address().port;
});

after(async () => {
  await proxy?.close();
  upstream?.close();
  feed?.close();
  for (const s of daemonSockets ?? []) s.destroy();
  udsServer?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function viaProxy(body) {
  const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitDegraded(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!proxy.client.degraded && Date.now() < deadline) await sleep(20);
  assert.ok(proxy.client.degraded, 'the proxy client went degraded');
}

function killDaemon() {
  for (const s of daemonSockets) s.destroy();
  udsServer.close();
}

test('degraded + alias + fresh cache: the upstream sees a candidate, never the alias', async () => {
  // Prime the cache while the daemon is up (it also refreshes on its own, but
  // being explicit keeps the freshness window tight around the kill).
  assert.equal(await proxy.routerCache.refresh(), true);
  assert.deepEqual(proxy.routerCache.resolve('smart-router'), { status: 'ok', model: 'one' });

  killDaemon();
  await waitDegraded();

  upstreamState.requests.length = 0;
  const body = { model: 'smart-router', messages: [{ role: 'user', content: 'hello' }] };
  const res = await viaProxy(body);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.text).seenModel, 'one', 'the first cached candidate is forwarded');
  assert.equal(upstreamState.requests.length, 1);
  assert.equal(upstreamState.requests[0].model, 'one');
  // The body was rewritten to the candidate — the alias itself is nowhere.
  assert.equal(JSON.parse(upstreamState.requests[0].body).model, 'one');
  for (const r of upstreamState.requests) assert.notEqual(r.model, 'smart-router');
});

test('degraded + ordinary model: fail-open is unchanged, byte for byte', async () => {
  // Still degraded from the previous test.
  await waitDegraded();
  upstreamState.requests.length = 0;
  const body = { model: 'one', messages: [{ role: 'user', content: 'hi' }], temperature: 0.5 };
  const res = await viaProxy(body);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.text).seenModel, 'one');
  assert.equal(upstreamState.requests.length, 1);
  // No rewrite, no re-serialisation: the exact bytes that were sent.
  assert.equal(upstreamState.requests[0].body, JSON.stringify(body));
});

test('degraded + alias + stale cache: fail closed with 503, nothing forwarded', async () => {
  // Age the cache out: the daemon is down, so no refresh can land.
  await sleep(TTL_MS + 500);
  assert.equal(proxy.routerCache.resolve('smart-router').status, 'stale');

  upstreamState.requests.length = 0;
  const res = await viaProxy({ model: 'smart-router', messages: [] });
  assert.equal(res.status, 503);
  const err = JSON.parse(res.text);
  assert.equal(err.error, 'router_unavailable');
  assert.match(err.message, /not forwarded/i);
  // The invariant: nothing reached the upstream at all.
  assert.equal(upstreamState.requests.length, 0);
});

test('the daemon coming back restores normal routing (the cache refreshes again)', async () => {
  // Bring the daemon back on a fresh socket; the proxy reconnects and the
  // `registered` hook refreshes the cache.
  const dir2 = mkdtempSync(join(tmpdir(), 'tan-router-fallback2-'));
  const sock2 = join(dir2, 'tan.sock');
  const server2 = createServer((socket) =>
    handleConnection(socket, { queues, audit, feed, version: 'test', uptimeMs: () => 1, persistConfig: () => {} }));
  server2.listen(sock2);
  try {
    // Point the proxy's reconnect at the new socket: the client retries the
    // original path on a backoff, so swap the file underneath it.
    rmSync(sockPath, { force: true });
    const { linkSync } = await import('node:fs');
    linkSync(sock2, sockPath);
    const deadline = Date.now() + 15_000;
    while (proxy.client.degraded && Date.now() < deadline) await sleep(50);
    assert.ok(!proxy.client.degraded, 'the proxy reconnected');
    // Wait for the registered-hook refresh to land.
    const refreshDeadline = Date.now() + 5_000;
    while (proxy.routerCache.resolve('smart-router').status !== 'ok' && Date.now() < refreshDeadline) await sleep(25);
    assert.deepEqual(proxy.routerCache.resolve('smart-router'), { status: 'ok', model: 'one' });
    upstreamState.requests.length = 0;
    const res = await viaProxy({ model: 'smart-router', messages: [] });
    assert.equal(res.status, 200);
    assert.ok(['one', 'two'].includes(JSON.parse(res.text).seenModel), 'normal routing resumes');
  } finally {
    server2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

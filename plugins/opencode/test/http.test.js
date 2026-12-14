// The opencode plugin reaching the daemon over the network (docs/network.md):
// a real daemon with both transports mounted — the lease API on HTTP for the
// plugin, the Unix socket for the admission proxy — driving the actual
// `chat.headers` hook. This is the path that names cards when opencode runs
// somewhere the socket cannot reach (a container, another machine).
//
// The gate's own logic is transport-agnostic and covered by gate.test.js; what is
// pinned here is that the HTTP client answers in the shape the gate expects, that
// a lease acquired over HTTP is claimable by the proxy over the socket, and that a
// daemon the plugin cannot reach never costs a model call.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Queues } from '../../../daemon/lib/queues.js';
import { Audit } from '../../../daemon/lib/audit.js';
import { EventFeed, handleConnection } from '../../../daemon/lib/protocol.js';
import { httpHandler } from '../../../daemon/lib/http.js';
import { TanClient } from '../../../client/index.mjs';
import { server } from '../index.mjs';

const dir = mkdtempSync(join(tmpdir(), 'tan-oc-http-'));
const sockPath = join(dir, 'tan.sock');
const TOKEN = 'plugin-test-token';

const queues = new Queues({
  queues: [{ id: 'apu', limit: 1, models: ['big-moe'] }],
  unmapped: 'unlimited',
  queueLimit: 10,
});

let httpServer;
let udsServer;
let base;

before(async () => {
  const audit = new Audit(join(dir, 'audit'));
  const feed = new EventFeed();
  feed.setFrameBuilder(() => ({ type: 'status', ...queues.snapshot() }));
  const handle = httpHandler({
    queues,
    audit,
    feed,
    version: 'test',
    uptimeMs: () => 1,
    persistConfig: () => {},
    dashboard: join(import.meta.dirname, '..', '..', '..', 'dashboard'),
    authToken: TOKEN,
  });
  httpServer = createServer((socket) => {
    socket.once('data', (chunk) => handle(socket, chunk.toString('utf8').split('\r\n')[0], chunk));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve(base = `http://127.0.0.1:${httpServer.address().port}`)));
  udsServer = createServer((socket) => handleConnection(socket, { queues, audit, feed, version: 'test', uptimeMs: () => 1, persistConfig: () => {} }));
  await new Promise((resolve) => udsServer.listen(sockPath, resolve));
});

after(() => {
  httpServer.close();
  udsServer.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The slice of the opencode SDK client the plugin reads (duck-typed). */
function fakeSdk({ session, messages }) {
  return {
    session: {
      get: async () => ({ data: session }),
      messages: async () => ({ data: messages }),
    },
  };
}

const MESSAGES = [
  { info: { role: 'user', id: 'msg_1' } },
  { info: { role: 'assistant', id: 'msg_a' } },
  { info: { role: 'user', id: 'msg_2' } },
];

function leaseOf(session) {
  for (const queue of queues.snapshot().queues) {
    const found = queue.active.find((entry) => entry.session === session);
    if (found !== undefined) return found;
  }
  return null;
}

/** The proxy side: what proxy/lib/admit.js does with the two headers. */
async function proxyClaims(token, instance = 'oc-http') {
  const proxy = new TanClient({ sock: sockPath, harness: 'tan-proxy', instance: 'tan-proxy' });
  try {
    await proxy.connect();
    return await proxy.checkout({ model: 'big-moe', instance, token });
  } finally {
    proxy.close();
  }
}

test('a plugin with no route to the socket still names its card, over HTTP', { timeout: 15_000 }, async () => {
  const hooks = await server(
    { client: fakeSdk({ session: { id: 'ses_http', title: 'Fix the deploy script' }, messages: MESSAGES }) },
    { http: base, token: TOKEN, instance: 'oc-http', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const output = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_http', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_2' } },
      output,
    );
    assert.equal(output.headers['x-tan-client'], 'oc-http');
    assert.ok(output.headers['x-tan-claim'], 'the grant came back with a claim token');

    const lease = leaseOf('ses_http');
    assert.ok(lease, 'the daemon recorded the call');
    assert.equal(lease.kind, 'interactive-chat');
    assert.equal(lease.sessionTitle, 'Fix the deploy script');
    assert.equal(lease.turn, 2);
    assert.equal(lease.description, 'interactive-chat · turn 2 · “Fix the deploy script”');
    assert.deepEqual(lease.meta, { agent: 'build' });

    // The proxy claims it over the socket, on the other side of the daemon.
    const claim = await proxyClaims(output.headers['x-tan-claim']);
    assert.equal(claim.leaseId, lease.leaseId, 'one lease, both transports');
    queues.release(claim.leaseId);
    assert.equal(queues.used('apu'), 0, 'the proxy-side release frees the slot');
  } finally {
    hooks.dispose();
  }
});

test('the plugin queues behind a held slot over HTTP and is granted on release', { timeout: 15_000 }, async () => {
  const holder = new TanClient({ sock: sockPath, harness: 'dsh', instance: 'web' });
  await holder.connect();
  const hold = await holder.acquire({ model: 'big-moe' });
  assert.equal(hold.status, 'granted');
  const hooks = await server(
    { client: fakeSdk({ session: { id: 'ses_queued', title: 'Wait for the GPU' }, messages: [{ info: { role: 'user', id: 'msg_1' } }] }) },
    { http: base, token: TOKEN, instance: 'oc-http', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const output = { headers: {} };
    const gating = hooks['chat.headers'](
      { sessionID: 'ses_queued', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } },
      output,
    );
    for (let i = 0; i < 100 && queues.snapshot().queues.find((q) => q.id === 'apu').waiters.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(queues.snapshot().queues.find((q) => q.id === 'apu').waiters.length, 1, 'the plugin is in line over HTTP');
    holder.release(hold.leaseId);
    await gating;
    assert.ok(output.headers['x-tan-claim'], 'promoted with a token');
    assert.equal(leaseOf('ses_queued').description, 'interactive-chat · turn 1 · “Wait for the GPU”');
    queues.snapshot().queues.forEach((q) => q.active.forEach((a) => queues.forceRelease(a.leaseId)));
  } finally {
    holder.close();
    hooks.dispose();
  }
});

test('an unreachable daemon costs the call nothing: no headers, no throw', { timeout: 15_000 }, async () => {
  const hooks = await server(
    { client: fakeSdk({ session: { id: 'ses_dead', title: 'No daemon' }, messages: MESSAGES }) },
    { http: 'http://127.0.0.1:1', token: TOKEN, instance: 'oc-dead', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const started = Date.now();
    const output = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_dead', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_2' } },
      output,
    );
    assert.deepEqual(output.headers, {}, 'fail open: the call goes out unattributed');
    assert.ok(Date.now() - started < 5000, 'and it went out promptly');
    assert.equal(leaseOf('ses_dead'), null);
  } finally {
    hooks.dispose();
  }
});

test('a rejected token costs the call nothing too', { timeout: 15_000 }, async () => {
  const hooks = await server(
    { client: fakeSdk({ session: { id: 'ses_badtoken', title: 'Wrong secret' }, messages: MESSAGES }) },
    { http: base, token: 'not-the-token', instance: 'oc-bad', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const output = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_badtoken', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_2' } },
      output,
    );
    assert.deepEqual(output.headers, {});
    assert.equal(leaseOf('ses_badtoken'), null);
  } finally {
    hooks.dispose();
  }
});

test('the plugin still prefers the socket when no HTTP URL is configured', { timeout: 15_000 }, async () => {
  const hooks = await server(
    { client: fakeSdk({ session: { id: 'ses_sock', title: 'Local as always' }, messages: [{ info: { role: 'user', id: 'msg_1' } }] }) },
    { sock: sockPath, instance: 'oc-sock', queues: [{ queue: 'apu', models: ['big-moe'] }] },
  );
  try {
    const output = { headers: {} };
    await hooks['chat.headers'](
      { sessionID: 'ses_sock', agent: 'build', model: { id: 'big-moe', providerID: 'apu' }, message: { id: 'msg_1' } },
      output,
    );
    assert.ok(output.headers['x-tan-claim']);
    assert.equal(leaseOf('ses_sock').sessionTitle, 'Local as always');
    queues.snapshot().queues.forEach((q) => q.active.forEach((a) => queues.forceRelease(a.leaseId)));
  } finally {
    hooks.dispose();
  }
});

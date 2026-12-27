import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Queues } from '../daemon/lib/queues.js';
import { Audit } from '../daemon/lib/audit.js';
import { EventFeed, handleConnection, connectEvents } from '../daemon/lib/protocol.js';
import { TanClient } from '../client/index.mjs';
import { startProxy } from '../proxy/main.js';

// Full-stack e2e: a real in-process daemon (UDS), a mock litellm upstream
// (HTTP), and the real proxy wiring the two. Proves the compliant checkout
// path, the hard queue, abort-while-queued, unmapped passthrough, SSE piping,
// upstream errors, and fail-open.

const dir = mkdtempSync(join(tmpdir(), 'tan-proxy-e2e-'));
const sockPath = join(dir, 'tan.sock');

let queues;
let audit;
let feed;
let udsServer;
let upstream;
let upstreamPort;
let upstreamState;
let proxy;
let proxyPort;
let holder; // a "dsh" stand-in: reserves leases, holds slots (static)
let dynHolder; // a dynamic-client stand-in: reserves leases, presents claim tokens

function startDaemon() {
  const server = createServer((socket) =>
    handleConnection(socket, { queues, audit, feed, version: 'test', uptimeMs: () => 1, persistConfig: () => {} }));
  server.listen(sockPath);
  return server;
}

before(async () => {
  queues = new Queues({
    queues: [{ id: 'gpu-a', limit: 1, models: ['small-dense'] }],
    unmapped: 'unlimited',
    queueLimit: 10,
  });
  audit = new Audit(join(dir, 'audit'));
  feed = new EventFeed();
  feed.setFrameBuilder(() => ({ type: 'status', ...queues.snapshot() }));
  connectEvents(queues, feed, audit);
  udsServer = startDaemon();

  upstreamState = { requests: [], mode: 'echo' };
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      upstreamState.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (upstreamState.mode === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => {
          res.write('data: two\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 20);
      } else if (upstreamState.mode === 'sse-tokens') {
        // an OpenAI-style stream: role preamble, a prefill-sized pause, then
        // one content chunk per token, a usage trailer and [DONE]
        const frame = (delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream', ...(upstreamState.encoding ? { 'content-encoding': upstreamState.encoding } : {}) });
        res.write(frame({ role: 'assistant', content: '' }));
        setTimeout(() => {
          let n = 0;
          const timer = setInterval(() => {
            n += 1;
            res.write(frame({ content: `t${n}` }));
            if (n === 4) {
              clearInterval(timer);
              res.write(`data: ${JSON.stringify({ choices: [], usage: { completion_tokens: 4 } })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
            }
          }, 15);
        }, upstreamState.prefillMs ?? 300);
      } else if (upstreamState.mode === 'json-usage') {
        // a non-streaming completion carrying the outcome the proxy reports
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 9, completion_tokens: 123, total_tokens: 132 },
        }));
      } else if (upstreamState.mode === 'sse-usage') {
        // a stream whose usage trailer DISAGREES with the chunk count: the exact
        // count must win, and the finish chunk's reason must be read
        const frame = (delta, extra) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(frame({ role: 'assistant', content: '' }));
        setTimeout(() => {
          let n = 0;
          const timer = setInterval(() => {
            n += 1;
            res.write(frame({ content: `t${n}` }));
            if (n === 4) {
              clearInterval(timer);
              res.write(frame({}, { finish_reason: 'stop' }));
              res.write(`data: ${JSON.stringify({ choices: [], usage: { completion_tokens: 42 } })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
            }
          }, 5);
        }, 10);
      } else if (upstreamState.mode === 'sse-plain') {
        // a stream with NO usage trailer and no finish reason: the counted
        // chunks stand in for the token count
        const frame = (delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        setTimeout(() => {
          let n = 0;
          const timer = setInterval(() => {
            n += 1;
            res.write(frame({ content: `t${n}` }));
            if (n === 3) {
              clearInterval(timer);
              res.write('data: [DONE]\n\n');
              res.end();
            }
          }, 5);
        }, 10);
      } else if (upstreamState.mode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ echo: body, 'x-tan-client': req.headers['x-tan-client'] ?? null }));
      }
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = upstream.address().port;

  proxy = await startProxy({
    upstream: `127.0.0.1:${upstreamPort}`,
    listen: '127.0.0.1:0',
    sock: sockPath,
    tcp: '127.0.0.1:1',
    instance: 'test-proxy',
  });
  proxyPort = proxy.server.address().port;

  holder = new TanClient({ sock: sockPath, tcp: '127.0.0.1:1', harness: 'dsh', instance: 'test', degradedAfterMs: 200 });
  await holder.connect();
  dynHolder = new TanClient({ sock: sockPath, tcp: '127.0.0.1:1', harness: 'opencode', instance: 'dyn', capability: 'dynamic', degradedAfterMs: 200 });
  await dynHolder.connect();
});

after(async () => {
  dynHolder?.close();
  holder?.close();
  await proxy?.close();
  upstream?.close();
  feed?.close();
  udsServer?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function viaProxy({ body, headers = {}, method = 'POST', path = '/v1/chat/completions', signal } = {}) {
  const res = await fetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
    signal,
  });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}

const gpuA = (snap) => snap.queues.find((q) => q.id === 'gpu-a');

// Wait until the daemon has processed the proxy's release (fire-and-forget on
// the client side), so the `released` audit line is readable.
async function waitForSlotFree() {
  for (let i = 0; i < 60; i += 1) {
    if (gpuA(queues.snapshot()).active.length === 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

const lastReleased = () => readAuditLines().filter((l) => l.event === 'released').at(-1);

// Read every audit event the in-process daemon has recorded (JSONL, per day).
function readAuditLines() {
  const lines = [];
  for (const name of readdirSync(audit.dir)) {
    if (!name.endsWith('.jsonl')) continue;
    for (const raw of readFileSync(join(audit.dir, name), 'utf8').split('\n')) {
      if (raw.trim() === '') continue;
      try {
        lines.push(JSON.parse(raw));
      } catch {
        // never a partial line in this test
      }
    }
  }
  return lines;
}

test('healthz is 200 and never queued', async () => {
  const res = await fetch(`http://127.0.0.1:${proxyPort}/healthz`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});

test('non-compliant request is hard-queued behind a hold, then forwarded on release', async () => {
  upstreamState.requests.length = 0;
  const hold = await holder.acquire({ model: 'small-dense', kind: 'hold', description: 'test hold' });
  assert.equal(hold.status, 'granted');

  const p = viaProxy({ body: { model: 'small-dense', messages: [] } });
  await new Promise((r) => setTimeout(r, 150)); // proxy must be holding it, not forwarding
  assert.equal(upstreamState.requests.length, 0);
  assert.equal(gpuA(await holder.status()).waiters.length, 1);

  holder.release(hold.leaseId);
  const res = await p;
  assert.equal(res.status, 200);
  assert.equal(upstreamState.requests.length, 1);
  assert.equal(JSON.parse(res.text).echo, JSON.stringify({ model: 'small-dense', messages: [] }));
  // The proxy's lease is released once the response settles.
  assert.equal(gpuA(await holder.status()).used, 0);
});

test('compliant request checks out its held lease (no double-acquire) and releases on settle', async () => {
  upstreamState.requests.length = 0;
  // The holder registered as instance 'test'; it self-identifies with that name.
  const lease = await holder.acquire({ model: 'small-dense', kind: 'interactive-chat' });
  assert.equal(lease.status, 'granted');
  // Slot is now 1/1. If the proxy double-acquired, this request would queue and
  // hang; it must check the lease out and forward immediately.
  const res = await viaProxy({ body: { model: 'small-dense', messages: [] }, headers: { 'x-tan-client': 'test' } });
  assert.equal(res.status, 200);
  assert.equal(upstreamState.requests.length, 1);
  // x-tan-client is proxy-internal: stripped before forwarding to the upstream.
  assert.equal(JSON.parse(res.text)['x-tan-client'], null);
  assert.equal(gpuA(await holder.status()).used, 0); // proxy released on settle
});

test('dynamic client presents its claim token and is forwarded (no double-acquire)', async () => {
  upstreamState.requests.length = 0;
  const grant = await dynHolder.acquire({ model: 'small-dense', kind: 'interactive-chat' });
  assert.equal(grant.status, 'granted');
  assert.ok(typeof grant.claimToken === 'string');
  // Slot is 1/1. A valid token must check the lease out and forward immediately.
  const res = await viaProxy({
    body: { model: 'small-dense', messages: [] },
    headers: { 'x-tan-client': 'dyn', 'x-tan-claim': grant.claimToken },
  });
  assert.equal(res.status, 200);
  assert.equal(upstreamState.requests.length, 1);
  // x-tan-claim is proxy-internal: stripped before forwarding.
  assert.equal(JSON.parse(res.text)['x-tan-client'], null);
  assert.equal(gpuA(await dynHolder.status()).used, 0); // proxy released on settle
});

test('dynamic client without a token falls back to hard queueing', async () => {
  upstreamState.requests.length = 0;
  const grant = await dynHolder.acquire({ model: 'small-dense' });
  assert.equal(grant.status, 'granted');
  // No x-tan-claim: a dynamic identity cannot be admitted by identity alone, so
  // the proxy hard-queues the request behind the held slot.
  const p = viaProxy({ body: { model: 'small-dense', messages: [] }, headers: { 'x-tan-client': 'dyn' } });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(upstreamState.requests.length, 0); // queued, not forwarded
  assert.equal(gpuA(await dynHolder.status()).waiters.length, 1);
  dynHolder.release(grant.leaseId);
  const res = await p;
  assert.equal(res.status, 200);
  assert.equal(upstreamState.requests.length, 1);
});

test('a self-identity with no matching held lease falls back to hard queueing', async () => {
  upstreamState.requests.length = 0;
  const hold = await holder.acquire({ model: 'small-dense' });
  assert.equal(hold.status, 'granted');
  // 'stray' is an instance name that holds no lease → no checkout → hard queue.
  const p = viaProxy({ body: { model: 'small-dense', messages: [] }, headers: { 'x-tan-client': 'stray' } });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(upstreamState.requests.length, 0); // queued, not forwarded
  holder.release(hold.leaseId);
  const res = await p;
  assert.equal(res.status, 200);
  assert.equal(upstreamState.requests.length, 1);
});

test('unmapped model forwards immediately under an unlimited lease', async () => {
  upstreamState.requests.length = 0;
  const res = await viaProxy({ body: { model: 'deepseek-flash', messages: [] } });
  assert.equal(res.status, 200);
  assert.equal(upstreamState.requests.length, 1);
});

test('SSE response is piped through unmodified, in order', async () => {
  upstreamState.mode = 'sse';
  upstreamState.requests.length = 0;
  const res = await viaProxy({ body: { model: 'deepseek-flash', messages: [] } });
  assert.equal(res.status, 200);
  assert.ok(res.text.indexOf('data: one') !== -1);
  assert.ok(res.text.indexOf('data: two') > res.text.indexOf('data: one'));
  assert.ok(res.text.includes('data: [DONE]'));
  upstreamState.mode = 'echo';
});

test('a streamed response reports prefill, then tokens, and the lease records its token count', async () => {
  upstreamState.mode = 'sse-tokens';
  upstreamState.prefillMs = 300;
  const before = gpuA(queues.snapshot()).throughput.total;
  const pending = viaProxy({ body: { model: 'small-dense', stream: true, messages: [] } });
  // while the upstream is still thinking, the lease is visibly PREFILLING
  let phase = null;
  for (let i = 0; i < 40 && phase !== 'prefill'; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
    phase = gpuA(queues.snapshot()).active[0]?.phase ?? null;
  }
  assert.equal(phase, 'prefill');
  const res = await pending;
  assert.equal(res.status, 200);
  assert.ok(res.text.includes('t4') && res.text.includes('[DONE]'), 'the stream is untouched');
  // the release (and the last token flush before it) is async on the daemon side
  let snap;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
    snap = gpuA(queues.snapshot());
    if (snap.active.length === 0) break;
  }
  assert.equal(snap.throughput.total - before, 4, 'four content chunks = four tokens; the preamble, usage and [DONE] are not');
  const released = readAuditLines().filter((l) => l.event === 'released').at(-1);
  assert.equal(released.tokens, 4);
  // The usage trailer rides the release as the exact outcome — here it agrees
  // with the counted chunks, so both say 4.
  assert.equal(released.tokensOut, 4);
  upstreamState.mode = 'echo';
});

test('a content-encoded SSE body is passed through but not counted as tokens', async () => {
  upstreamState.mode = 'sse-tokens';
  upstreamState.prefillMs = 20;
  upstreamState.encoding = 'x-unknown'; // an encoding the client leaves alone, so the proxy sees opaque bytes
  const before = gpuA(queues.snapshot()).throughput.total;
  const res = await viaProxy({ body: { model: 'small-dense', stream: true, messages: [] } });
  assert.equal(res.status, 200);
  for (let i = 0; i < 40 && gpuA(queues.snapshot()).active.length > 0; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gpuA(queues.snapshot()).throughput.total, before);
  upstreamState.encoding = undefined;
  upstreamState.mode = 'echo';
});

test('a non-streaming request reports nothing (and still works)', async () => {
  upstreamState.mode = 'echo';
  const before = gpuA(queues.snapshot()).throughput.total;
  const res = await viaProxy({ body: { model: 'small-dense', messages: [] } });
  assert.equal(res.status, 200);
  assert.equal(gpuA(queues.snapshot()).throughput.total, before);
  // Backward compat: a response that carries no outcome produces exactly the
  // release event it always did — the keys are absent, not null.
  await waitForSlotFree();
  const released = lastReleased();
  assert.equal('tokensOut' in released, false);
  assert.equal('finishReason' in released, false);
});

test('a non-streaming response with usage reports tokensOut and finishReason on the release', async () => {
  upstreamState.mode = 'json-usage';
  const res = await viaProxy({ body: { model: 'small-dense', messages: [] } });
  assert.equal(res.status, 200);
  await waitForSlotFree();
  const released = lastReleased();
  assert.equal(released.tokensOut, 123, 'the response JSON\'s usage.completion_tokens, verbatim');
  assert.equal(released.finishReason, 'stop');
  assert.ok(released.runMs >= 0, 'tokens/sec is the pair: duration and work bought');
  upstreamState.mode = 'echo';
});

test('a streamed response prefers the usage trailer over the counted chunks', async () => {
  upstreamState.mode = 'sse-usage';
  const res = await viaProxy({ body: { model: 'small-dense', stream: true, messages: [] } });
  assert.equal(res.status, 200);
  await waitForSlotFree();
  const released = lastReleased();
  assert.equal(released.tokensOut, 42, 'the exact usage count wins over the 4 counted chunks');
  assert.equal(released.tokens, 4, 'the progress count stays what the chunks said');
  assert.equal(released.finishReason, 'stop');
  upstreamState.mode = 'echo';
});

test('a streamed response without a usage trailer reports the counted chunks', async () => {
  upstreamState.mode = 'sse-plain';
  const res = await viaProxy({ body: { model: 'small-dense', stream: true, messages: [] } });
  assert.equal(res.status, 200);
  await waitForSlotFree();
  const released = lastReleased();
  assert.equal(released.tokensOut, 3, 'no usage trailer: the chunk count stands in');
  assert.equal('finishReason' in released, false, 'no finish chunk seen: nothing invented');
  upstreamState.mode = 'echo';
});

test('upstream 500 is piped to the client', async () => {
  upstreamState.mode = 'error';
  const res = await viaProxy({ body: { model: 'deepseek-flash', messages: [] } });
  assert.equal(res.status, 500);
  assert.match(res.text, /boom/);
  upstreamState.mode = 'echo';
});

test('aborting a queued non-compliant request cancels its waiter and frees the queue', async () => {
  upstreamState.requests.length = 0;
  const hold = await holder.acquire({ model: 'small-dense' });
  assert.equal(hold.status, 'granted');
  const controller = new AbortController();
  const p = viaProxy({ body: { model: 'small-dense', messages: [] }, signal: controller.signal }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(gpuA(await holder.status()).waiters.length, 1);
  controller.abort();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(gpuA(await holder.status()).waiters.length, 0);
  assert.equal(upstreamState.requests.length, 0); // never forwarded
  holder.release(hold.leaseId);
  const settled = await p;
  assert.ok(settled instanceof Error); // the aborted fetch rejected
});

test('watchdog: a response silent for stallMs is killed and the lease released as "watchdog"', async () => {
  // A dedicated upstream that writes one byte, then goes silent forever — a
  // hung generation. The main shared upstream always ends, so it can't do this.
  const stallUpstream = http.createServer((req, res) => {
    req.resume(); // drain the request body
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: start\n\n');
    // then silence — never res.end()
  });
  await new Promise((r) => stallUpstream.listen(0, '127.0.0.1', r));
  const stallPort = stallUpstream.address().port;

  // A second proxy with a short stall threshold, sharing the same daemon.
  const stallProxy = await startProxy({
    upstream: `127.0.0.1:${stallPort}`,
    listen: '127.0.0.1:0',
    sock: sockPath,
    tcp: '127.0.0.1:1',
    instance: 'stall-proxy',
    stallMs: 400,
  });
  const stallProxyPort = stallProxy.server.address().port;

  try {
    // Hard-queue a request (no x-tan-client). The proxy takes the single gpu-a
    // slot, forwards, receives the first byte, then silence.
    const p = fetch(`http://127.0.0.1:${stallProxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'small-dense', messages: [] }),
    }).then((r) => r.text()).catch(() => 'aborted');
    // Let it forward and go silent, then let the watchdog fire.
    await new Promise((r) => setTimeout(r, 1500));
    // The slot is free again: the watchdog released the hung lease.
    assert.equal(gpuA(await holder.status()).used, 0);
    const body = await p;
    // The client saw the first byte, then the connection was cut cleanly.
    assert.ok(body.includes('data: start'));
    // The audit records the release with the distinct watchdog reason.
    assert.ok(
      readAuditLines().some((l) => l.event === 'released' && l.reason === 'watchdog'),
      'audit contains a watchdog release',
    );
  } finally {
    await stallProxy.close();
    stallUpstream.close();
  }
});

test('fail-open: with the daemon down the proxy forwards without queueing', async () => {
  // Last test: take the daemon down and do not restore it.
  udsServer.close();
  udsServer = null;
  // Let the proxy's client flip to degraded.
  await new Promise((r) => setTimeout(r, 800));
  upstreamState.requests.length = 0;
  const res = await viaProxy({ body: { model: 'small-dense', messages: [] } });
  assert.equal(res.status, 200);
  assert.equal(upstreamState.requests.length, 1);
});

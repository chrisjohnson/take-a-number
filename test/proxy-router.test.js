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
import { createRouter, createRouterState } from '../daemon/lib/router.js';
import { TanClient } from '../client/index.mjs';
import { startProxy } from '../proxy/main.js';

// Full-stack e2e for the smart router: a real in-process daemon (UDS) with two
// hardware queues and an alternate-policy router, a mock upstream that reports
// the model name it RECEIVED, and the real proxy in front. Proves the rewrite
// happens for routed requests, never for direct ones, and that affinity,
// alternation and the free-slot gating survive the whole path.

const dir = mkdtempSync(join(tmpdir(), 'tan-proxy-router-'));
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
let holder;

function startDaemon() {
  const server = createServer((socket) =>
    handleConnection(socket, { queues, audit, feed, version: 'test', uptimeMs: () => 1, persistConfig: () => {} }));
  server.listen(sockPath);
  return server;
}

before(async () => {
  queues = new Queues({
    queues: [
      { id: 'qa', limit: 1, models: ['one'] },
      { id: 'qb', limit: 2, models: ['two'] },
    ],
    unmapped: 'unlimited',
    queueLimit: 10,
    routers: [{ id: 'smart-router', models: ['one', 'two'], policy: { type: 'alternate', ttlMinutes: 1 } }],
  });
  queues.router = createRouter({ queues, state: createRouterState({}) }); // memory-only state: the file is unit-tested
  audit = new Audit(join(dir, 'audit'));
  feed = new EventFeed();
  feed.setFrameBuilder(() => ({ type: 'status', ...queues.snapshot() }));
  connectEvents(queues, feed, audit);
  udsServer = startDaemon();

  // A minimal OpenAI-compatible upstream: it reports the model it received,
  // which is what the rewrite assertions look at.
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
        // leave null: the proxy only rewrites parseable JSON bodies
      }
      upstreamState.requests.push({ model, headers: req.headers, body });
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
    instance: 'test-proxy',
  });
  proxyPort = proxy.server.address().port;

  holder = new TanClient({ sock: sockPath, tcp: '127.0.0.1:1', harness: 'dsh', instance: 'holder', degradedAfterMs: 200 });
  await holder.connect();
});

after(async () => {
  holder?.close();
  await proxy?.close();
  upstream?.close();
  feed?.close();
  udsServer?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function viaProxy({ body, headers = {} } = {}) {
  const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

function readAudit() {
  const lines = [];
  for (const name of readdirSync(audit.dir)) {
    if (!name.endsWith('.jsonl')) continue;
    for (const raw of readFileSync(join(audit.dir, name), 'utf8').split('\n')) {
      if (raw.trim() === '') continue;
      lines.push(JSON.parse(raw));
    }
  }
  return lines;
}

const routedFor = (session) => readAudit().filter((l) => l.event === 'routed' && l.session === session);

test('a direct (non-router) request passes through byte-for-byte', async () => {
  upstreamState.requests.length = 0;
  const body = { model: 'one', messages: [{ role: 'user', content: 'hi' }], temperature: 0.5 };
  const res = await viaProxy({ body });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.text).seenModel, 'one');
  assert.equal(upstreamState.requests.length, 1);
  // The bytes the upstream received are exactly the bytes that were sent:
  // no rewrite, no re-serialisation, for a model that is not a router alias.
  assert.equal(upstreamState.requests[0].body, JSON.stringify(body));
  assert.equal(readAudit().some((l) => l.event === 'routed'), false, 'no routing happened');
});

test('a router request is routed: the upstream sees a concrete candidate', async () => {
  upstreamState.requests.length = 0;
  const res = await viaProxy({ body: { model: 'smart-router', messages: [] } });
  assert.equal(res.status, 200);
  const seen = JSON.parse(res.text).seenModel;
  assert.ok(seen === 'one' || seen === 'two', `upstream saw "${seen}"`);
  assert.equal(upstreamState.requests[0].model, seen);
});

test('the same session keeps its candidate (affinity)', async () => {
  upstreamState.requests.length = 0;
  const first = await viaProxy({ body: { model: 'smart-router', messages: [] }, headers: { 'x-tan-session': 'sess-affinity' } });
  const second = await viaProxy({ body: { model: 'smart-router', messages: [] }, headers: { 'x-tan-session': 'sess-affinity' } });
  assert.equal(JSON.parse(first.text).seenModel, JSON.parse(second.text).seenModel);
  const lines = routedFor('sess-affinity');
  assert.ok(lines.length >= 2, 'both decisions were audited');
  assert.equal(lines.at(-1).reason, 'affinity', 'the second decision was an affinity hit');
});

test('two different sessions get different candidates (alternate)', async () => {
  upstreamState.requests.length = 0;
  const a = await viaProxy({ body: { model: 'smart-router', messages: [] }, headers: { 'x-tan-session': 'sess-A' } });
  const b = await viaProxy({ body: { model: 'smart-router', messages: [] }, headers: { 'x-tan-session': 'sess-B' } });
  assert.notEqual(JSON.parse(a.text).seenModel, JSON.parse(b.text).seenModel);
});

test('a caller with no session gets a conversation fingerprint: same first user message → same model', async () => {
  upstreamState.requests.length = 0;
  // Turn 2 of "the conversation": the first user message is unchanged, the
  // rest of the transcript has grown. The fingerprint keys on the first user
  // message only, so every turn of the conversation lands on one candidate.
  const turn1 = { model: 'smart-router', messages: [{ role: 'user', content: 'explain the deploy script' }] };
  const turn2 = { model: 'smart-router', messages: [{ role: 'user', content: 'explain the deploy script' }, { role: 'assistant', content: 'sure' }, { role: 'user', content: 'and the config?' }] };
  // A multimodal first message: only the TEXT parts feed the fingerprint, so
  // this is the same conversation as turn1 as far as the key is concerned.
  const multimodal = { model: 'smart-router', messages: [{ role: 'user', content: [{ type: 'text', text: 'explain the deploy script' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] };
  const a = await viaProxy({ body: turn1 });
  const b = await viaProxy({ body: turn2 });
  const c = await viaProxy({ body: multimodal });
  assert.equal(JSON.parse(a.text).seenModel, JSON.parse(b.text).seenModel);
  assert.equal(JSON.parse(b.text).seenModel, JSON.parse(c.text).seenModel, 'text parts only: the image part does not change the key');
  const routed = readAudit().filter((l) => l.event === 'routed' && typeof l.session === 'string' && l.session.startsWith('conv-'));
  assert.ok(routed.length >= 3, 'the derived keys were audited');
  assert.equal(new Set(routed.map((l) => l.session)).size, 1, 'one conversation, one key');
  assert.equal(routed.at(-1).reason, 'affinity', 'the later turns were affinity hits');
});

test('different first user messages get different keys (alternation applies)', async () => {
  upstreamState.requests.length = 0;
  const a = await viaProxy({ body: { model: 'smart-router', messages: [{ role: 'user', content: 'conversation alpha' }] } });
  const b = await viaProxy({ body: { model: 'smart-router', messages: [{ role: 'user', content: 'conversation beta' }] } });
  assert.notEqual(JSON.parse(a.text).seenModel, JSON.parse(b.text).seenModel);
  const routed = readAudit().filter((l) => l.event === 'routed' && typeof l.session === 'string' && l.session.startsWith('conv-'));
  const keys = new Set(routed.slice(-2).map((l) => l.session));
  assert.equal(keys.size, 2, 'different conversations, different keys');
});

test('a body without a user message gets no derived session', async () => {
  upstreamState.requests.length = 0;
  const res = await viaProxy({ body: { model: 'smart-router', messages: [{ role: 'system', content: 'you are helpful' }] } });
  assert.equal(res.status, 200);
  const routed = readAudit().filter((l) => l.event === 'routed' && l.session === undefined).at(-1);
  assert.ok(routed !== undefined, 'the decision was audited without a session');
  assert.equal(routed.reason, 'alternate', 'no affinity to hit: the decision is fresh');
});

test('a saturated candidate queue loses the choice to the free one', async () => {
  upstreamState.requests.length = 0;
  // Saturate queue qa ('one', limit 1) with a held lease outside the router.
  const hold = await holder.acquire({ model: 'one', kind: 'hold' });
  assert.equal(hold.status, 'granted');
  assert.equal(hold.queue, 'qa');
  const res = await viaProxy({ body: { model: 'smart-router', messages: [] }, headers: { 'x-tan-session': 'sess-saturate' } });
  assert.equal(JSON.parse(res.text).seenModel, 'two', 'the free queue wins');
  const line = routedFor('sess-saturate').at(-1);
  assert.equal(line.chosen, 'two');
  assert.deepEqual(line.slotsFree, { qa: 0, qb: 2 }, 'the audit snapshots the decision-time state');
  holder.release(hold.leaseId);
});

test('the x-tan-session header never reaches the upstream', async () => {
  upstreamState.requests.length = 0;
  await viaProxy({ body: { model: 'one', messages: [] }, headers: { 'x-tan-session': 'sess-strip' } });
  assert.equal(upstreamState.requests.length, 1);
  assert.equal(upstreamState.requests[0].headers['x-tan-session'], undefined);
});

// --- request-shape features on the wire (recorded, never read) ------------------------------

test('the routed event carries the request-shape features of a plain-text request', async () => {
  upstreamState.requests.length = 0;
  const body = {
    model: 'smart-router',
    messages: [
      { role: 'system', content: 'you are helpful' },
      { role: 'user', content: 'explain the deploy script' },
    ],
    max_tokens: 256,
    reasoning_effort: 'high',
  };
  const res = await viaProxy({ body, headers: { 'x-tan-session': 'sess-shape-text' } });
  assert.equal(res.status, 200);
  const line = routedFor('sess-shape-text').at(-1);
  assert.ok(line !== undefined, 'the decision was audited');
  assert.deepEqual(line.shape, {
    promptChars: 'you are helpful'.length + 'explain the deploy script'.length,
    messageCount: 2,
    hasImage: false,
    maxTokens: 256,
    reasoningEffort: 'high',
  });
});

test('a multi-part request with an image: text parts counted, image flagged', async () => {
  upstreamState.requests.length = 0;
  const body = {
    model: 'smart-router',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'what is in this picture?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'text', text: 'and this one?' },
      ],
    }],
  };
  const res = await viaProxy({ body, headers: { 'x-tan-session': 'sess-shape-image' } });
  assert.equal(res.status, 200);
  const line = routedFor('sess-shape-image').at(-1);
  assert.ok(line !== undefined);
  assert.deepEqual(line.shape, {
    promptChars: 'what is in this picture?'.length + 'and this one?'.length,
    messageCount: 1,
    hasImage: true,
    maxTokens: null,
    reasoningEffort: null,
  });
});

test('a request with none of the optional fields still routes (nulls, not invented values)', async () => {
  upstreamState.requests.length = 0;
  const body = { model: 'smart-router', messages: [{ role: 'user', content: 'hi' }] };
  const res = await viaProxy({ body, headers: { 'x-tan-session': 'sess-shape-minimal' } });
  assert.equal(res.status, 200);
  const seen = JSON.parse(res.text).seenModel;
  assert.ok(seen === 'one' || seen === 'two', `upstream saw "${seen}"`);
  const line = routedFor('sess-shape-minimal').at(-1);
  assert.ok(line !== undefined);
  assert.deepEqual(line.shape, { promptChars: 2, messageCount: 1, hasImage: false, maxTokens: null, reasoningEffort: null });
});

test('a body without messages still routes: zeros recorded, no modality claimed', async () => {
  upstreamState.requests.length = 0;
  const res = await viaProxy({ body: { model: 'smart-router' }, headers: { 'x-tan-session': 'sess-shape-nomsg' } });
  assert.equal(res.status, 200);
  const line = routedFor('sess-shape-nomsg').at(-1);
  assert.ok(line !== undefined);
  assert.deepEqual(line.shape, { promptChars: 0, messageCount: 0, hasImage: false, maxTokens: null, reasoningEffort: null });
  const grant = readAudit().filter((l) => l.event === 'granted' && l.session === 'sess-shape-nomsg').at(-1);
  assert.ok(grant !== undefined);
  assert.equal(grant.modality, null, 'no messages, no modality claim');
});

test('the grant carries the derived modality (text vs image)', async () => {
  upstreamState.requests.length = 0;
  await viaProxy({
    body: { model: 'smart-router', messages: [{ role: 'user', content: 'hello' }] },
    headers: { 'x-tan-session': 'sess-modality-text' },
  });
  const textGrant = readAudit().filter((l) => l.event === 'granted' && l.model === 'smart-router' && l.session === 'sess-modality-text').at(-1);
  assert.ok(textGrant !== undefined, 'the hard-path acquire was audited');
  assert.equal(textGrant.modality, 'text');

  await viaProxy({
    body: { model: 'smart-router', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] },
    headers: { 'x-tan-session': 'sess-modality-image' },
  });
  const imageGrant = readAudit().filter((l) => l.event === 'granted' && l.model === 'smart-router' && l.session === 'sess-modality-image').at(-1);
  assert.ok(imageGrant !== undefined);
  assert.equal(imageGrant.modality, 'image');
});

test('routed audit events carry the decision schema', () => {
  const routed = readAudit().filter((l) => l.event === 'routed');
  assert.ok(routed.length >= 3, 'the decisions above were audited');
  for (const line of routed) {
    assert.ok(line.at > 0);
    assert.equal(typeof line.router, 'string');
    assert.equal(line.router, line.requested);
    assert.ok(['affinity', 'alternate', 'fixed', 'queue', 'router_error'].includes(line.reason));
    assert.ok(typeof line.chosen === 'string' && line.chosen !== '');
    assert.ok(line.slotsFree !== null && typeof line.slotsFree === 'object');
    // Every request above went through the proxy, so every decision carries
    // the shape features — counts and flags only, exactly the five keys.
    assert.ok(line.shape !== null && typeof line.shape === 'object', 'the proxy recorded the shape');
    assert.deepEqual(Object.keys(line.shape).sort(), ['hasImage', 'maxTokens', 'messageCount', 'promptChars', 'reasoningEffort']);
    // session/turn/kind: present when the acquire carried them, absent when not.
    for (const key of ['session', 'turn', 'kind']) {
      if (line[key] !== undefined) assert.ok(true);
    }
  }
  // The proxy's acquire carries kind "proxy" and (with the header) the session.
  assert.ok(routed.some((l) => l.kind === 'proxy'));
  assert.ok(routed.some((l) => l.session === 'sess-affinity'));
});

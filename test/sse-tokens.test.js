import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenCounter, lineHasToken } from '../proxy/lib/sse-tokens.js';
import { createProgressReporter } from '../proxy/lib/progress.js';

const chunk = (delta, extra = {}) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}\n\n`;

test('content, reasoning and tool-call deltas each count as a token', () => {
  assert.equal(lineHasToken(chunk({ content: 'Hel' }).trim()), true);
  assert.equal(lineHasToken(chunk({ reasoning_content: 'hmm' }).trim()), true);
  assert.equal(lineHasToken(chunk({ reasoning: 'hmm' }).trim()), true);
  assert.equal(lineHasToken(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"a"' } }] }).trim()), true);
  assert.equal(lineHasToken(`data: ${JSON.stringify({ choices: [{ text: 'legacy' }] })}`), true);
});

test('the role preamble, finish chunk, usage trailer and [DONE] are not tokens', () => {
  assert.equal(lineHasToken(chunk({ role: 'assistant', content: '' }).trim()), false);
  assert.equal(lineHasToken(chunk({}, { finish_reason: 'stop' }).trim()), false);
  assert.equal(lineHasToken(`data: ${JSON.stringify({ choices: [], usage: { completion_tokens: 12 } })}`), false);
  assert.equal(lineHasToken('data: [DONE]'), false);
  assert.equal(lineHasToken(': keepalive comment'), false);
  assert.equal(lineHasToken('data: {not json'), false);
  assert.equal(lineHasToken('event: ping'), false);
});

test('the counter is incremental: lines split across arbitrary chunk boundaries', () => {
  const stream = chunk({ role: 'assistant', content: '' }) + chunk({ content: 'a' }) + chunk({ content: 'b' }) + chunk({ content: 'c' }) + 'data: [DONE]\n\n';
  const bytes = Buffer.from(stream);
  for (const size of [1, 3, 7, 50, bytes.length]) {
    const counter = createTokenCounter();
    let total = 0;
    for (let i = 0; i < bytes.length; i += size) total += counter.push(bytes.subarray(i, i + size));
    assert.equal(total, 3, `chunk size ${size}`);
  }
});

test('CRLF framing and multibyte characters split mid-codepoint are handled', () => {
  const stream = chunk({ content: '日本語' }).replace(/\n/g, '\r\n') + chunk({ content: '🙂' }).replace(/\n/g, '\r\n');
  const bytes = Buffer.from(stream);
  const counter = createTokenCounter();
  let total = 0;
  for (let i = 0; i < bytes.length; i += 2) total += counter.push(bytes.subarray(i, i + 2));
  assert.equal(total, 2);
});

test('a runaway line with no newline is dropped, not buffered forever', () => {
  const counter = createTokenCounter();
  assert.equal(counter.push('x'.repeat(2 * 1024 * 1024)), 0);
  assert.equal(counter.push(chunk({ content: 'ok' })), 1, 'the counter recovers');
});

// --- outcome (tokensOut / finishReason): the SAME parse, two more fields -----

const usageTrailer = (completionTokens) => `data: ${JSON.stringify({ choices: [], usage: { completion_tokens: completionTokens } })}\n\n`;
const finishChunk = (reason) => chunk({}, { finish_reason: reason });

test('the usage trailer is the exact generated count, even when it disagrees with the chunk count', () => {
  const counter = createTokenCounter();
  counter.push(chunk({ content: 'a' }) + chunk({ content: 'b' }));
  counter.push(usageTrailer(42));
  assert.deepEqual(counter.outcome(), { tokensOut: 42, finishReason: null }, 'usage wins over the 2 counted chunks');
});

test('without a usage trailer the chunk count stands in', () => {
  const counter = createTokenCounter();
  counter.push(chunk({ role: 'assistant', content: '' }) + chunk({ content: 'a' }) + chunk({ content: 'b' }) + chunk({ content: 'c' }) + 'data: [DONE]\n\n');
  assert.deepEqual(counter.outcome(), { tokensOut: 3, finishReason: null }, 'the preamble and [DONE] are not tokens');
});

test('the finish chunk\'s reason is captured from the same parse', () => {
  const counter = createTokenCounter();
  counter.push(chunk({ content: 'a' }) + finishChunk('stop') + usageTrailer(1));
  assert.deepEqual(counter.outcome(), { tokensOut: 1, finishReason: 'stop' });
});

test('a stream that said nothing reports a null outcome', () => {
  const counter = createTokenCounter();
  counter.push('data: [DONE]\n\n' + finishChunk('length'));
  assert.deepEqual(counter.outcome(), { tokensOut: null, finishReason: 'length' }, 'no tokens, but a reason was seen');
  const silent = createTokenCounter();
  assert.deepEqual(silent.outcome(), { tokensOut: null, finishReason: null });
});

test('a garbage usage value is ignored, and an over-long reason is clamped', () => {
  const counter = createTokenCounter();
  counter.push(`data: ${JSON.stringify({ choices: [], usage: { completion_tokens: 'lots' } })}\n\n`);
  counter.push(finishChunk('x'.repeat(100)));
  const outcome = counter.outcome();
  assert.equal(outcome.tokensOut, null, 'a non-integer count is not invented');
  assert.equal(outcome.finishReason.length, 64, 'the enum is clamped, never trusted raw');
});

// --- progress reporter ---------------------------------------------------------

function fakeClient() {
  const calls = [];
  return { calls, progress: (leaseId, payload) => calls.push({ leaseId, ...payload }) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the first token is reported immediately, the rest are batched per interval', async () => {
  const client = fakeClient();
  const reporter = createProgressReporter({ client, leaseId: 'L', flushMs: 40 });
  reporter.prefill();
  reporter.tokens(1);
  assert.deepEqual(client.calls, [{ leaseId: 'L', phase: 'prefill' }, { leaseId: 'L', tokens: 1 }]);
  reporter.tokens(2);
  reporter.tokens(3);
  assert.equal(client.calls.length, 2, 'held back inside the interval');
  await sleep(90);
  assert.deepEqual(client.calls.at(-1), { leaseId: 'L', tokens: 5 }, 'one batched report carries everything');
  reporter.close();
});

test('close flushes what is pending, then goes quiet', async () => {
  const client = fakeClient();
  const reporter = createProgressReporter({ client, leaseId: 'L', flushMs: 1000 });
  reporter.tokens(1);
  reporter.tokens(4);
  reporter.close();
  assert.deepEqual(client.calls.map((c) => c.tokens), [1, 4]);
  reporter.tokens(9);
  await sleep(20);
  assert.equal(client.calls.length, 2);
});

test('no lease, or a client that cannot report, means a silent no-op reporter', () => {
  for (const reporter of [
    createProgressReporter({ client: fakeClient(), leaseId: null }),
    createProgressReporter({ client: {}, leaseId: 'L' }),
    createProgressReporter({}),
  ]) {
    reporter.prefill();
    reporter.tokens(3);
    reporter.close();
  }
});

test('a client that throws cannot disturb the request', () => {
  const reporter = createProgressReporter({ client: { progress() { throw new Error('boom'); } }, leaseId: 'L' });
  reporter.prefill();
  reporter.tokens(2);
  reporter.close();
});

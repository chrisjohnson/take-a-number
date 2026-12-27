import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createUsageTap } from '../proxy/lib/usage-tap.js';

// The non-streaming half of the outcome proxy: a bounded tap over the response
// bytes the proxy pipes anyway, parsed once at settle for `usage.completion_tokens`
// and `choices[0].finish_reason`. Counts and enums only — never response text.

const feed = (tap, obj) => tap.push(Buffer.from(JSON.stringify(obj), 'utf8'));

test('a completion JSON with usage reports the exact count and the finish reason', () => {
  const tap = createUsageTap();
  feed(tap, {
    id: 'chatcmpl-1',
    choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 9, completion_tokens: 123, total_tokens: 132 },
  });
  assert.deepEqual(tap.outcome(), { tokensOut: 123, finishReason: 'stop' });
});

test('the body may arrive in any chunk sizes', () => {
  const body = Buffer.from(JSON.stringify({
    choices: [{ finish_reason: 'length' }],
    usage: { completion_tokens: 7 },
  }));
  for (const size of [1, 3, 17, body.length]) {
    const tap = createUsageTap();
    for (let i = 0; i < body.length; i += size) tap.push(body.subarray(i, i + size));
    assert.deepEqual(tap.outcome(), { tokensOut: 7, finishReason: 'length' }, `chunk size ${size}`);
  }
});

test('a body without usage or a finish reason reports nothing', () => {
  const tap = createUsageTap();
  feed(tap, { echo: 'hello', choices: [{ message: { content: 'hi' } }] });
  assert.equal(tap.outcome(), null, 'absence is normal and cheap');
  const empty = createUsageTap();
  assert.equal(empty.outcome(), null, 'nothing fed, nothing reported');
});

test('a usage without a completion count, or a garbage one, is not invented', () => {
  const tap = createUsageTap();
  feed(tap, { usage: { prompt_tokens: 3 }, choices: [{ finish_reason: 'stop' }] });
  assert.deepEqual(tap.outcome(), { tokensOut: null, finishReason: 'stop' }, 'the reason still stands');
  const noCount = createUsageTap();
  feed(noCount, { usage: { completion_tokens: 'lots' } });
  assert.equal(noCount.outcome(), null);
  const negative = createUsageTap();
  feed(negative, { usage: { completion_tokens: -1 } });
  assert.equal(negative.outcome(), null);
});

test('a non-JSON body (an error page, a truncation) reports nothing and never throws', () => {
  const tap = createUsageTap();
  tap.push(Buffer.from('<html>502 bad gateway</html>'));
  assert.equal(tap.outcome(), null);
  const half = createUsageTap();
  half.push(Buffer.from('{"usage": {"completion_tokens": 5'));
  assert.equal(half.outcome(), null);
  const array = createUsageTap();
  feed(array, [1, 2, 3]);
  assert.equal(array.outcome(), null);
});

test('a body past the cap is dropped, not buffered forever', () => {
  const tap = createUsageTap();
  // One push past the 4 MiB cap: the tap stops collecting and reports nothing.
  tap.push(Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
  assert.equal(tap.outcome(), null, 'a huge body has no outcome, by design');
  tap.push(Buffer.from(JSON.stringify({ usage: { completion_tokens: 1 } })));
  assert.equal(tap.outcome(), null, 'and stays silent afterwards');
});

test('the outcome never contains response text', () => {
  const secret = 'SUPER-SECRET-GENERATED-TEXT';
  const tap = createUsageTap();
  feed(tap, {
    choices: [{ message: { role: 'assistant', content: secret }, finish_reason: 'stop' }],
    usage: { completion_tokens: 4 },
  });
  const serialized = JSON.stringify(tap.outcome());
  assert.equal(serialized.includes(secret), false, 'counts and enums only');
  assert.deepEqual(Object.keys(tap.outcome()).sort(), ['finishReason', 'tokensOut']);
});
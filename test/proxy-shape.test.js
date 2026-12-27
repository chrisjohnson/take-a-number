import { test } from 'node:test';
import assert from 'node:assert/strict';

import { shapeFeatures } from '../proxy/main.js';

// Unit tests for the request-shape extraction the proxy rides to the daemon
// on the admission call. Counts and flags ONLY — these tests also pin the
// contract that nothing reversible (prompt text, message contents) is ever
// produced: the audit stream lands on shared storage.

test('plain text: totals the content lengths, counts messages, no image', () => {
  const shape = shapeFeatures({
    model: 'some-model',
    messages: [
      { role: 'system', content: 'you are helpful' },
      { role: 'user', content: 'hello world' },
    ],
  });
  assert.deepEqual(shape, {
    promptChars: 'you are helpful'.length + 'hello world'.length,
    messageCount: 2,
    hasImage: false,
    maxTokens: null,
    reasoningEffort: null,
  });
});

test('a multi-part content array sums the TEXT parts and flags the image', () => {
  const shape = shapeFeatures({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'what is in this picture?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'text', text: 'and this one?' },
      ],
    }],
  });
  assert.equal(shape.promptChars, 'what is in this picture?'.length + 'and this one?'.length, 'image parts contribute no characters');
  assert.equal(shape.messageCount, 1);
  assert.equal(shape.hasImage, true);
});

test('the newer image part type is flagged too', () => {
  const shape = shapeFeatures({
    messages: [{ role: 'user', content: [{ type: 'image', image: 'data:image/png;base64,AAAA' }] }],
  });
  assert.equal(shape.hasImage, true);
});

test('max_tokens and reasoning_effort are echoed as given', () => {
  const shape = shapeFeatures({
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 256,
    reasoning_effort: 'high',
  });
  assert.equal(shape.maxTokens, 256);
  assert.equal(shape.reasoningEffort, 'high');
});

test('max_completion_tokens is accepted as the token-cap spelling', () => {
  const shape = shapeFeatures({
    messages: [{ role: 'user', content: 'hi' }],
    max_completion_tokens: 1024,
  });
  assert.equal(shape.maxTokens, 1024);
});

test('missing fields are null, never invented', () => {
  const shape = shapeFeatures({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(shape.maxTokens, null);
  assert.equal(shape.reasoningEffort, null);
});

test('a non-number max_tokens and a non-scalar effort are null', () => {
  const shape = shapeFeatures({
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 'lots',
    reasoning_effort: { level: 'high' },
  });
  assert.equal(shape.maxTokens, null);
  assert.equal(shape.reasoningEffort, null);
});

test('a body without a messages array reports zeros, no modality claim', () => {
  const shape = shapeFeatures({ model: 'embedder', input: 'text to embed' });
  assert.deepEqual(shape, { promptChars: 0, messageCount: 0, hasImage: false, maxTokens: null, reasoningEffort: null });
});

test('messages without content count as empty', () => {
  const shape = shapeFeatures({ messages: [{ role: 'user' }, { role: 'user', content: null }, null] });
  assert.deepEqual(shape, { promptChars: 0, messageCount: 3, hasImage: false, maxTokens: null, reasoningEffort: null });
});

test('non-object bodies yield no shape at all', () => {
  assert.equal(shapeFeatures(null), null);
  assert.equal(shapeFeatures([]), null);
  assert.equal(shapeFeatures('just a string'), null);
  assert.equal(shapeFeatures(42), null);
});

test('the shape never contains prompt text or message contents', () => {
  const secret = 'SUPER-SECRET-PROMPT-TOKEN';
  const shape = shapeFeatures({
    messages: [
      { role: 'user', content: secret },
      { role: 'user', content: [{ type: 'text', text: secret }] },
    ],
  });
  const serialized = JSON.stringify(shape);
  assert.equal(serialized.includes(secret), false, 'counts and flags only — nothing reversible');
  assert.deepEqual(Object.keys(shape).sort(), ['hasImage', 'maxTokens', 'messageCount', 'promptChars', 'reasoningEffort']);
});
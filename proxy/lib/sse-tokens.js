// take-a-number proxy: count generated tokens in an OpenAI-style SSE stream.
// Pure and incremental — feed it response bytes as they arrive, it says how many
// token-bearing chunks just completed. The proxy still pipes the bytes through
// unmodified; this only watches them go by.
//
// A server emits one SSE `data:` chunk per generated token (llama.cpp, vLLM and
// litellm all do), so "chunks that carry generated text" ≈ tokens. It is an
// approximation by design — a server that batches several tokens into one chunk
// is undercounted — and that is fine for a live throughput graph. The role
// preamble chunk (`delta: {role: 'assistant', content: ''}`), the `usage` trailer
// and `[DONE]` carry no generated text and are not counted.

import { StringDecoder } from 'node:string_decoder';

const MAX_LINE = 1024 * 1024; // a "line" this long is not SSE; drop it instead of buffering forever

const filled = (value) => (typeof value === 'string' && value !== '') || (Array.isArray(value) && value.length > 0);

/** Does one SSE line carry generated text? */
export function lineHasToken(line) {
  if (!line.startsWith('data:')) return false;
  const payload = line.slice(5).trim();
  if (payload === '' || payload === '[DONE]') return false;
  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return false;
  }
  const choice = obj?.choices?.[0];
  if (choice === undefined || choice === null) return false;
  const delta = choice.delta;
  if (delta !== undefined && delta !== null) {
    // reasoning models stream their thinking too: those are generated tokens
    if (filled(delta.content) || filled(delta.reasoning_content) || filled(delta.reasoning)) return true;
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
  }
  return filled(choice.text); // legacy /v1/completions
}

export function createTokenCounter() {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return {
    /** Feed response bytes; returns the number of token chunks completed by them. */
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let count = 0;
      let cut;
      while ((cut = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (lineHasToken(line)) count += 1;
      }
      if (buffer.length > MAX_LINE) buffer = '';
      return count;
    },
  };
}

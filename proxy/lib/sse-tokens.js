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
//
// The same parse that decides "does this chunk carry a token" also reads the two
// outcome fields that ride along for free — `usage.completion_tokens` (the exact
// generated count, when the upstream sends one) and the chunk's `finish_reason`
// (a short enum, never content). No second pass over the stream: `outcome()`
// reports what the bytes already said.

import { StringDecoder } from 'node:string_decoder';

const MAX_LINE = 1024 * 1024; // a "line" this long is not SSE; drop it instead of buffering forever
const FINISH_REASON_MAX = 64; // finish_reason is a short enum; clamp whatever a server sends

const filled = (value) => (typeof value === 'string' && value !== '') || (Array.isArray(value) && value.length > 0);

// One JSON.parse per `data:` line, three observations: does it carry generated
// text, does it carry `usage.completion_tokens`, does it carry a `finish_reason`.
// Counts and enums only — the payload's text is never kept.
function parseLine(line) {
  const nothing = { hasToken: false, usageTokens: null, finishReason: null };
  if (!line.startsWith('data:')) return nothing;
  const payload = line.slice(5).trim();
  if (payload === '' || payload === '[DONE]') return nothing;
  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return nothing;
  }
  let hasToken = false;
  let finishReason = null;
  const choice = obj?.choices?.[0];
  if (choice !== undefined && choice !== null) {
    const delta = choice.delta;
    if (delta !== undefined && delta !== null) {
      // reasoning models stream their thinking too: those are generated tokens
      if (filled(delta.content) || filled(delta.reasoning_content) || filled(delta.reasoning)) hasToken = true;
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) hasToken = true;
    }
    if (!hasToken) hasToken = filled(choice.text); // legacy /v1/completions
    // The finish chunk's reason: a short enum ("stop", "length", ...), not content.
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
      finishReason = choice.finish_reason.slice(0, FINISH_REASON_MAX);
    }
  }
  // The exact generated count, when the upstream sends a usage trailer (or a
  // usage field on any chunk). Last valid one seen wins.
  const completion = obj?.usage?.completion_tokens;
  const usageTokens = Number.isInteger(completion) && completion >= 0 ? completion : null;
  return { hasToken, usageTokens, finishReason };
}

/** Does one SSE line carry generated text? */
export function lineHasToken(line) {
  return parseLine(line).hasToken;
}

export function createTokenCounter() {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let total = 0;
  let usageTokens = null; // last valid usage.completion_tokens seen (exact, when sent)
  let finishReason = null; // last finish_reason seen (short enum, or null)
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
        const seen = parseLine(line);
        if (seen.hasToken) count += 1;
        if (seen.usageTokens !== null) usageTokens = seen.usageTokens;
        if (seen.finishReason !== null) finishReason = seen.finishReason;
      }
      if (buffer.length > MAX_LINE) buffer = '';
      total += count;
      return count;
    },
    /**
     * What the stream said about its own outcome, at settle time:
     * `tokensOut` is the exact generated count when the upstream sent
     * `usage.completion_tokens`, else the chunk count (> 0), else null;
     * `finishReason` is the last reason seen or null. Counts and enums only.
     */
    outcome() {
      return {
        tokensOut: usageTokens !== null ? usageTokens : total > 0 ? total : null,
        finishReason,
      };
    },
  };
}

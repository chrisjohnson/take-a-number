// take-a-number proxy: read the outcome of a NON-streaming response. The
// response is piped through unmodified either way; this only taps a bounded copy
// of the bytes so the release can carry what the response JSON already says:
// `usage.completion_tokens` (the exact generated count) and the choice's
// `finish_reason` (a short enum, never content). One JSON.parse at settle time —
// the same single parse the SSE counter does per line, over a body that arrives
// in one piece. Counts and enums only; response text is never kept or reported.
//
// Bounded by construction: past OUTCOME_CAP bytes the tap stops collecting and
// reports nothing (absence is normal and cheap — a huge body is the rare case,
// and a missing outcome never disturbs the request).

const OUTCOME_CAP = 4 * 1024 * 1024; // 4 MiB of response bytes is far beyond any chat completion JSON
const FINISH_REASON_MAX = 64; // finish_reason is a short enum; clamp whatever a server sends

export function createUsageTap() {
  const chunks = [];
  let size = 0;
  let truncated = false;
  return {
    /** Feed response bytes as they pass. Observe-only; never throws. */
    push(chunk) {
      if (truncated) return;
      size += chunk.length;
      if (size > OUTCOME_CAP) {
        truncated = true;
        chunks.length = 0; // stop holding the copy; the outcome is simply unknown
        return;
      }
      chunks.push(chunk);
    },
    /**
     * `{ tokensOut, finishReason }` from the tapped body, or null when the body
     * was truncated, is not JSON, or carries neither field. Never throws.
     */
    outcome() {
      if (truncated || chunks.length === 0) return null;
      let obj;
      try {
        obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return null;
      }
      if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
      const completion = obj.usage?.completion_tokens;
      const tokensOut = Number.isInteger(completion) && completion >= 0 ? completion : null;
      const reason = obj.choices?.[0]?.finish_reason;
      const finishReason = typeof reason === 'string' && reason !== '' ? reason.slice(0, FINISH_REASON_MAX) : null;
      if (tokensOut === null && finishReason === null) return null;
      return { tokensOut, finishReason };
    },
  };
}

export { OUTCOME_CAP };
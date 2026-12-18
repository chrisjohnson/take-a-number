// take-a-number opencode plugin: card naming, in dsh's house style.
//
// dsh's plugin (dsh-plugins/packages/take-a-number/src/gate.mjs) composes every
// card description as `interactive-chat · turn 7 · “Fix the deploy script”`.
// The daemon stores `description`/`session`/`sessionTitle`/`turn` verbatim and
// the dashboard renders `sessionTitle` as the card title with `description`
// under it, so producing the same fields makes an opencode card look exactly
// like a dsh card. That package is a sibling checkout and this repo has zero
// runtime dependencies, so the tiny formatter is reimplemented here and
// unit-tested against dsh's documented examples (see test/naming.test.js).
//
// Nothing here is trusted to be well-formed: opencode supplies the title, and a
// frame over 64 KiB kills the daemon connection, so every string that can reach
// the wire is control-stripped and clamped to DESC_MAX UTF-16 units.

/** The daemon clamps `description` to this; the wire frame is 64 KiB total. */
export const DESC_MAX = 160;

/** C0 controls and DEL: newlines, tabs, ANSI escape bytes, NUL. */
const CONTROL_RUN = /[\u0000-\u001f\u007f]+/g;

/**
 * Truncate to at most `max` UTF-16 units (the unit the daemon clamps in, and
 * the unit the wire frame is measured in) without splitting a surrogate pair:
 * an astral title (emoji, CJK extension) is cut between characters, never
 * through one, because a lone surrogate is not valid JSON.
 */
export function clampText(text, max = DESC_MAX) {
  if (typeof text !== 'string' || text.length <= max) return text;
  const room = Math.max(0, max - 1); // leave a unit for the ellipsis
  let kept = '';
  for (const point of text) {
    if (kept.length + point.length > room) break;
    kept += point;
  }
  return `${kept}…`;
}

/** dsh's formatter, same output: `kind · turn N · “title”`, clamped to 160 chars. */
export function composeDescription({ kind, turn, title } = {}) {
  const parts = [typeof kind === 'string' && kind !== '' ? kind : 'call'];
  if (Number.isInteger(turn) && turn >= 1) parts.push(`turn ${turn}`);
  if (typeof title === 'string' && title.trim() !== '') parts.push(`“${title.trim()}”`);
  return clampText(parts.join(' · '));
}

/** Today's generic label, and the fallback whenever nothing better is known. */
export function genericDescription(agent) {
  return typeof agent === 'string' && agent !== '' ? `opencode · ${agent}` : 'opencode';
}

/**
 * The description for one opencode call: dsh's composition once the session
 * lookup produced a turn or a title, the generic label before it has.
 */
export function describeCall({ kind, turn, title, agent } = {}) {
  const hasTurn = Number.isInteger(turn) && turn >= 1;
  const hasTitle = typeof title === 'string' && title.trim() !== '';
  if (!hasTurn && !hasTitle) return genericDescription(agent);
  return composeDescription({ kind, turn, title });
}

/**
 * opencode's own default titles, copied from its source: a session is titled
 * `New session - <ISO>` (or `Child session - <ISO>` for a subagent session)
 * until its title model has run. That placeholder is noise on a card, so it
 * counts as "no title yet" and the call keeps the generic description.
 *
 * The match is anchored and requires the timestamp, so a real title that merely
 * starts with those words (“New session notes from the retreat”) survives.
 */
const PLACEHOLDER_TITLE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Make a client-supplied string safe for the wire: control characters
 * (newlines, tabs, ANSI escapes, NUL) collapse to single spaces, the result is
 * trimmed and clamped to `max` UTF-16 units. The daemon stores these verbatim
 * and a frame over 64 KiB kills the connection, so nothing that came from
 * opencode goes out unprocessed.
 */
export function sanitizeText(value, max = DESC_MAX) {
  if (typeof value !== 'string') return null;
  const cleaned = clampText(value.replace(CONTROL_RUN, ' ').trim(), max);
  return cleaned === '' ? null : cleaned;
}

/**
 * Normalise a session title: sanitizeText, plus opencode's own default titles
 * reading as no title at all, so the call keeps its generic description instead
 * of a card headed "New session - 2026-…".
 */
export function cleanTitle(value) {
  const cleaned = sanitizeText(value);
  if (cleaned === null || PLACEHOLDER_TITLE.test(cleaned)) return null;
  return cleaned;
}

/** How much of the user's own words stands in for a title that does not exist yet. */
export const PROMPT_MAX = 80;

/**
 * The user's instruction as a stand-in title: whitespace collapsed to single
 * spaces, control characters stripped, cut at a word boundary where there is one
 * near the end, ellipsised. opencode names a session with a model call that runs
 * alongside the first turn, so on that turn (and for any session that never gets
 * a title) the instruction is the best name a card can have.
 */
export function promptSnippet(value, max = PROMPT_MAX) {
  const flat = sanitizeText(typeof value === 'string' ? value.replace(/\s+/g, ' ') : value, 10_000);
  if (flat === null) return null;
  if (flat.length <= max) return flat;
  const room = Math.max(1, max - 1);
  let cut = flat.slice(0, room);
  // do not cut a surrogate pair in half
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  const space = cut.lastIndexOf(' ');
  if (space >= room * 0.6) cut = cut.slice(0, space);
  return `${cut.trimEnd()}…`;
}

/**
 * Call kind, in dsh's vocabulary. `unknown` keeps the plugin's historical
 * `opencode` kind for a call whose session could not be read at all.
 */
export const KIND = {
  chat: 'interactive-chat',
  subagent: 'subagent',
  compaction: 'compaction',
  settitle: 'set-title',
  summary: 'summary',
  unknown: 'opencode',
};

/**
 * opencode runs its housekeeping calls as hidden agents. When the hook names
 * one, that is a better kind than anything the session can tell us: a `title`
 * call is a set-title call whatever session it belongs to.
 *
 * dsh's vocabulary (KIND_MAP in its gate.mjs) is call, interactive-chat,
 * subagent, judge, set-title, compaction, generate, image-gen — it has nothing
 * for opencode's session-summary call, so `summary` joins the open set of
 * kinds as its own name.
 */
export const AGENT_KIND = {
  title: KIND.settitle,
  compaction: KIND.compaction,
  summary: KIND.summary,
};

export function kindForAgent(agent) {
  return typeof agent === 'string' ? AGENT_KIND[agent] ?? null : null;
}

export function kindForSession({ parentID, compacting, known } = {}) {
  if (!known) return KIND.unknown;
  if (typeof parentID === 'string' && parentID !== '') return KIND.subagent;
  if (compacting === true) return KIND.compaction;
  return KIND.chat;
}

/**
 * Resolve `work`, but never later than `timeoutMs` and never rejected: a lookup
 * that is slow or broken yields `fallback` and the model call proceeds. The
 * `onTimeout` hook (an AbortController abort) stops the abandoned work, and the
 * guard timer is always cleared so a settled lookup leaves nothing pending.
 */
export function bounded(work, timeoutMs, fallback = undefined, onTimeout) {
  const settled = Promise.resolve(work).then(
    (value) => value,
    () => fallback,
  );
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return settled;
  let timer = null;
  // Ref'd on purpose: whoever awaits this must be woken even when the guard is
  // the only thing left on the loop (a stalled lookup in a short-lived test).
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      try {
        if (typeof onTimeout === 'function') onTimeout();
      } catch {
        // the abort itself must never be the thing that fails
      }
      resolve(fallback);
    }, timeoutMs);
  });
  return Promise.race([settled, guard]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

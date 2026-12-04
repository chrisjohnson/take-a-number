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

/** The daemon clamps `description` to the same length. */
export const DESC_MAX = 160;

/** dsh's formatter, verbatim: `kind · turn N · “title”`, clamped to 160 chars. */
export function composeDescription({ kind, turn, title } = {}) {
  const parts = [typeof kind === 'string' && kind !== '' ? kind : 'call'];
  if (Number.isInteger(turn) && turn >= 1) parts.push(`turn ${turn}`);
  if (typeof title === 'string' && title.trim() !== '') parts.push(`“${title.trim()}”`);
  const text = parts.join(' · ');
  return text.length > DESC_MAX ? `${text.slice(0, DESC_MAX - 1)}…` : text;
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
 * opencode titles a session `New session - <ISO timestamp>` until its title
 * model has run; that placeholder is noise on a card, so it counts as "no
 * title yet" and the call keeps the generic description.
 */
const PLACEHOLDER_TITLE = /^new session\b/i;

export function cleanTitle(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || PLACEHOLDER_TITLE.test(trimmed)) return null;
  return trimmed;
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
  unknown: 'opencode',
};

/**
 * opencode runs its housekeeping calls as hidden agents. When the hook names
 * one, that is a better kind than anything the session can tell us: a `title`
 * call is a set-title call whatever session it belongs to.
 */
export const AGENT_KIND = {
  title: KIND.settitle,
  compaction: KIND.compaction,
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
 * `onTimeout` hook (an AbortController abort) stops the abandoned work.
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

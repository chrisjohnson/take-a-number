// Queue configuration: parse, validate, normalise, serialise. Pure (no I/O, no
// process state) so every rule is unit-testable and the daemon entrypoint stays
// thin. File I/O lives in `readConfigFile`, the one function here that touches disk.
//
// The shape (see docs/configuration.md):
//
//   {
//     "queues": [ { "id": "gpu-0", "limit": 1, "models": ["llama-3-8b", "qwen-*"] } ],
//     "routers": [ { "id": "smart-router", "models": ["llama-3-8b"],
//                    "policy": { "type": "alternate", "ttlMinutes": 30 } } ],
//     "unmapped": "unlimited" | "reject",
//     "queueLimit": 1000
//   }
//
// A queue's `limit` is its concurrency (how many calls may hold a lease at once);
// `"unlimited": true` (or `"limit": null`) removes the cap while keeping the queue
// visible on the dashboard. `models` are exact names, or names with `*` wildcards.
//
// A `routers` entry names a model alias the daemon resolves to one of its
// candidate `models` before admission (see docs/configuration.md). This file only
// parses and validates the block; the routing decision itself lives elsewhere.

import { readFileSync, existsSync } from 'node:fs';

export const DEFAULT_CONFIG = Object.freeze({ queues: [], unmapped: 'unlimited', queueLimit: 1000, routers: [] });

const KNOWN_TOP_LEVEL = new Set(['queues', 'unmapped', 'queueLimit', 'routers']);
const KNOWN_QUEUE_KEYS = new Set(['id', 'limit', 'unlimited', 'models', 'title']);
const KNOWN_ROUTER_KEYS = new Set(['id', 'models', 'policy']);
const KNOWN_POLICY_KEYS = new Set(['type', 'ttlMinutes', 'ttlPerModel']);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

// Same wildcard semantics as the queue matcher in queues.js, kept local so this
// module stays dependency-free: a router candidate "maps to a queue" when any
// queue lists it exactly or under a `*` pattern.
function modelMatches(pattern, name) {
  if (pattern === name) return true;
  if (!pattern.includes('*')) return false;
  const body = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`).test(name);
}

function clonePolicy(policy) {
  return {
    type: policy.type,
    ttlMinutes: policy.ttlMinutes,
    ...(policy.ttlPerModel ? { ttlPerModel: { ...policy.ttlPerModel } } : {}),
  };
}

/**
 * Validate and normalise the `routers` block. `queueEntries` is the queue
 * definitions (`[{ id, models }]`, raw model lists including `*` patterns) the
 * routers are checked against: a router id must not be a model any queue serves,
 * and a candidate that maps to no queue is a warning (the call would pass
 * through unmapped), not an error.
 *
 * @param {unknown} rawRouters
 * @param {Array<{id:string, models:string[]}>} [queueEntries]
 * @returns {{ routers: Array<{id:string, models:string[], policy:{type:string, ttlMinutes:number, ttlPerModel?:Record<string,number>}}>, warnings: string[] }}
 */
export function normalizeRouters(rawRouters, queueEntries = []) {
  const warnings = [];
  if (rawRouters === undefined) return { routers: [], warnings };
  if (!Array.isArray(rawRouters)) throw new ConfigError('"routers" must be an array');

  const seenIds = new Set();
  const routers = rawRouters.map((entry, index) => {
    const where = `routers[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new ConfigError(`${where} must be an object`);
    if (typeof entry.id !== 'string' || entry.id.trim() === '') throw new ConfigError(`${where} needs a non-empty string "id"`);
    const id = entry.id;
    if (seenIds.has(id)) throw new ConfigError(`duplicate router id "${id}"`);
    seenIds.add(id);
    for (const key of Object.keys(entry)) {
      if (!KNOWN_ROUTER_KEYS.has(key)) warnings.push(`router "${id}": unknown key "${key}" (ignored)`);
    }
    for (const queue of queueEntries) {
      if ((queue.models ?? []).includes(id)) {
        throw new ConfigError(`router id "${id}" is listed under queue "${queue.id}"'s models (a router id must not be a model any queue serves)`);
      }
    }

    const models = entry.models;
    if (!Array.isArray(models) || models.length === 0 || models.some((m) => typeof m !== 'string' || m === '')) {
      throw new ConfigError(`router "${id}": "models" must be a non-empty array of non-empty strings`);
    }
    for (const model of models) {
      if (!queueEntries.some((queue) => (queue.models ?? []).some((pattern) => modelMatches(pattern, model)))) {
        warnings.push(`router "${id}": candidate model "${model}" is served by no queue`);
      }
    }

    const rawPolicy = entry.policy ?? {};
    if (rawPolicy === null || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) throw new ConfigError(`router "${id}": "policy" must be an object`);
    for (const key of Object.keys(rawPolicy)) {
      if (!KNOWN_POLICY_KEYS.has(key)) warnings.push(`router "${id}": unknown policy key "${key}" (ignored)`);
    }
    const type = rawPolicy.type ?? 'fixed';
    if (type !== 'fixed' && type !== 'alternate') {
      throw new ConfigError(`router "${id}": "policy.type" must be "fixed" or "alternate", got ${JSON.stringify(rawPolicy.type)}`);
    }
    // ttlMinutes is the session-affinity window: optional, and only meaningful
    // for "alternate" (a "fixed" router always picks its first candidate). When
    // given it must be a positive number; omitted means 0 — no affinity.
    const ttlMinutes = rawPolicy.ttlMinutes ?? 0;
    if (rawPolicy.ttlMinutes !== undefined && (typeof ttlMinutes !== 'number' || !Number.isFinite(ttlMinutes) || ttlMinutes <= 0)) {
      throw new ConfigError(`router "${id}": "policy.ttlMinutes" must be a number > 0, got ${JSON.stringify(rawPolicy.ttlMinutes)}`);
    }
    const policy = { type, ttlMinutes };
    if (rawPolicy.ttlPerModel !== undefined) {
      const perModel = rawPolicy.ttlPerModel;
      if (perModel === null || typeof perModel !== 'object' || Array.isArray(perModel)) throw new ConfigError(`router "${id}": "policy.ttlPerModel" must be an object`);
      for (const [model, ttl] of Object.entries(perModel)) {
        if (!models.includes(model)) throw new ConfigError(`router "${id}": "policy.ttlPerModel" key "${model}" is not one of the router's models`);
        if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
          throw new ConfigError(`router "${id}": "policy.ttlPerModel.${model}" must be a number > 0, got ${JSON.stringify(ttl)}`);
        }
      }
      if (Object.keys(perModel).length > 0) policy.ttlPerModel = { ...perModel };
    }
    return { id, models: [...models], policy };
  });

  return { routers, warnings };
}

/**
 * Validate and normalise a parsed config object.
 *
 * Throws ConfigError on anything that would make the daemon behave differently
 * from what the file says (a duplicate queue id, a model claimed by two queues, a
 * limit of 0). Returns `{ config, warnings }`; warnings are non-fatal oddities
 * such as an unknown key (usually a typo).
 *
 * @param {unknown} raw
 * @returns {{ config: { queues: Array<{id:string, limit:number, models:string[]}>, unmapped:string, queueLimit:number, routers: Array<object> }, warnings: string[] }}
 */
export function normalizeConfig(raw) {
  const warnings = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('config must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_TOP_LEVEL.has(key)) warnings.push(`unknown config key "${key}" (ignored)`);
  }

  const rawQueues = raw.queues ?? [];
  if (!Array.isArray(rawQueues)) throw new ConfigError('"queues" must be an array');

  const seenIds = new Set();
  const modelOwner = new Map();
  const queues = rawQueues.map((entry, index) => {
    const where = `queues[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new ConfigError(`${where} must be an object`);
    if (typeof entry.id !== 'string' || entry.id.trim() === '') throw new ConfigError(`${where} needs a non-empty string "id"`);
    const id = entry.id;
    if (seenIds.has(id)) throw new ConfigError(`duplicate queue id "${id}"`);
    seenIds.add(id);
    for (const key of Object.keys(entry)) {
      if (!KNOWN_QUEUE_KEYS.has(key)) warnings.push(`queue "${id}": unknown key "${key}" (ignored)`);
    }

    let limit;
    if (entry.unlimited === true || entry.limit === null) {
      limit = Infinity;
    } else if (entry.limit === undefined) {
      limit = 1;
    } else if (Number.isInteger(entry.limit) && entry.limit >= 1) {
      limit = entry.limit;
    } else {
      throw new ConfigError(`queue "${id}": "limit" must be an integer >= 1 (or null / "unlimited": true), got ${JSON.stringify(entry.limit)}`);
    }

    const models = entry.models ?? [];
    if (!Array.isArray(models) || models.some((m) => typeof m !== 'string' || m === '')) {
      throw new ConfigError(`queue "${id}": "models" must be an array of non-empty strings`);
    }
    for (const model of models) {
      const owner = modelOwner.get(model);
      if (owner !== undefined && owner !== id) throw new ConfigError(`model "${model}" is listed under both "${owner}" and "${id}"`);
      modelOwner.set(model, id);
    }
    if (entry.title !== undefined && typeof entry.title !== 'string') throw new ConfigError(`queue "${id}": "title" must be a string`);
    const title = typeof entry.title === 'string' && entry.title.trim() !== '' ? entry.title.trim() : undefined;
    return { id, limit, models: [...new Set(models)], ...(title !== undefined ? { title } : {}) };
  });

  let unmapped = 'unlimited';
  if (raw.unmapped !== undefined) {
    if (raw.unmapped !== 'unlimited' && raw.unmapped !== 'reject') {
      throw new ConfigError(`"unmapped" must be "unlimited" or "reject", got ${JSON.stringify(raw.unmapped)}`);
    }
    unmapped = raw.unmapped;
  }

  let queueLimit = DEFAULT_CONFIG.queueLimit;
  if (raw.queueLimit !== undefined) {
    if (!Number.isInteger(raw.queueLimit) || raw.queueLimit < 1) {
      throw new ConfigError(`"queueLimit" must be an integer >= 1, got ${JSON.stringify(raw.queueLimit)}`);
    }
    queueLimit = raw.queueLimit;
  }

  // Routers are validated against the queue definitions above (a router id must
  // not be a model any queue serves; candidates are matched the same way).
  const { routers, warnings: routerWarnings } = normalizeRouters(
    raw.routers,
    queues.map((queue) => ({ id: queue.id, models: queue.models })),
  );
  warnings.push(...routerWarnings);

  return { config: { queues, unmapped, queueLimit, routers }, warnings };
}

/** Parse config JSON text. */
export function parseConfig(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`not valid JSON: ${error.message}`);
  }
  return normalizeConfig(raw);
}

/**
 * Read a config file. A missing file is not an error (the daemon starts with no
 * queues, so every call passes through ungated); an unreadable or invalid one is,
 * and the message names the path.
 *
 * @returns {{ config: object, warnings: string[], found: boolean }}
 */
export function readConfigFile(path) {
  if (!existsSync(path)) return { config: { ...DEFAULT_CONFIG, queues: [] }, warnings: [], found: false };
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(`${path}: ${error.message}`);
  }
  try {
    return { ...parseConfig(text), found: true };
  } catch (error) {
    if (error instanceof ConfigError) throw new ConfigError(`${path}: ${error.message}`);
    throw error;
  }
}

/** Stable on-disk form: `Infinity` limits are written as `"unlimited": true`. */
export function serializeConfig(config) {
  return JSON.stringify(
    {
      queues: config.queues.map((entry) => {
        const { limit, ...rest } = entry;
        return limit === Infinity ? { ...rest, unlimited: true } : { ...rest, limit };
      }),
      routers: (config.routers ?? []).map((router) => ({ id: router.id, models: [...router.models], policy: clonePolicy(router.policy) })),
      unmapped: config.unmapped,
      queueLimit: config.queueLimit,
    },
    null,
    2,
  ) + '\n';
}

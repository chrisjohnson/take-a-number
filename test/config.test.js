import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ConfigError, normalizeConfig, normalizeRouters, parseConfig, readConfigFile, serializeConfig } from '../daemon/lib/config.js';
import { Queues } from '../daemon/lib/queues.js';

const MAIN = fileURLToPath(new URL('../daemon/main.js', import.meta.url));

test('a minimal config gets defaults: limit 1, unmapped unlimited, queueLimit 1000, no routers', () => {
  const { config, warnings } = normalizeConfig({ queues: [{ id: 'gpu-0' }] });
  assert.deepEqual(config, { queues: [{ id: 'gpu-0', limit: 1, models: [] }], unmapped: 'unlimited', queueLimit: 1000, routers: [] });
  assert.deepEqual(warnings, []);
});

test('an empty object is a valid config with no queues', () => {
  assert.deepEqual(normalizeConfig({}).config.queues, []);
});

test('limit accepts a positive integer, null and unlimited:true', () => {
  const { config } = normalizeConfig({
    queues: [{ id: 'a', limit: 3 }, { id: 'b', limit: null }, { id: 'c', unlimited: true }],
  });
  assert.deepEqual(config.queues.map((q) => q.limit), [3, Infinity, Infinity]);
});

for (const [name, raw, pattern] of [
  ['non-object config', [], /must be a JSON object/],
  ['queues not an array', { queues: {} }, /"queues" must be an array/],
  ['queue without id', { queues: [{ limit: 1 }] }, /non-empty string "id"/],
  ['duplicate queue id', { queues: [{ id: 'a' }, { id: 'a' }] }, /duplicate queue id "a"/],
  ['limit 0', { queues: [{ id: 'a', limit: 0 }] }, /"limit" must be an integer >= 1/],
  ['fractional limit', { queues: [{ id: 'a', limit: 1.5 }] }, /"limit" must be an integer >= 1/],
  ['string limit', { queues: [{ id: 'a', limit: '2' }] }, /"limit" must be an integer >= 1/],
  ['models not strings', { queues: [{ id: 'a', models: [1] }] }, /"models" must be an array of non-empty strings/],
  ['model in two queues', { queues: [{ id: 'a', models: ['m'] }, { id: 'b', models: ['m'] }] }, /"m" is listed under both "a" and "b"/],
  ['bad unmapped', { unmapped: 'maybe' }, /"unmapped" must be/],
  ['bad queueLimit', { queueLimit: 0 }, /"queueLimit" must be an integer >= 1/],
]) {
  test(`rejects ${name}`, () => {
    assert.throws(() => normalizeConfig(raw), (error) => error instanceof ConfigError && pattern.test(error.message));
  });
}

test('unknown keys are warnings, not errors', () => {
  const { warnings } = normalizeConfig({ queus: [], queues: [{ id: 'a', modles: [] }] });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /unknown config key "queus"/);
  assert.match(warnings[1], /queue "a": unknown key "modles"/);
});

// --- routers ------------------------------------------------------------------------

test('routers normalize with defaults: policy type fixed, ttlMinutes 0 (no affinity)', () => {
  const { config, warnings } = normalizeConfig({
    queues: [{ id: 'a', models: ['m1', 'm2'] }],
    routers: [{ id: 'smart-router', models: ['m1', 'm2'] }],
  });
  assert.deepEqual(config.routers, [{ id: 'smart-router', models: ['m1', 'm2'], policy: { type: 'fixed', ttlMinutes: 0 } }]);
  assert.deepEqual(warnings, []);
});

test('a full router definition round-trips through serializeConfig', () => {
  const { config } = normalizeConfig({
    queues: [{ id: 'a', models: ['m1', 'm2'] }],
    routers: [{ id: 'smart-router', models: ['m1', 'm2'], policy: { type: 'alternate', ttlMinutes: 30, ttlPerModel: { m2: 45 } } }],
  });
  const text = serializeConfig(config);
  assert.deepEqual(parseConfig(text).config, config);
});

for (const [name, raw, pattern] of [
  ['routers not an array', { routers: {} }, /"routers" must be an array/],
  ['router without id', { routers: [{ models: ['m'] }] }, /non-empty string "id"/],
  ['duplicate router id', { routers: [{ id: 'r', models: ['m'] }, { id: 'r', models: ['m'] }] }, /duplicate router id "r"/],
  ['router id also a queue model', { queues: [{ id: 'a', models: ['m'] }], routers: [{ id: 'm', models: ['m'] }] }, /router id "m" is listed under queue "a"/],
  ['router with no candidates', { routers: [{ id: 'r', models: [] }] }, /"models" must be a non-empty array/],
  ['router candidates not strings', { routers: [{ id: 'r', models: ['m', 3] }] }, /"models" must be a non-empty array/],
  ['bad policy type', { routers: [{ id: 'r', models: ['m'], policy: { type: 'round-robin' } }] }, /"policy.type" must be "fixed" or "alternate"/],
  ['ttlMinutes 0', { routers: [{ id: 'r', models: ['m'], policy: { ttlMinutes: 0 } }] }, /"policy.ttlMinutes" must be a number > 0/],
  ['ttlMinutes negative', { routers: [{ id: 'r', models: ['m'], policy: { ttlMinutes: -5 } }] }, /"policy.ttlMinutes" must be a number > 0/],
  ['ttlPerModel key not a candidate', { routers: [{ id: 'r', models: ['m'], policy: { ttlPerModel: { other: 5 } } }] }, /"policy.ttlPerModel" key "other"/],
  ['ttlPerModel value not positive', { routers: [{ id: 'r', models: ['m'], policy: { ttlPerModel: { m: 0 } } }] }, /"policy.ttlPerModel.m" must be a number > 0/],
]) {
  test(`rejects ${name}`, () => {
    assert.throws(() => normalizeConfig(raw), (error) => error instanceof ConfigError && pattern.test(error.message));
  });
}

test('router unknown keys and unmapped candidates are warnings, not errors', () => {
  const { routers, warnings } = normalizeRouters(
    [{ id: 'r', models: ['m1', 'ghost'], policy: { type: 'alternate', ttlMinutes: 5 }, mode: 'turbo' }],
    [{ id: 'a', models: ['m1', 'qwen-*'] }],
  );
  assert.equal(routers.length, 1);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /unknown key "mode"/);
  assert.match(warnings[1], /candidate model "ghost" is served by no queue/);
});

test('a candidate matching a queue wildcard maps to that queue (no warning)', () => {
  const { warnings } = normalizeRouters([{ id: 'r', models: ['qwen-72b'] }], [{ id: 'a', models: ['qwen-*'] }]);
  assert.deepEqual(warnings, []);
});

test('parseConfig reports invalid JSON as a ConfigError', () => {
  assert.throws(() => parseConfig('{nope'), (error) => error instanceof ConfigError && /not valid JSON/.test(error.message));
});

test('readConfigFile: a missing file means no queues; a bad file names its path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tan-config-'));
  try {
    const missing = readConfigFile(join(dir, 'absent.json'));
    assert.equal(missing.found, false);
    assert.deepEqual(missing.config.queues, []);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"queues":[{"id":"a","limit":0}]}');
    assert.throws(() => readConfigFile(bad), (error) => error.message.startsWith(bad) && /limit/.test(error.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serializeConfig round-trips, writing Infinity as unlimited:true', () => {
  const original = {
    queues: [{ id: 'a', limit: 2, models: ['x'] }, { id: 'b', limit: Infinity, models: ['y-*'] }],
    routers: [],
    unmapped: 'reject',
    queueLimit: 50,
  };
  const text = serializeConfig(original);
  assert.match(text, /"unlimited": true/);
  assert.deepEqual(parseConfig(text).config, original);
});

test('daemon --check validates a config and exits non-zero on a bad one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tan-check-'));
  try {
    const good = join(dir, 'good.json');
    const bad = join(dir, 'bad.json');
    writeFileSync(good, JSON.stringify({ queues: [{ id: 'a', limit: 2, models: ['m'] }] }));
    writeFileSync(bad, JSON.stringify({ queues: [{ id: 'a', limit: -1 }] }));
    const ok = spawnSync(process.execPath, [MAIN, '--check', '--config', good], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /ok \(1 queue\)/);
    const fail = spawnSync(process.execPath, [MAIN, '--check', '--config', bad], { encoding: 'utf8' });
    assert.equal(fail.status, 2);
    assert.match(fail.stderr, /invalid config/);
    // env var is honoured like the flag
    const viaEnv = spawnSync(process.execPath, [MAIN, '--check'], { encoding: 'utf8', env: { ...process.env, TAN_CONFIG: good } });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon --check validates routers too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tan-check-router-'));
  try {
    const good = join(dir, 'good.json');
    const bad = join(dir, 'bad.json');
    writeFileSync(good, JSON.stringify({
      queues: [{ id: 'a', limit: 1, models: ['m1', 'm2'] }],
      routers: [{ id: 'smart-router', models: ['m1', 'm2'], policy: { type: 'alternate', ttlMinutes: 30 } }],
    }));
    writeFileSync(bad, JSON.stringify({
      queues: [{ id: 'a', limit: 1, models: ['m1', 'smart-router'] }],
      routers: [{ id: 'smart-router', models: ['m1'] }],
    }));
    const ok = spawnSync(process.execPath, [MAIN, '--check', '--config', good], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /1 router/);
    const fail = spawnSync(process.execPath, [MAIN, '--check', '--config', bad], { encoding: 'utf8' });
    assert.equal(fail.status, 2);
    assert.match(fail.stderr, /router id "smart-router" is listed under queue "a"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- wildcard model matching -------------------------------------------------------

test('wildcard model entries route to their queue; exact names win; first pattern wins', () => {
  const queues = new Queues({
    queues: [
      { id: 'big', limit: 1, models: ['qwen-*', 'llama-3-70b'] },
      { id: 'small', limit: 2, models: ['qwen-0.5b', '*-mini', 'qwen-*-mini'] },
    ],
  });
  assert.equal(queues.queueFor('qwen-72b'), 'big');
  assert.equal(queues.queueFor('qwen-0.5b'), 'small'); // exact beats the `qwen-*` pattern
  assert.equal(queues.queueFor('phi-mini'), 'small');
  assert.equal(queues.queueFor('qwen-7b-mini'), 'big'); // both patterns match; config order decides
  assert.equal(queues.queueFor('mistral'), null);
  assert.equal(queues.queueFor(undefined, 'qwen-14b'), 'big'); // provider fallback goes through the same lookup
});

test('wildcard patterns treat every other character literally', () => {
  const queues = new Queues({ queues: [{ id: 'q', limit: 1, models: ['gpt-4.1*', 'a+b'] }] });
  assert.equal(queues.queueFor('gpt-4.1-mini'), 'q');
  assert.equal(queues.queueFor('gpt-4x1'), null); // `.` is not a regex wildcard
  assert.equal(queues.queueFor('a+b'), 'q');
  assert.equal(queues.queueFor('aab'), null);
});

test('a limits-only reconfigure keeps the models each queue already serves', () => {
  const queues = new Queues({ queues: [{ id: 'a', limit: 1, models: ['m1', 'p-*'] }, { id: 'b', limit: 1, models: ['m2'] }] });
  queues.configure([{ id: 'a', limit: 4 }, { id: 'b', limit: Infinity }]);
  assert.equal(queues.queueFor('m1'), 'a');
  assert.equal(queues.queueFor('p-x'), 'a');
  assert.equal(queues.queueFor('m2'), 'b');
  // ...while an explicit list replaces them
  queues.configure([{ id: 'a', limit: 4, models: ['only'] }, { id: 'b', limit: 1 }]);
  assert.equal(queues.queueFor('m1'), null);
  assert.equal(queues.queueFor('only'), 'a');
});

test('a queue title is a display name: kept by a limits-only reconfigure, cleared by an empty one, echoed in the snapshot', () => {
  const queues = new Queues({ queues: [{ id: 'a', limit: 1, models: ['m1'], title: 'a - default [X]' }] });
  assert.equal(queues.snapshot().queues.find((p) => p.id === 'a').title, 'a - default [X]');
  queues.configure([{ id: 'a', limit: 2 }]);
  assert.equal(queues.snapshot().queues.find((p) => p.id === 'a').title, 'a - default [X]');
  queues.configure([{ id: 'a', limit: 2, title: '' }]);
  assert.equal(queues.snapshot().queues.find((p) => p.id === 'a').title, null);
});

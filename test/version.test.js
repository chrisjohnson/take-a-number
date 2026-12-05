import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { VERSION } from '../client/index.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the daemon reports the package.json version, not a hardcoded one', () => {
  const out = execFileSync(process.execPath, [new URL('../daemon/main.js', import.meta.url).pathname, '--version'], { encoding: 'utf8' });
  assert.equal(out.trim(), pkg.version);
});

test('the client identifies itself with the package.json version', () => {
  assert.equal(VERSION, pkg.version);
});

test('the client survives being vendored without a package.json beside it', async () => {
  const { mkdtempSync, mkdirSync, copyFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'tan-vendored-'));
  try {
    mkdirSync(join(dir, 'client'));
    copyFileSync(new URL('../client/index.mjs', import.meta.url), join(dir, 'client', 'index.mjs'));
    const out = execFileSync(process.execPath, ['-e', `import('${join(dir, 'client', 'index.mjs')}').then((m) => console.log(m.VERSION))`], { encoding: 'utf8' });
    assert.equal(out.trim(), 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

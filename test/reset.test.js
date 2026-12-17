import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A client that resets its connection must not take the daemon down (it used to: an unhandled ECONNRESET 'error').
test('daemon survives a connection reset on its TCP listener', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tan-reset-'));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ queues: [{ id: 'q', limit: 1, models: ['m'] }] }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const daemon = spawn(process.execPath, [join(import.meta.dirname, '..', 'daemon', 'main.js'), '--tcp', `127.0.0.1:${port}`,
    '--sock', join(dir, 'tan.sock'), '--config', config, '--audit', join(dir, 'audit')], { stdio: ['ignore', 'ignore', 'pipe'] });
  let exited = false;
  daemon.on('exit', () => { exited = true; });
  try {
    for (let i = 0; i < 100; i++) {
      const ok = await new Promise((resolve) => { const s = connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });
      if (ok) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    // 1. reset mid-request, 2. reset before sending anything, 3. reset after the daemon has answered
    await new Promise((resolve) => { const s = connect(port, '127.0.0.1', () => { s.write('GET /api/status HTTP/1.1\r\nHost: x\r\n'); s.resetAndDestroy(); resolve(); }); s.on('error', resolve); });
    await new Promise((resolve) => { const s = connect(port, '127.0.0.1', () => { s.resetAndDestroy(); resolve(); }); s.on('error', resolve); });
    await new Promise((resolve) => { const s = connect(port, '127.0.0.1', () => s.write('GET /api/status HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')); s.once('data', () => { s.resetAndDestroy(); resolve(); }); s.on('error', resolve); });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(exited, false, 'daemon exited after a connection reset');
    const body = await new Promise((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => s.write('GET /api/status HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let data = ''; s.on('data', (c) => { data += c; }); s.on('end', () => resolve(data)); s.on('error', reject);
    });
    assert.match(body, /200 OK/);
  } finally {
    daemon.kill('SIGKILL');
  }
});

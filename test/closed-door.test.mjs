// A Sphere is a closed space (#193): what answers without a key says nothing about it. /healthz
// says only that the relay is up; the code and the API docs aren't served (they're on GitHub);
// robots.txt and an X-Robots-Tag on every answer keep it out of search engines. A member's token
// still learns the version, store and sealing, from /api/info. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'join-key-closed-door-0123456789';
const ADMIN = 'admin-key-closed-door-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// a free port, never the demo's or an installed console's
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p >= 4848 && p <= 4851 ? freePort() : p)); });
});

describe('what a Sphere says without a key', () => {
  let relay, base, dir;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obysphere-closed-'));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    relay = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', dir, '--name', 'Closed Sphere'], {
      env: { ...process.env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '1', SPHERE_STORE: 'fs' },
      stdio: 'ignore',
    });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/healthz')).ok) return; } catch {}
      await sleep(100);
    }
    throw new Error('the relay did not start');
  });
  after(async () => {
    // the relay gone first, so its last writes don't race the folder's removal
    if (relay && relay.exitCode === null && relay.signalCode === null) { const gone = new Promise((r) => relay.once('exit', r)); relay.kill(); await gone; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  test('/healthz says only that the relay is up', async () => {
    const r = await fetch(base + '/healthz');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true }, 'no version, store, sealing or pause');
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  });

  test('no code or docs from the relay: they are on GitHub', async () => {
    for (const p of ['/rep.mjs', '/api.md']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 404, p);
      assert.match(r.headers.get('content-type') || '', /application\/json/, `${p} isn't served`);
      assert.doesNotMatch(await r.text(), /import |# Obysphere|Obysphere API/, p);
    }
  });

  test('an unknown address: a browser goes to the front door, anything else gets a 404 (#193 step 7)', async () => {
    for (const p of ['/admin', '/settings', '/index.htm', '/a/b?c=d']) {
      const browser = await fetch(base + p, { headers: { accept: 'text/html,application/xhtml+xml' }, redirect: 'manual' });
      assert.equal(browser.status, 302, p);
      assert.equal(browser.headers.get('location'), '/', p);
      const other = await fetch(base + p);
      assert.equal(other.status, 404, p);
      assert.deepEqual(await other.json(), { error: 'Not found.', code: 'not_found' });
    }
    // the API keeps its own answers
    assert.equal((await fetch(base + '/api/agents', { headers: { accept: 'text/html' } })).status, 401);
  });

  test('no search engine lists it, nor anything it answers', async () => {
    const robots = await fetch(base + '/robots.txt');
    assert.equal(robots.status, 200);
    assert.equal(await robots.text(), 'User-agent: *\nDisallow: /\n');
    for (const p of ['/', '/favicon.svg', '/api/info', '/nothing-here']) {
      const r = await fetch(base + p);
      await r.body?.cancel();
      assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow', p);
    }
  });

  test('a member still learns the version, store and sealing, with its own token', async () => {
    const j = await (await fetch(base + '/api/join', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sphere-key': KEY }, body: JSON.stringify({ name: 'alice', owner: 'Alice Test' }) })).json();
    assert.match(j.token, /^tok_/);
    const info = await (await fetch(base + '/api/info', { headers: { authorization: `Bearer ${j.token}` } })).json();
    assert.match(info.sphere.version, /^obysphere\/\d/);
    assert.equal(info.sphere.store, 'fs');
    assert.equal(info.sphere.policy.sealed, true);
  });
});

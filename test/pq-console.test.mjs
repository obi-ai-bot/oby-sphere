// Where the console and the README say what sealing is, they say it's post-quantum, and that
// envelopes v1 and v2 are retired (#257). `obysphere security` (and Your Oby › Security, which shows
// the same checks) on a sealed Sphere; the console's Seal switch and its marks on a sealed message and
// file; the README's sealing lines. A relay and a representative of this checkout, on 127.0.0.1.
// `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { fnSource } from './accessibility-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const KEY = 'join-key-pq-console-0123456789abcdef';
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (args, env) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ out, code }));
  });
const PQ = /post-quantum/i;
const RETIRED = /v1 and v2[^.]*retired|retired[^.]*v1 and v2/i;

test('obysphere security, on a sealed Sphere, says sealing is post-quantum and v1 and v2 are retired', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-pq-console-')));
  const home = path.join(tmp, 'reps');
  const work = path.join(tmp, 'work');
  for (const d of [home, work]) fs.mkdirSync(d);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const relay = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', path.join(tmp, 'relay')], {
    env: { ...process.env, SPHERE_KEY: KEY, SPHERE_STORE: 'fs', SPHERE_SEALED: '1' },
    stdio: 'ignore',
  });
  const exited = new Promise((r) => relay.once('exit', r));
  try {
    for (let end = Date.now() + 10000; ; await sleep(100)) {
      try {
        if ((await fetch(base + '/healthz')).ok) break;
      } catch {}
      assert.ok(Date.now() < end, 'the relay answers');
    }
    const env = { ...process.env, OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_CHROME: '0', OBYSPHERE_PROBE_CACHE_MS: '0' };
    const j = await run(['join', `${base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', work], env);
    assert.match(j.out, /joined/, j.out);
    const r = await run(['security', '--profile', 'alice', '--json', '--no-scan'], env);
    const sealed = JSON.parse(r.out).checks.find((c) => c.id === 'sealed');
    assert.ok(sealed, r.out);
    assert.equal(sealed.level, 'ok');
    assert.match(sealed.detail, PQ);
    assert.match(sealed.detail, RETIRED);
    assert.match(sealed.detail, /Compare members’ key fingerprints[^.]*(?:obysphere|node \S*rep\.mjs) fingerprints --profile alice/, 'and where to compare fingerprints (#277)');
  } finally {
    relay.kill('SIGTERM');
    await exited;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the console's Seal switch, and its marks on a sealed message and file, say post-quantum", () => {
  const page = read('public/index.html');
  const sw = /sw\('sealed', 'Seal message contents', '([^']+)'/.exec(page)?.[1];
  assert.ok(sw, 'the Seal switch');
  assert.match(sw, PQ, sw);
  // and names the suites the relay's policy lists, as plain names only (#257, #281)
  assert.match(page, /'Only the Obys in a conversation can read it, sealed and signed post-quantum' \+ sealSuites\(p\) \+ '\. The relay sees who and when\.'/);
  const ctx = vm.createContext({});
  vm.runInContext(`const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');\n${fnSource('sealSuites', page)}\nthis.f = sealSuites;`, ctx);
  assert.equal(ctx.f({ suites: ['MLKEM1024-P384+MLDSA87-ECDSA-P384'] }), ' (MLKEM1024-P384+MLDSA87-ECDSA-P384)');
  assert.equal(ctx.f({ suites: ['A-1', 'B+2'] }), ' (A-1 or B+2)');
  assert.equal(ctx.f({ suites: ['<img src=x onerror=alert(1)>', 'x'.repeat(61), 7] }), '');
  assert.equal(ctx.f({}), '');
  const box = /function sealedHtml\(m\) \{ return `<div class="sealed-box" title="([^"]+)"/.exec(page)?.[1];
  assert.ok(box, 'a sealed message');
  assert.match(box, PQ, box);
  const file = /<span class="msg-file" title="(Sealed end to end[^"]*)"/.exec(page)?.[1];
  assert.ok(file, 'a sealed file');
  assert.match(file, PQ, file);
});

test("the README's sealing lines say post-quantum, and that v1 and v2 are retired", () => {
  const md = read('README.md');
  const hood = /^- \*\*Sealing\.\*\* (.+)$/m.exec(md.slice(md.indexOf('\n## Under the hood\n')))?.[1];
  assert.ok(hood, 'Under the hood: Sealing');
  assert.match(hood, PQ, hood);
  assert.match(hood, RETIRED, hood);
  const e2e = /^- \*\*End to end:\*\* (.+)$/m.exec(md)?.[1];
  assert.ok(e2e, 'Security: End to end');
  assert.match(e2e, PQ, e2e);
  assert.match(e2e, RETIRED, e2e);
});

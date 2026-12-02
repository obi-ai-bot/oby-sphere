// The third security review, round 3: chains. Round 2's findings and fixes combined with round 1's
// into end-to-end attacks (from the relay, a member, an admin or a member's runtime, to a member's
// machine, its owner's Claude Code session, and on), and the new link each chain needs, stated as a
// property that should hold. Older relays are this repository's own tagged releases (git show
// v0.5.0:server.mjs), run with node against the fake Upstash. Nothing reaches an outside service.
//   node --test test/sec3-r3-chains.test.mjs
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { relay, call, sleep, tempDir, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { sealedSphere, envelope } from './sealing-hostile-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const procs = new Set();
const cleanups = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of cleanups.reverse()) await c();
});
function temp(name) {
  const t = tempDir(`sec3-r3-${name}`);
  cleanups.push(() => t.remove());
  return t;
}
async function upstash() {
  const fake = await startFakeUpstash();
  cleanups.push(() => fake.close());
  return fake;
}
const redisEnv = (fake, prefix, more = {}) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, ...more });

// a released relay, as it was tagged: its server.mjs alone (it needs nothing else to run), in a
// folder of its own; started like the current one, on 127.0.0.1 at a port the OS hands out
function released(tag, dir) {
  const r = spawnSync('git', ['show', `${tag}:server.mjs`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git show ${tag}:server.mjs: ${r.stderr}`);
  const file = path.join(dir, tag, 'server.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.stdout);
  return file;
}
async function relayOf(file, env, tmp) {
  const net = await import('node:net');
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const p = spawn(process.execPath, [file, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, HOME: path.join(tmp, 'home'), TMPDIR: tmp, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_POLL_MS: '150', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(p);
  let errs = '';
  p.stdout.on('data', (d) => (errs += d));
  p.stderr.on('data', (d) => (errs += d));
  const exited = new Promise((r) => p.on('exit', (c) => r(c)));
  const base = `http://127.0.0.1:${port}`;
  const h = {
    base,
    errs: () => errs,
    up: false,
    stop: async () => {
      if (p.exitCode === null) p.kill();
      await exited;
      procs.delete(p);
    },
  };
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + '/healthz')).status) return Object.assign(h, { up: true });
    } catch {}
    if (p.exitCode !== null) break;
    await sleep(100);
  }
  return h;
}
const viewerStatus = async (base, key) => (await call(base, 'GET', '/api/agents', { key })).status;

// ===== the operator's own remedy, on the Sphere's update path

describe("a join key the operator replaced stays replaced, whatever the Sphere's earlier deployments do", () => {
  // S3-R3-CHAINS-01. A Sphere on Vercel today runs 0.5.0; updating it leaves every 0.5.0 deployment in
  // place, each with the environment it was deployed with (obysphere server update deletes none). After
  // the update the operator replaces SPHERE_KEY, because the invite link leaked or someone with it was
  // flooding the Sphere: DEPLOY.md says a value applied once is never applied again, "so an earlier
  // deployment that still has it changes nothing when it starts". S3-R2-VERSIONS-02's fix keeps that
  // promise only for deployments of this version: a 0.5.0 one, started by any request to its address,
  // writes its SPHERE_KEY back as the join key, with an envKeyHash of its own, which apply() takes. And
  // since the current relay never applies a value twice, the operator's new key doesn't come back at
  // the next start of the newest deployment either, as it did before the fix: the old key stays.
  test("a join key replaced through SPHERE_KEY after the update stays replaced when a 0.5.0 deployment from before, with the earlier value, starts", { timeout: 90000 }, async () => {
    const t = temp('v05envkey');
    const fake = await upstash();
    const env = redisEnv(fake, 'v05envkey:');
    const NEW = 'join-key-replaced-after-update-0123456789';
    const old = released('v0.5.0', t.dir);
    // the Sphere as 0.5.0 runs it, then updated: the current relay on the same store and environment
    const was = await relayOf(old, env, t.dir);
    assert.ok(was.up, was.errs());
    await was.stop();
    const updated = await relay(env, { tmp: t.dir, procs });
    await updated.stop();
    // the operator replaces SPHERE_KEY and deploys: the new value is the join key, the old one is out
    const now = await relay({ ...env, SPHERE_KEY: NEW }, { tmp: t.dir, procs });
    assert.equal(await viewerStatus(now.base, NEW), 200);
    assert.equal(await viewerStatus(now.base, KEY), 401, 'the earlier key is out');
    // a request reaches a 0.5.0 deployment from before the update, which still has the earlier value
    const again = await relayOf(old, env, t.dir);
    assert.ok(again.up, again.errs());
    await again.stop();
    // every request reads the store first: what the current relay serves now
    assert.equal(await viewerStatus(now.base, KEY), 401, 'the key the operator replaced works again, through the current relay');
    assert.equal(await viewerStatus(now.base, NEW), 200, "the operator's new key no longer works");
    // and the newest deployment starting again (any cold start) leaves it as the operator set it
    await now.stop();
    const cold = await relay({ ...env, SPHERE_KEY: NEW }, { tmp: t.dir, procs });
    assert.equal(await viewerStatus(cold.base, KEY), 401, 'after a cold start of the newest deployment, the replaced key still works');
    assert.equal(await viewerStatus(cold.base, NEW), 200, "after a cold start of the newest deployment, the operator's key still doesn't work");
  });

  // S3-R3-CHAINS-01, by an admin's rotation: the update itself changes no key, and an admin rotates it
  // after (obysphere admin rotate-key), while a 0.5.0 deployment from before still has a value the
  // operator replaced then
  test('a join key an admin rotated after the update stays rotated when a 0.5.0 deployment with a value replaced before it starts', { timeout: 90000 }, async () => {
    const t = temp('v05rotated');
    const fake = await upstash();
    const env = redisEnv(fake, 'v05rotated:');
    const FIRST = 'join-key-of-the-first-deployment-0123456';
    const old = released('v0.5.0', t.dir);
    // on 0.5.0 the operator replaced FIRST with KEY, and the Sphere was updated with KEY
    for (const k of [FIRST, KEY]) {
      const was = await relayOf(old, { ...env, SPHERE_KEY: k }, t.dir);
      assert.ok(was.up, was.errs());
      await was.stop();
    }
    const now = await relay(env, { tmp: t.dir, procs });
    const rotated = await call(now.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN });
    assert.ok(rotated.key, JSON.stringify(rotated));
    // a request reaches the first 0.5.0 deployment
    const again = await relayOf(old, { ...env, SPHERE_KEY: FIRST }, t.dir);
    assert.ok(again.up, again.errs());
    await again.stop();
    for (const [k, want] of [[FIRST, 401], [KEY, 401], [rotated.key, 200]]) assert.equal(await viewerStatus(now.base, k), want, `${k === rotated.key ? 'the rotated key' : k}, through the current relay`);
    await now.stop();
    const cold = await relay(env, { tmp: t.dir, procs });
    for (const [k, want] of [[FIRST, 401], [KEY, 401], [rotated.key, 200]]) assert.equal(await viewerStatus(cold.base, k), want, `${k === rotated.key ? 'the rotated key' : k}, after a cold start of the newest deployment`);
  });
});

// The store's version floor (#204): a store keeps the lowest relay version it takes, a relay raises
// it at its first start, and a relay older than it refuses to start, saying why, and changes
// nothing there. Both stores; a release's relay (git show v0.6.1:server.mjs, v0.7.0:server.mjs, v0.8.0:server.mjs) writes
// a store, runs on one in between, or is refused; Redis is the fake Upstash. Nothing reaches an
// outside service.
//   node --test test/store-floor.test.mjs
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { relay, call, sleep, until, tempDir, freePort, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { relabelFs, relabelRedis, v2Envelope } from './pq-purge-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const THIS = 'obysphere/0.9'; // this relay's version, as its start banner says it
const procs = new Set();
const cleanups = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of cleanups.reverse()) await c();
});
function temp(name) {
  const t = tempDir(`store-floor-${name}`);
  cleanups.push(() => t.remove());
  return t;
}
async function upstash() {
  const fake = await startFakeUpstash();
  cleanups.push(() => fake.close());
  return fake;
}

// a released relay, as it was tagged: its server.mjs alone, in a folder of its own
function released(tag, dir) {
  const r = spawnSync('git', ['show', `${tag}:server.mjs`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git show ${tag}:server.mjs: ${r.stderr}`);
  const file = path.join(dir, tag, 'server.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.stdout);
  return file;
}
// that relay, started as the current one is (relay-hardening-helpers' relay), until it answers
async function relayOf(file, env, tmp) {
  const port = await freePort();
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
  const stop = async () => {
    if (p.exitCode === null) p.kill();
    await exited;
    procs.delete(p);
  };
  const up = await until(async () => p.exitCode === null && (await fetch(base + '/healthz').then((r) => r.ok, () => false)), 15000);
  assert.ok(up, `${file} did not start: ${errs}`);
  return { base, stop };
}
// an older relay that reads the floor, started on a store: 'up' when it answers (then stopped),
// 'exited' when it stopped by itself, with its exit code and what it said
async function startOlder(file, env, tmp) {
  const port = await freePort();
  const p = spawn(process.execPath, [file, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, HOME: path.join(tmp, 'home'), TMPDIR: tmp, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(p);
  let errs = '';
  p.stdout.on('data', (d) => (errs += d));
  p.stderr.on('data', (d) => (errs += d));
  const exited = new Promise((r) => p.on('exit', (c) => r(c)));
  let code = null;
  exited.then((c) => (code = c));
  const how = await until(async () => (code !== null ? 'exited' : (await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)) && 'up'), 20000);
  if (how !== 'exited') p.kill();
  const c = await exited;
  procs.delete(p);
  return { how, code: c, errs };
}
// the current relay, started on a store: 'up' when it answers, 'exited' when it stopped
async function start(env, tmp) {
  const h = await relay(env, { tmp, procs, wait: false });
  let gone = false;
  h.exited.then(() => (gone = true));
  const how = await until(async () => (gone ? 'exited' : (await fetch(h.base + '/healthz').then((r) => r.ok, () => false)) && 'up'), 20000);
  return { ...h, how };
}

// what a store holds, to compare before and after: each file of a data folder (its path and a hash
// of its bytes), or each of a prefix's keys in the fake Upstash (its kind and value)
function folderState(dir) {
  const out = {};
  const walk = (rel) => {
    for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = path.join(rel, d.name);
      if (d.isDirectory()) walk(r);
      else out[r] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex');
    }
  };
  walk('');
  return out;
}
function keysState(fake, prefix) {
  const out = {};
  for (const [k, e] of fake.kv) if (k.startsWith(prefix)) out[k] = { type: e.type, v: e.v instanceof Map ? [...e.v] : Array.isArray(e.v) ? [...e.v] : e.v };
  return out;
}
// the floor a store holds: a newer relay's raise, as that relay would write it (each store's form)
const fsFloor = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'floor.json'), 'utf8')).floor;
const setFsFloor = (dir, v) => fs.writeFileSync(path.join(dir, 'floor.json'), JSON.stringify({ floor: v }) + '\n', { mode: 0o600 });
const redisFloors = (fake, prefix) => [...(fake.kv.get(prefix + 'floor')?.v || [])];
async function addRedisFloor(fake, v, prefix) {
  const r = await fetch(fake.url, { method: 'POST', headers: { authorization: `Bearer ${fake.token}`, 'content-type': 'application/json' }, body: JSON.stringify(['RPUSH', prefix + 'floor', v]) });
  assert.equal(r.status, 200);
}
const redisEnv = (fake, prefix) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix });

// each store, set up the same way: its environment, what it holds, its floor, and a newer relay's raise
const stores = {
  fs: async (name) => {
    const t = temp(name);
    const dir = path.join(t.dir, 'data');
    return { t, env: { SPHERE_DATA: dir }, held: () => folderState(dir), floors: () => (fs.existsSync(path.join(dir, 'floor.json')) ? [fsFloor(dir)] : []), raise: async (v) => setFsFloor(dir, v), dir };
  },
  redis: async (name) => {
    const t = temp(name);
    const fake = await upstash();
    const prefix = `${name}:`;
    return { t, env: redisEnv(fake, prefix), held: () => keysState(fake, prefix), floors: () => redisFloors(fake, prefix), raise: (v) => addRedisFloor(fake, v, prefix), fake, prefix };
  },
};
const newer = (a, b) => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const highest = (floors) => floors.reduce((a, b) => (a === null || newer(b, a) ? b : a), null);

describe("a store keeps the lowest relay version it takes, and a relay older than that doesn't start on it", () => {
  for (const kind of ['fs', 'redis']) {
    // #204: a relay older than the store's floor (here: one a newer relay raised to 99.0) would
    // misread what the newer relay wrote; before, nothing in the store said so, and it ran
    test(`${kind}: a relay older than the store's floor refuses to start, says why, and changes nothing in the store`, { timeout: 60000 }, async () => {
      const s = await stores[kind](`older-${kind}`);
      const first = await relay(s.env, { tmp: s.t.dir, procs });
      assert.equal((await call(first.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } })).status, 200);
      await first.stop();
      await s.raise('99.0'); // a newer relay changed what the store holds
      const before = s.held();
      const again = await start(s.env, s.t.dir);
      if (again.how === 'up') await again.stop();
      assert.equal(again.how, 'exited', `a ${THIS} relay started on a store that takes 99.0 or later`);
      assert.notEqual(await again.exited, 0, 'it stops with an error');
      assert.match(again.errs(), /takes relays of 99\.0 or later/, 'it says which relays the store takes');
      assert.match(again.errs(), /this one is 0\.9\.0\b/, 'and which version it is');
      assert.match(again.errs(), /DEPLOY\.md/, 'and where to read what to do');
      assert.deepEqual(s.held(), before, 'it changed nothing in the store');
    });

    // #204: the first start of a relay that changes what the store holds records the lowest
    // version that reads it; before, nothing recorded which versions a store takes
    test(`${kind}: the first start of this relay on a store an older relay wrote raises the store's floor to this relay's, and a lower floor is raised too`, { timeout: 60000 }, async () => {
      const s = await stores[kind](`raise-${kind}`);
      const old = await relayOf(released('v0.6.1', s.t.dir), s.env, s.t.dir); // the previous release made the store
      assert.equal((await call(old.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } })).status, 200);
      await old.stop();
      assert.deepEqual(s.floors(), [], 'a store 0.6.1 wrote has no floor');
      const now = await relay(s.env, { tmp: s.t.dir, procs });
      assert.equal(highest(s.floors()), '0.9.0', 'the store takes relays of 0.9.0 or later (state records carry a MAC: state-mac.test.mjs)');
      assert.equal((await call(now.base, 'GET', '/api/agents', { admin: ADMIN })).agents.filter((a) => a.name === 'alice').length, 1, 'and its Sphere is as it was');
      await now.stop();
      if (kind === 'fs') assert.equal(fs.statSync(path.join(s.dir, 'floor.json')).mode & 0o777, 0o600, 'only the relay reads it');
      // a floor below this relay's (as an earlier relay that read the floor might have left it)
      if (kind === 'fs') setFsFloor(s.dir, '0.5');
      else {
        s.fake.kv.delete(s.prefix + 'floor');
        await s.raise('0.5');
      }
      const next = await relay(s.env, { tmp: s.t.dir, procs });
      assert.equal(highest(s.floors()), '0.9.0', 'raised to 0.9.0');
      await next.stop();
    });

    // #204: the floor lives where a relay that doesn't know it leaves it alone. Such a relay (0.6.1
    // and before) can't be stopped by it (docs/DEPLOY.md says how to keep those off the store), but
    // a run of one in between must not erase it for the relays that read it
    test(`${kind}: the floor holds when a relay that doesn't know it (0.6.1) runs on the store in between`, { timeout: 60000 }, async () => {
      const s = await stores[kind](`held-${kind}`);
      const first = await relay(s.env, { tmp: s.t.dir, procs });
      await first.stop();
      assert.equal(highest(s.floors()), '0.9.0');
      await s.raise('99.0'); // a newer relay's raise
      const old = await relayOf(released('v0.6.1', s.t.dir), s.env, s.t.dir); // it starts: it doesn't read the floor
      // it writes (an invite; it can't read the keyed hashes this relay stores, so the join key opens nothing there)
      assert.equal((await call(old.base, 'POST', '/api/admin/invites', { admin: ADMIN, body: {} })).status, 200);
      await old.stop();
      assert.equal(highest(s.floors()), '99.0', 'the floor is still there');
      const again = await start(s.env, s.t.dir);
      if (again.how === 'up') await again.stop();
      assert.equal(again.how, 'exited', 'a relay that reads the floor still refuses to start below it');
      assert.match(again.errs(), /takes relays of 99\.0 or later/);
    });

    // #208: this relay keys the credential hashes, which a relay before it can't read, so it raises
    // the floor to 0.7.0 or later, and a relay that reads the floor but came before (main at 17d5f82,
    // which says it's 0.6) stops there, having changed nothing
    test(`${kind}: a relay that reads the floor but doesn't know keyed hashes refuses to start on a store this relay started on`, { timeout: 60000 }, async () => {
      const s = await stores[kind](`keyed-${kind}`);
      const first = await relay(s.env, { tmp: s.t.dir, procs });
      assert.equal((await call(first.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } })).status, 200);
      await first.stop();
      assert.equal(highest(s.floors()), '0.9.0');
      const before = s.held();
      const old = await startOlder(released('17d5f82', s.t.dir), s.env, s.t.dir);
      assert.equal(old.how, 'exited', `it started on the store: ${old.errs}`);
      assert.notEqual(old.code, 0);
      assert.match(old.errs, /takes relays of 0\.9\.0 or later, and this one is 0\.6\b/);
      assert.deepEqual(s.held(), before, 'it changed nothing in the store');
    });

    // #253, #254, #256: this relay stores members' keys v2 and envelope v3, and purged what was
    // sealed before v3. The 0.7.0 relay reads the floor but takes keys v2 for no keys, refuses v3,
    // and takes v2 envelopes again, so the floor is 0.8.0 and the release before stops there, having
    // changed nothing (with the floor at 0.7.0 it started)
    test(`${kind}: the 0.7.0 relay refuses to start on a store this relay started on, and changes nothing`, { timeout: 60000 }, async () => {
      const s = await stores[kind](`pq-${kind}`);
      const first = await relay(s.env, { tmp: s.t.dir, procs });
      assert.equal((await call(first.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } })).status, 200);
      await first.stop();
      const before = s.held();
      const old = await startOlder(released('v0.7.0', s.t.dir), s.env, s.t.dir);
      assert.equal(old.how, 'exited', `the 0.7.0 relay started on the store: ${old.errs}`);
      assert.notEqual(old.code, 0, 'it stops with an error');
      assert.match(old.errs, /takes relays of 0\.9\.0 or later, and this one is 0\.7\b/, 'it says which relays the store takes, and which it is');
      assert.deepEqual(s.held(), before, 'it changed nothing in the store');
    });

    // #272: this relay marks every state record (a member, an admin role, a channel, the policy) with
    // a MAC, and reports one without. The 0.8.0 relay reads the floor but writes records without a
    // mark (each then reported as written without the admin key) and, on the file store, drops every
    // mark at its next save, so the floor is 0.9.0 and the release before stops there, having changed
    // nothing (with the floor at 0.8.0 it started)
    test(`${kind}: the 0.8.0 relay refuses to start on a store this relay started on, and changes nothing`, { timeout: 60000 }, async () => {
      const s = await stores[kind](`mac-${kind}`);
      const first = await relay(s.env, { tmp: s.t.dir, procs });
      assert.equal((await call(first.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } })).status, 200);
      await first.stop();
      const before = s.held();
      const old = await startOlder(released('v0.8.0', s.t.dir), s.env, s.t.dir);
      assert.equal(old.how, 'exited', `the 0.8.0 relay started on the store: ${old.errs}`);
      assert.notEqual(old.code, 0, 'it stops with an error');
      assert.match(old.errs, /takes relays of 0\.9\.0 or later, and this one is 0\.8\.0\b/, 'it says which relays the store takes, and which it is');
      assert.deepEqual(s.held(), before, 'it changed nothing in the store');
    });

    // #256: the purge is one way. A store this relay purged holds tombstones where the v2 envelopes
    // were, and the 0.7.0 relay, which would take v2 envelopes again, stops at its start: the store
    // is as the purge left it, and the purge's own audit events with it
    test(`${kind}: on a store this relay purged, the 0.7.0 relay refuses to start, and the purge stays as it was`, { timeout: 60000 }, async () => {
      const s = await stores[kind](`purged-${kind}`);
      const first = await relay(s.env, { tmp: s.t.dir, procs });
      const a = await call(first.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
      const id = (await call(first.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'sealed before v3, once relabelled' } })).message.id;
      await first.stop();
      const seal = (m) => (m.id === id ? v2Envelope([a.agent.id]) : null);
      assert.deepEqual(kind === 'fs' ? relabelFs(s.dir, seal) : relabelRedis(s.fake, s.prefix, seal), [id]);
      const now = await relay(s.env, { tmp: s.t.dir, procs });
      const events = (await call(now.base, 'GET', '/api/audit', { admin: ADMIN })).events;
      assert.equal(events.filter((e) => e.type === 'purge').length, 1, 'this relay purged it');
      await now.stop();
      assert.equal(highest(s.floors()), '0.9.0');
      const before = s.held();
      const old = await startOlder(released('v0.7.0', s.t.dir), s.env, s.t.dir);
      assert.equal(old.how, 'exited', `the 0.7.0 relay started on a purged store: ${old.errs}`);
      assert.notEqual(old.code, 0);
      assert.match(old.errs, /takes relays of 0\.9\.0 or later, and this one is 0\.7\b/);
      assert.deepEqual(s.held(), before, 'the store is as the purge left it');
    });
  }

  // #204: on Vercel a start that failed is tried again at the next request after a pause, which
  // reads the store again; one the floor refused would fail the same way every time
  test('on Vercel, a relay the store\'s floor refuses answers every request with 503 and reads the store no more', { timeout: 60000 }, async () => {
    const fake = await upstash();
    await addRedisFloor(fake, '99.0', 'sphere:'); // the default prefix
    const port = await freePort();
    const url = (p) => `http://127.0.0.1:${port}/api/sphere?__path=${encodeURIComponent(p)}`;
    // what Vercel does: import the function and call its default export per request
    const harness = `import http from 'node:http'; const { default: handler } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'api', 'sphere.mjs')).href)}); http.createServer((q, s) => handler(q, s)).listen(${port}, '127.0.0.1');`;
    const t = temp('vercel');
    const f = spawn(process.execPath, ['--input-type=module', '-e', harness], {
      env: { ...process.env, HOME: path.join(t.dir, 'home'), TMPDIR: t.dir, VERCEL: '1', KV_REST_API_URL: fake.url, KV_REST_API_TOKEN: fake.token, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    procs.add(f);
    let errs = '';
    f.stderr.on('data', (d) => (errs += d));
    const first = await until(() => fetch(url('/healthz')).catch(() => null), 15000);
    assert.ok(first, 'the function answers');
    assert.equal(first.status, 503, 'a relay below the floor serves nothing');
    assert.match((await first.json()).error, /could not start/);
    await until(() => /takes relays of 99\.0 or later/.test(errs), 5000);
    assert.match(errs, /takes relays of 99\.0 or later/, "the function's log says why");
    const c0 = fake.commands();
    await sleep(2200); // past the pause after which a failed start is tried again
    for (const p of ['/healthz', '/api/info', '/healthz']) {
      const r = await fetch(url(p), { headers: { 'x-admin-key': ADMIN } });
      assert.equal(r.status, 503, `${p}: still refused`);
      await r.body?.cancel();
    }
    assert.equal(fake.commands(), c0, 'no Upstash command after the refusal: the start is not tried again');
    f.kill();
  });

  // #204: a relay reads the floor when it starts, so one already running when a newer relay raises
  // it (on Vercel, a warm instance of the deployment from before) runs on until it stops. The docs
  // said only that such a relay doesn't start
  test('DEPLOY.md says a relay already running when the floor is raised runs on until it stops, and deleting its deployment ends it', () => {
    const deploy = fs.readFileSync(path.join(ROOT, 'docs', 'DEPLOY.md'), 'utf8');
    const section = deploy.slice(deploy.indexOf('### Older relays on the same store'));
    const part = section.slice(0, section.indexOf('\n### ', 5));
    assert.match(part, /already runs[^.]*keeps running/, 'it says a relay that already runs keeps running');
    assert.match(part, /[Dd]eleting a deployment ends/, 'and that deleting the deployment ends it');
  });
});

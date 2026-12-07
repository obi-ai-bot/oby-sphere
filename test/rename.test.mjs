// Renaming a Sphere: an admin gives it a new name (POST /api/admin/name, the console's Policy,
// `obysphere admin rename`), for everyone in it. Only admins; at most 80 characters, cleaned; audited
// (`rename`); every stream hears it; nothing new to read for anyone. SPHERE_NAME names a Sphere when
// it's made and renames it only when the operator changes it, so a restart, a cold start or another
// instance doesn't undo an admin's rename, and neither does an older relay starting on the same store.
// Members' profiles keep the newest name. `npm test`.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { relay, call, audit, listen, until, tempDir, members, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { PAGE, fnSource } from './accessibility-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const procs = new Set();
const cleanups = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of cleanups.reverse()) await c();
});
function temp(name) {
  const t = tempDir(`rename-${name}`);
  cleanups.push(() => t.remove());
  return t.dir;
}
const fsRelay = (dir, more = {}) => relay({ SPHERE_STORE: 'fs', SPHERE_DATA: path.join(dir, 'data'), SPHERE_NAME: 'Test Sphere', ...more }, { tmp: dir, procs });
const rename = (base, name, who) => call(base, 'POST', '/api/admin/name', { ...who, body: { name } });
const nameAt = async (base, token) => (await call(base, 'GET', '/api/info', { token })).sphere.name;
const renames = async (base) => (await call(base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).events.filter((e) => e.type === 'rename');

describe('renaming a Sphere, on the relay', () => {
  test('only an admin renames it; the name is cleaned and at most 80 characters', async () => {
    const dir = temp('who');
    const R = await fsRelay(dir);
    const m = await members(R.base, ['alice', 'bob']);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    // a member who isn't an admin, the join key, nobody: refused
    assert.equal((await rename(R.base, 'Bob’s Sphere', { token: m.bob.token })).status, 403);
    assert.equal((await rename(R.base, 'Nobody’s Sphere', { key: KEY })).status, 403);
    assert.equal((await rename(R.base, 'Nobody’s Sphere', {})).status, 401);
    assert.equal(await nameAt(R.base, m.bob.token), 'Test Sphere');
    // what isn't a name
    for (const bad of [undefined, 42, null, ['Team'], '', '   ', '\u0000​‮', 'x'.repeat(81)]) {
      const r = await call(R.base, 'POST', '/api/admin/name', { token: m.alice.token, body: bad === undefined ? {} : { name: bad } });
      assert.equal(r.status, 400, `refused: ${JSON.stringify(bad)}`);
      assert.equal(r.code, 'bad_request');
    }
    assert.match((await rename(R.base, 'x'.repeat(81), { token: m.alice.token })).error, /at most 80 characters/);
    // cleaned as a member's name is: control and invisible characters out, spaces folded
    const r = await rename(R.base, '  Design\u0000 ‮  Team\n\tSphere ', { token: m.alice.token });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.deepEqual(r.sphere, { name: 'Design Team Sphere' });
    assert.equal(await nameAt(R.base, m.bob.token), 'Design Team Sphere');
    assert.equal((await rename(R.base, 'y'.repeat(80), { token: m.alice.token })).sphere.name, 'y'.repeat(80), '80 is enough');
    // the admin key alone, as the operator
    assert.equal((await rename(R.base, 'Our Sphere', { admin: ADMIN })).sphere.name, 'Our Sphere');
    await R.stop();
  });

  test('a rename is in the audit log, verified, and every stream hears it; the join key reads only the name', async () => {
    const dir = temp('heard');
    const R = await fsRelay(dir);
    const m = await members(R.base, ['alice', 'bob']);
    await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN });
    const rep = listen(R.base, { authorization: `Bearer ${m.bob.token}` }, '?role=rep');
    const con = listen(R.base, { authorization: `Bearer ${m.bob.token}` }, '?role=console');
    await Promise.all([rep.ready, con.ready]);
    assert.equal((await rename(R.base, 'Design Team', { token: m.alice.token })).status, 200);
    for (const s of [rep, con]) assert.ok(await until(() => s.got.some(([e, d]) => e === 'sphere' && d.name === 'Design Team')), 'the stream hears the new name');
    assert.deepEqual(con.got.find(([e]) => e === 'sphere')[1], { name: 'Design Team' }, 'the name, and nothing else');
    // the same name again changes nothing, and isn't audited
    assert.equal((await rename(R.base, ' Design  Team ', { token: m.alice.token })).status, 200);
    const au = await renames(R.base);
    assert.equal(au.length, 1);
    assert.equal(au[0].actor, m.alice.id);
    assert.equal(au[0].detail, "the Sphere's name: Test Sphere → Design Team · by alice");
    assert.equal((await call(R.base, 'GET', '/api/audit?limit=1000', { token: m.bob.token })).verified, true);
    // a member reads it in the audit log too (as any admin action)
    assert.ok((await call(R.base, 'GET', '/api/audit?limit=1000', { token: m.bob.token })).events.some((e) => e.type === 'rename'));
    // the join key reads the name and sealing, as before: nothing more, and nothing of how it's kept
    const door = await call(R.base, 'GET', '/api/info', { key: KEY });
    assert.deepEqual(Object.keys(door.sphere).sort(), ['name', 'policy']);
    assert.equal(door.sphere.name, 'Design Team');
    assert.equal((await call(R.base, 'GET', '/api/agents', { key: KEY })).status, 403);
    const info = await call(R.base, 'GET', '/api/info', { token: m.bob.token });
    assert.equal(info.sphere.envNames, undefined, 'what the environment named it stays in the store');
    rep.close();
    con.close();
    await R.stop();
  });

  test("a suspended admin can't rename it", async () => {
    const dir = temp('suspended');
    const R = await fsRelay(dir);
    const m = await members(R.base, ['alice', 'bob']);
    for (const n of ['alice', 'bob']) await call(R.base, 'POST', '/api/admin/claim', { token: m[n].token, admin: ADMIN });
    assert.equal((await call(R.base, 'POST', `/api/admin/agents/${m.bob.id}/suspend`, { token: m.alice.token, body: { suspended: true } })).status, 200);
    assert.equal((await rename(R.base, 'Bob’s Sphere', { token: m.bob.token })).status, 403);
    assert.equal(await nameAt(R.base, m.alice.token), 'Test Sphere');
    await R.stop();
  });

  test('SPHERE_NAME renames it only when the operator changes it: a restart keeps an admin’s rename', async () => {
    const dir = temp('restart');
    let R = await fsRelay(dir);
    const m = await members(R.base, ['alice']);
    await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN });
    assert.equal((await rename(R.base, 'Design Team', { token: m.alice.token })).status, 200);
    await R.stop();
    // the same SPHERE_NAME at the next start: the rename stays
    R = await fsRelay(dir);
    assert.equal(await nameAt(R.base, m.alice.token), 'Design Team');
    await R.stop();
    // the operator sets a new one: it renames the Sphere, audited as the operator's
    R = await fsRelay(dir, { SPHERE_NAME: '  Platform   Team ' });
    assert.equal(await nameAt(R.base, m.alice.token), 'Platform Team');
    const au = await renames(R.base);
    assert.equal(au.at(-1).actor, 'operator');
    assert.equal(au.at(-1).detail, "the Sphere's name was set from SPHERE_NAME at start: Design Team → Platform Team");
    assert.equal((await rename(R.base, 'Design Team', { token: m.alice.token })).status, 200);
    await R.stop();
    // and once it's been applied, again it changes nothing; nor does an earlier value coming back
    for (const name of ['Platform Team', 'Test Sphere']) {
      R = await fsRelay(dir, { SPHERE_NAME: name });
      assert.equal(await nameAt(R.base, m.alice.token), 'Design Team', `SPHERE_NAME=${name} again`);
      await R.stop();
    }
    // no SPHERE_NAME at all: the name stays
    R = await fsRelay(dir, { SPHERE_NAME: '' });
    assert.equal(await nameAt(R.base, m.alice.token), 'Design Team');
    assert.equal((await call(R.base, 'GET', '/api/audit?limit=1000', { token: m.alice.token })).verified, true);
    await R.stop();
  });

  test('a Sphere made by 0.6.1 keeps its name when this version starts, then keeps a rename', async () => {
    const dir = temp('upgrade');
    const old = released('v0.6.1', dir);
    let R = await relayFile(old, { SPHERE_STORE: 'fs', SPHERE_DATA: path.join(dir, 'data'), SPHERE_NAME: 'Test Sphere' }, dir);
    const m = await members(R.base, ['alice']);
    await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN });
    await R.stop();
    R = await fsRelay(dir);
    assert.equal(await nameAt(R.base, m.alice.token), 'Test Sphere');
    assert.equal((await renames(R.base)).length, 0, 'nothing renamed it');
    assert.equal((await rename(R.base, 'Design Team', { token: m.alice.token })).status, 200);
    await R.stop();
    R = await fsRelay(dir);
    assert.equal(await nameAt(R.base, m.alice.token), 'Design Team');
    await R.stop();
  });
});

// a released relay, as it was tagged: its server.mjs alone, in a folder of its own
function released(tag, dir) {
  const r = spawnSync('git', ['show', `${tag}:server.mjs`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git show ${tag}:server.mjs: ${r.stderr}`);
  const file = path.join(dir, tag, 'server.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.stdout);
  return file;
}
async function relayFile(file, env, dir) {
  const { freePort } = await import('./relay-hardening-helpers.mjs');
  const port = await freePort();
  const p = spawn(process.execPath, [file, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, HOME: path.join(dir, 'home'), TMPDIR: dir, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_POLL_MS: '150', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(p);
  let errs = '';
  p.stderr.on('data', (d) => (errs += d));
  const exited = new Promise((r) => p.on('exit', r));
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => { if (p.exitCode === null) p.kill(); await exited; procs.delete(p); };
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(base + '/healthz')).ok) return { base, stop }; } catch {}
    if (p.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${file} did not start: ${errs}`);
}

describe('renaming a Sphere on the Redis store', () => {
  test('every instance has the new name, a new one replays it, and a 0.6.1 start doesn’t undo it', async () => {
    const dir = temp('redis');
    const fake = await startFakeUpstash();
    cleanups.push(() => fake.close());
    const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'ren:', SPHERE_NAME: 'Test Sphere' };
    const A = await relay(env, { tmp: dir, procs });
    const B = await relay(env, { tmp: dir, procs });
    const m = await members(A.base, ['alice', 'bob']);
    await call(A.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN });
    const s = listen(B.base, { authorization: `Bearer ${m.bob.token}` }, '?role=console');
    await s.ready;
    assert.equal((await rename(A.base, 'Design Team', { token: m.alice.token })).status, 200);
    assert.ok(await until(async () => (await nameAt(B.base, m.bob.token)) === 'Design Team'), 'the other instance has it');
    assert.ok(await until(() => s.got.some(([e, d]) => e === 'sphere' && d.name === 'Design Team')), 'its streams hear it');
    s.close();
    // a deployment of 0.6.1 with the old SPHERE_NAME starts on the same store: it writes its name
    // back at start, which this version refuses
    const old = await relayFile(released('v0.6.1', dir), env, dir);
    await new Promise((r) => setTimeout(r, 600));
    for (const R of [A, B]) assert.equal(await nameAt(R.base, m.bob.token), 'Design Team');
    await old.stop();
    // every instance goes; a new one starts from the log alone
    await A.stop();
    await B.stop();
    const C = await relay(env, { tmp: dir, procs });
    assert.equal(await nameAt(C.base, m.bob.token), 'Design Team');
    assert.equal((await call(C.base, 'GET', '/api/audit?limit=1000', { token: m.alice.token })).verified, true);
    await C.stop();
  });
});

describe('renaming a Sphere from the command line, and members’ profiles', () => {
  test('admin rename: only an admin; the profile keeps the new name, and others’ follow when they look; admin release frees a removed handle', async () => {
    const dir = temp('cli');
    const R = await fsRelay(dir);
    const home = path.join(dir, 'reps');
    const work = path.join(dir, 'work');
    fs.mkdirSync(work, { recursive: true });
    const env = { ...process.env, OBYSPHERE_HOME: home };
    delete env.OBYSPHERE_ADMIN_KEY;
    delete env.OBYSPHERE_PROFILE;
    const rep = (args, extra = {}) =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
        p.stdin.end();
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ out, code }));
      });
    const profile = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8'));
    for (const n of ['alice', 'bob']) {
      const r = await rep(['join', `${R.base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase()}${n.slice(1)} Test`, '--cwd', work]);
      assert.match(r.out, /joined/, r.out);
    }
    assert.equal(profile('alice').sphereName, 'Test Sphere');
    let r = await rep(['admin', 'rename', 'Design Team', '--profile', 'bob']);
    assert.equal(r.code, 1);
    assert.match(r.out, /bob isn't an admin of this Sphere/);
    r = await rep(['admin', 'rename', '--profile', 'alice']);
    assert.equal(r.code, 1);
    assert.match(r.out, /usage: .*admin rename "<the Sphere's new name>"/);
    assert.equal((await rep(['admin', 'claim', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN })).code, 0);
    r = await rep(['admin', 'rename', 'x'.repeat(81), '--profile', 'alice']);
    assert.equal(r.code, 1);
    assert.match(r.out, /at most 80 characters/);
    // words without quotes are one name too
    r = await rep(['admin', 'rename', 'Design', 'Team', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /This Sphere is Design Team now \(it was Test Sphere\)/);
    assert.equal(profile('alice').sphereName, 'Design Team');
    const before = profile('bob');
    assert.equal(before.sphereName, 'Test Sphere', 'bob has not looked yet');
    // bob's next look at the Sphere: his profile follows, and nothing else in it changes
    r = await rep(['admin', 'status', '--profile', 'bob']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /bob in Design Team/);
    assert.deepEqual(profile('bob'), { ...before, sphereName: 'Design Team' });
    // the same name again: nothing to do
    r = await rep(['admin', 'rename', 'Design Team', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Design Team keeps its name/);
    // admin release: a removed member's handle, free again (the console's Release handle; the CLI's
    // own words tell members to ask for it, and until now only a browser could)
    r = await rep(['admin', 'release', 'bob', '--profile', 'alice']);
    assert.equal(r.code, 1);
    assert.match(r.out, /@bob is a member: only a removed member's handle is released/);
    r = await rep(['admin', 'release', '--profile', 'alice']);
    assert.match(r.out, /usage: .*admin release <handle>/);
    assert.equal((await rep(['admin', 'remove', 'bob', '--profile', 'alice', '--yes'])).code, 0);
    r = await rep(['admin', 'release', 'nobody', '--profile', 'alice']);
    assert.equal(r.code, 1);
    assert.match(r.out, /No removed member's handle @nobody waits here\. Waiting: @bob\./);
    r = await rep(['admin', 'release', '@bob', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /@bob is free again: a new member may join with it/);
    const bob = (await call(R.base, 'GET', '/api/agents', { admin: ADMIN })).agents.find((a) => a.name === 'bob');
    assert.equal(bob.released, true);
    assert.ok((await audit(R.base)).some((e) => e.type === 'release' && /bob's handle released: a new member may join with it · by alice/.test(e.detail)));
    r = await rep(['admin', 'release', 'bob', '--profile', 'alice']);
    assert.equal(r.code, 1, 'once');
    assert.match(r.out, /None waits/);
    await R.stop();
  });
});

describe("the console's rename", () => {
  test('Policy names the Sphere first, in a labelled field, and saves it with the admin’s token', () => {
    const page = fnSource('pagePolicy');
    assert.match(page, /<h2>Sphere<\/h2>[\s\S]*<form class="set-row pol-name" id="pol-name"/);
    assert.ok(page.indexOf('<h2>Sphere</h2>') < page.indexOf('<h2>Relay</h2>'), 'before the relay’s switches');
    assert.match(page, /<input class="set-field set-text" name="name" value="\$\{esc\(S\.sphere\.name\)\}" maxlength="80" aria-labelledby="pol-t-name" aria-describedby="pol-s-name"/);
    assert.match(fnSource('polRename'), /apiPost\('\/api\/admin\/name', \{ name \}\)/);
    assert.match(fnSource('wirePolicy'), /named\.onsubmit = \(e\) => \{ e\.preventDefault\(\); polRename\(named\.elements\.name\); \};/);
  });
  test('a rename shows everywhere the page shows the name, from the live event too', () => {
    assert.match(PAGE, /sphere: \(d\) => \{[^\n]*setSphereName\(d\?\.name\); \}/); // (and the state check's count: state-mac.test.mjs)
    const set = fnSource('setSphereName');
    for (const part of [/NOTE\.base = placeTitle\(name, !!CONSOLE\);/, /document\.title = /, /\$\('#sphere-name'\)\.textContent = name;/, /\$\('#tile'\)\.textContent/, /\$\('#rail-sphere'\)\.dataset\.tip = name;/, /setAttribute\('aria-label', name\)/, /renderPage\(false\)/, /renderTrail\(\)/])
      assert.match(set, part);
    // the audit log names it, among the admins' actions
    assert.match(PAGE, /rename: 'rename' \};/);
    assert.match(PAGE, /admin: \[[^\]]*'rename'\]/);
  });
});

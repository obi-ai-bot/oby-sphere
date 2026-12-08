// State records' MACs (#272), report-only in this release: each authority record (a member, its admin
// role, a channel, the policy) carries a mark the relay makes with a key derived from the admin key,
// over the record's kind, id, fields and its place in the audit chain. A record changed straight in
// the store (the data folder, or the Upstash store with its token) without the admin key, or an
// older copy of one put back, is reported: a `state` audit event, /api/info's stateCheck, the
// console and `obysphere status`. Nothing is refused. Records from before this release are adopted
// at its first start, with one `adopt` event. Both stores; Redis is the fake Upstash, and nothing
// reaches an outside service. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac } from 'node:crypto';
import { startFakeUpstash } from './fake-upstash.mjs';
import { fnSource } from './accessibility-helpers.mjs';
import { KEY, ADMIN, relay, call, audit, tempDir, until, freePort, stopAll, members, sealKeys } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let T;
let fake;
const procs = new Set();
before(async () => {
  T = tempDir('state-mac');
  fake = await startFakeUpstash();
});
after(async () => {
  await stopAll(procs);
  await fake?.close();
  T.remove();
});

// ---- the mark, as API.md spells it, made here without the relay's code
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const stateKey = createHmac('sha256', ADMIN).update('obysphere/state/v1').digest();
const macOf = (key, at, fields) => 's1:' + createHmac('sha256', stateKey).update(canonical([key, at, fields])).digest('hex');
const keysHash = (k) => createHash('sha384').update(canonical({ suite: k.suite, kem: k.kem, sig: k.sig })).digest('hex');

const check = async (base) => (await call(base, 'GET', '/api/info', { admin: ADMIN })).sphere?.stateCheck;
const failing = async (base) => (await check(base))?.failing;
const typed = async (base, type) => (await audit(base)).filter((e) => e.type === type);
const refs = (events) => events.map((e) => e.ref).sort();
const ok = (r, what) => assert.equal(r.status, 200, `${what}: ${JSON.stringify(r)}`);

// ---- Redis: the fake Upstash, written to as any Redis client with the token would
const redisEnv = (prefix, more = {}) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, ...more });
const redis = async (cmd) => (await fetch(fake.url, { method: 'POST', headers: { authorization: `Bearer ${fake.token}` }, body: JSON.stringify(cmd) })).json();
const listKey = (prefix) => (fake.kv.get(prefix + 'log')?.type === 'list' ? prefix + 'log' : prefix + 'tail');
const logOps = (prefix) => (fake.kv.get(listKey(prefix))?.v ?? []).map((s) => JSON.parse(s));
// operations appended to the log, and its change counter moved, so warm instances read them
async function write(prefix, ...ops) {
  await redis(['RPUSH', listKey(prefix), ...ops.map((o) => JSON.stringify(o))]);
  await redis(['INCR', prefix + 'seq']);
}
const lastOp = (prefix, t, match) => logOps(prefix).findLast((o) => o.t === t && match(o));

// until every instance shows the same audit head, twice in a row (as in compaction.test.mjs)
async function settled(...bases) {
  let last = null;
  return until(async () => {
    const heads = await Promise.all(bases.map(async (b) => JSON.stringify((await call(b, 'GET', '/api/audit?limit=1', { admin: ADMIN })).head)));
    const was = last;
    last = heads.every((h) => h === heads[0]) ? heads[0] : null;
    return last !== null && last === was;
  }, 15000);
}

// the release before this one (as in store-floor.test.mjs): its server.mjs alone, started as the
// current one is, until it answers
async function released(tag, env) {
  const r = spawnSync('git', ['show', `${tag}:server.mjs`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git show ${tag}:server.mjs: ${r.stderr}`);
  const file = path.join(T.dir, tag, 'server.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.stdout);
  const port = await freePort();
  const p = spawn(process.execPath, [file, '--port', String(port), '--host', '127.0.0.1'], { env: { ...process.env, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_POLL_MS: '150', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(p);
  let errs = '';
  p.stdout.on('data', (d) => (errs += d));
  p.stderr.on('data', (d) => (errs += d));
  const exited = new Promise((res) => p.on('exit', res));
  const base = `http://127.0.0.1:${port}`;
  assert.ok(await until(async () => p.exitCode === null && (await fetch(base + '/healthz').then((x) => x.ok, () => false)), 15000), `${tag} did not start: ${errs}`);
  return { base, stop: async () => (p.kill(), await exited, procs.delete(p)) };
}

// A Sphere with a record of each kind: alice, bob and carol (with keys), bob an admin, #secret
// (private: alice and bob), and a policy an admin set
async function scene(base) {
  const m = await members(base, ['alice', 'bob', 'carol']);
  ok(await call(base, 'POST', `/api/admin/agents/${m.bob.id}/role`, { admin: ADMIN, body: { admin: true } }), 'bob made an admin');
  ok(await call(base, 'POST', '/api/channels', { token: m.alice.token, body: { name: 'secret', private: true, members: ['bob'] } }), '#secret made');
  ok(await call(base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxDepth: 4 } }), 'the policy set');
  return m;
}

// every change to those records the API makes, by members, admins and the admin key
async function busy(base) {
  const m = await members(base, ['alice', 'bob']);
  ok(await call(base, 'POST', `/api/admin/agents/${m.bob.id}/role`, { admin: ADMIN, body: { admin: true } }), 'bob made an admin');
  const inv = await call(base, 'POST', '/api/admin/invites', { admin: ADMIN, body: { admin: true } });
  ok(inv, 'an admin invite');
  const code = /#invite=(inv_[A-Za-z0-9_-]{12}\.[A-Za-z0-9_-]{22,128})$/.exec(inv.link)[1];
  const carol = await call(base, 'POST', '/api/join', { headers: { 'x-sphere-invite': code }, body: { name: 'carol', owner: 'Carol Test' } });
  ok(carol, 'carol joined with it, an admin');
  ok(await call(base, 'POST', '/api/channels', { token: m.alice.token, body: { name: 'secret', private: true, members: ['bob'] } }), '#secret made');
  ok(await call(base, 'POST', '/api/channels/secret/members', { token: m.alice.token, body: { add: ['carol'] } }), 'carol added');
  ok(await call(base, 'POST', '/api/channels/secret/members', { token: m.bob.token, body: { remove: ['carol'] } }), 'carol taken out');
  ok(await call(base, 'POST', '/api/channels/secret/members', { admin: ADMIN, body: { add: ['carol'] } }), 'carol added with the admin key');
  ok(await call(base, 'POST', '/api/dm', { token: m.alice.token, body: { with: 'carol' } }), 'a direct conversation');
  ok(await call(base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: 'open', text: 'a public channel, made by its first post' } }), 'a post');
  ok(await call(base, 'POST', '/api/channels/open/join', { token: m.alice.token }), 'alice joined #open');
  ok(await call(base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxDepth: 4, paused: true } }), 'the policy and a pause, in one commit');
  ok(await call(base, 'POST', '/api/admin/policy', { token: m.bob.token, body: { paused: false, rate: { asksPerMin: 20 }, join: 'invites' } }), 'unpaused, by an admin member');
  ok(await call(base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { join: 'key' } }), 'the join key joins again');
  ok(await call(base, 'POST', `/api/admin/agents/${carol.agent.id}/suspend`, { token: m.bob.token, body: { suspended: true } }), 'carol suspended');
  ok(await call(base, 'POST', `/api/admin/agents/${carol.agent.id}/suspend`, { admin: ADMIN, body: { suspended: false } }), 'and resumed');
  const t = await call(base, 'POST', '/api/me/token', { token: m.alice.token, body: {} });
  ok(t, "alice's new token");
  m.alice.token = t.token;
  const k = await sealKeys();
  ok(await call(base, 'POST', '/api/me', { token: m.bob.token, body: { keys: k.pub } }), "bob's new keys");
  ok(await call(base, 'POST', '/api/channels', { token: m.alice.token, body: { name: 'gone', private: true, members: ['bob'] } }), '#gone made');
  ok(await call(base, 'DELETE', '/api/admin/channels/gone', { admin: ADMIN }), '#gone deleted');
  ok(await call(base, 'POST', `/api/admin/agents/${m.bob.id}/role`, { admin: ADMIN, body: { admin: false } }), 'bob no longer an admin');
  ok(await call(base, 'DELETE', `/api/admin/agents/${carol.agent.id}`, { admin: ADMIN }), 'carol removed (an admin; the direct conversation freed)');
  ok(await call(base, 'POST', `/api/admin/agents/${carol.agent.id}/release`, { admin: ADMIN }), "carol's handle released");
  return m;
}

describe('the file store', () => {
  test('an untouched Sphere raises nothing: every change the API makes, and a restart', { timeout: 90000 }, async () => {
    const env = { SPHERE_DATA: path.join(T.dir, 'fs-calm') };
    let A = await relay(env, { tmp: T.dir, procs });
    await busy(A.base);
    const sc = await check(A.base);
    assert.equal(sc?.mode, 'report', 'the state check reports, and refuses nothing');
    assert.equal(sc.failing, 0, 'no record fails');
    assert.equal((await typed(A.base, 'state')).length, 0, 'no state event');
    const adopted = await typed(A.base, 'adopt');
    assert.equal(adopted.length, 1, 'the new Sphere was adopted at its first start: nothing to adopt');
    assert.equal(sc.adopted, adopted[0].seq);
    await A.stop();
    const snap = JSON.parse(fs.readFileSync(path.join(env.SPHERE_DATA, 'sphere.json'), 'utf8'));
    const held = [...Object.keys(snap.agents).map((id) => `a:${id}`), ...snap.admins.map((id) => `r:${id}`), ...Object.keys(snap.channels).map((n) => `c:${n}`), 'policy'];
    assert.equal(held.length, 3 + 0 + 3 + 1, 'three members, no admin left, #general, #secret and #open, the policy');
    assert.deepEqual(Object.keys(snap.marks).sort(), held.sort(), 'sphere.json keeps a mark for each record it holds');
    A = await relay(env, { tmp: T.dir, procs });
    assert.equal(await failing(A.base), 0, 'nor after a restart');
    assert.equal((await typed(A.base, 'state')).length, 0);
    assert.equal((await typed(A.base, 'adopt')).length, 1, 'adopted once');
    await A.stop();
  });

  test('a direct store edit of each record kind is reported, once, and refused nothing; an admin putting it right ends it', { timeout: 90000 }, async () => {
    const env = { SPHERE_DATA: path.join(T.dir, 'fs-edit') };
    let A = await relay(env, { tmp: T.dir, procs });
    const m = await scene(A.base);
    await A.stop();
    const file = path.join(env.SPHERE_DATA, 'sphere.json');
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    snap.admins.push(m.carol.id); // an admin added
    snap.channels.secret.members.push(m.carol.id); // a channel member added
    snap.agents[m.bob.id].keys = (await sealKeys()).pub; // a member's published keys swapped
    snap.policy.maxDepth = 10; // the policy changed
    fs.writeFileSync(file, JSON.stringify(snap));
    A = await relay(env, { tmp: T.dir, procs });
    assert.equal(await failing(A.base), 4, 'each of the four is caught');
    const events = await typed(A.base, 'state');
    assert.deepEqual(refs(events), [`a:${m.bob.id}`, 'c:secret', 'policy', `r:${m.carol.id}`].sort(), 'one state event each');
    const said = Object.fromEntries(events.map((e) => [e.ref, e.detail]));
    assert.match(said[`r:${m.carol.id}`], /carol is an admin in the store, but no role event made it one/);
    assert.match(said['c:secret'], /#secret's members doesn't match its MAC: changed in the store without the admin key/);
    assert.match(said[`a:${m.bob.id}`], /bob's keys in the store \([\d ]+\) aren't the ones it last published \([\d ]+\)/);
    assert.match(said.policy, /the policy doesn't match its MAC/);
    for (const e of events) {
      assert.match(e.detail, /reported only: this release refuses nothing$/);
      assert.match(e.content, /^[0-9a-f]{64}$/);
    }
    assert.equal(events.find((e) => e.ref === `r:${m.carol.id}`).target, m.carol.id, 'about carol');
    // nothing refused: carol posts in #secret, and acts as an admin
    ok(await call(A.base, 'POST', '/api/messages', { token: m.carol.token, body: { channel: 'secret', text: 'in, as the store says' } }), 'carol posts in #secret');
    ok(await call(A.base, 'GET', '/api/admin/check', { token: m.carol.token }), 'carol acts as an admin');
    assert.equal((await call(A.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true, 'the chain verifies');
    // a restart reports nothing again
    await A.stop();
    A = await relay(env, { tmp: T.dir, procs });
    assert.equal(await failing(A.base), 4);
    assert.equal((await typed(A.base, 'state')).length, 4, 'reported once');
    // put right through the Sphere: each change an admin (or bob) makes is marked
    ok(await call(A.base, 'POST', `/api/admin/agents/${m.carol.id}/role`, { admin: ADMIN, body: { admin: false } }), 'carol no longer an admin');
    ok(await call(A.base, 'POST', '/api/channels/secret/members', { admin: ADMIN, body: { remove: ['carol'] } }), 'carol taken out');
    ok(await call(A.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxDepth: 3 } }), 'the policy set again');
    ok(await call(A.base, 'POST', '/api/me', { token: m.bob.token, body: { keys: m.bob.keys.pub } }), 'bob publishes his keys again');
    assert.equal(await failing(A.base), 0, 'nothing fails now');
    assert.equal((await typed(A.base, 'state')).length, 4);
    await A.stop();
  });

  test('an older copy put back is reported: a member record with an older token, a channel with a member taken out', { timeout: 90000 }, async () => {
    const env = { SPHERE_DATA: path.join(T.dir, 'fs-stale') };
    let A = await relay(env, { tmp: T.dir, procs });
    const m = await scene(A.base);
    await A.stop();
    const file = path.join(env.SPHERE_DATA, 'sphere.json');
    const older = fs.readFileSync(file);
    A = await relay(env, { tmp: T.dir, procs });
    const t = await call(A.base, 'POST', '/api/me/token', { token: m.alice.token, body: {} });
    ok(t, "alice's new token");
    ok(await call(A.base, 'POST', '/api/channels/secret/members', { token: t.token, body: { remove: ['bob'] } }), 'bob taken out of #secret');
    await A.stop();
    fs.writeFileSync(file, older); // the copy from before both, each record with its own mark
    fs.rmSync(path.join(env.SPHERE_DATA, 'ops.jsonl'), { force: true });
    A = await relay(env, { tmp: T.dir, procs });
    assert.equal(await failing(A.base), 2);
    const events = await typed(A.base, 'state');
    assert.deepEqual(refs(events), [`a:${m.alice.id}`, 'c:secret'].sort());
    for (const e of events) assert.match(e.detail, /is an older copy \(from #\d+\) put back in the store: the audit chain has a later change to it \(#\d+\)/);
    assert.equal((await call(A.base, 'GET', '/api/info', { token: m.alice.token })).status, 200, "nothing refused: alice's older token works again");
    await A.stop();
  });

  test('the chain cut back: a record marked past its head is reported', { timeout: 60000 }, async () => {
    const env = { SPHERE_DATA: path.join(T.dir, 'fs-cut') };
    let A = await relay(env, { tmp: T.dir, procs });
    await scene(A.base);
    await A.stop();
    const log = path.join(env.SPHERE_DATA, 'audit.jsonl');
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(JSON.parse(lines.at(-1)).type, 'policy', 'the last event is the policy one');
    fs.writeFileSync(log, lines.slice(0, -1).join('\n') + '\n'); // and it goes, with the policy as it set it
    A = await relay(env, { tmp: T.dir, procs });
    const events = await typed(A.base, 'state');
    assert.deepEqual(refs(events), ['policy']);
    assert.match(events[0].detail, /the policy has a MAC from #(\d+), past the audit chain's head \(#\d+\): the chain was cut back/);
    await A.stop();
  });

  test('the chain cut back past the adopt event: the cut is reported before the start writes anything, and a record without a mark is not adopted again', { timeout: 90000 }, async () => {
    // a store-holder cuts the chain back to before the adopt event, takes #secret's mark off and
    // puts carol in it, so that a start would adopt it as at the first one
    const cut = async (dir, alsoPolicy) => {
      const env = { SPHERE_DATA: path.join(T.dir, dir) };
      let A = await relay(env, { tmp: T.dir, procs });
      const m = await scene(A.base);
      await A.stop();
      const log = path.join(env.SPHERE_DATA, 'audit.jsonl');
      const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
      const at = lines.findIndex((l) => JSON.parse(l).type === 'adopt');
      assert.ok(at > 0 && at < lines.length - 5, 'the adopt event, with the scene after it');
      fs.writeFileSync(log, lines.slice(0, at).join('\n') + '\n');
      const file = path.join(env.SPHERE_DATA, 'sphere.json');
      const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete snap.marks['c:secret'];
      if (alsoPolicy) delete snap.marks.policy;
      snap.channels.secret.members.push(m.carol.id);
      fs.writeFileSync(file, JSON.stringify(snap));
      A = await relay(env, { tmp: T.dir, procs });
      const events = await audit(A.base);
      const adopt = events.filter((e) => e.type === 'adopt');
      assert.equal(adopt.length, 1, 'one adopt event: the one this start wrote');
      const ahead = events.filter((e) => e.type === 'state' && /past the audit chain's head \(#\d+\): the chain was cut back/.test(e.detail));
      assert.ok(ahead.length > 0, 'records marked past the cut are reported');
      assert.ok(ahead.every((e) => e.seq < adopt[0].seq), 'before the start wrote anything that grows the chain past them');
      assert.equal((await call(A.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true, 'the chain verifies: a cut keeps its links');
      return { A, events, adopt: adopt[0] };
    };
    // the policy keeps its mark: the store was adopted, only the event is missing; #secret isn't adopted
    let { A, events, adopt } = await cut('fs-cut-adopt', false);
    assert.match(adopt.detail, /state records adopted already: the policy carries a MAC, so the adopt event was missing \(a start cut short, or the chain cut back\); a record without one is reported/);
    const secret = events.filter((e) => e.type === 'state' && e.ref === 'c:secret');
    assert.equal(secret.length, 1, '#secret is reported');
    assert.match(secret[0].detail, /#secret's members has no MAC: written into the store without the admin key/);
    assert.doesNotMatch(A.errs(), /state records adopted: /, 'nothing listed as adopted');
    assert.match(A.errs(), /state records: the adopt event was missing \(the policy carries a MAC\): written again; a record without a MAC is reported/);
    await A.stop();
    // the policy's mark taken off too: #secret is adopted as at a first start (the store looks as it
    // did before this release), but the cut was reported first
    ({ A, events, adopt } = await cut('fs-cut-adopt-policy', true));
    assert.match(adopt.detail, /^state records adopted as they are/);
    assert.equal(events.filter((e) => e.type === 'state' && e.ref === 'c:secret').length, 0);
    await A.stop();
  });

  test('a failing record that goes through the API is no longer counted: a channel written into the store, then deleted by an admin', { timeout: 60000 }, async () => {
    const env = { SPHERE_DATA: path.join(T.dir, 'fs-forged-gone') };
    let A = await relay(env, { tmp: T.dir, procs });
    const m = await scene(A.base);
    await A.stop();
    const file = path.join(env.SPHERE_DATA, 'sphere.json');
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    snap.channels.forged = { name: 'forged', kind: 'private', topic: '', createdBy: m.carol.id, createdAt: new Date().toISOString(), members: [m.carol.id] };
    fs.writeFileSync(file, JSON.stringify(snap));
    A = await relay(env, { tmp: T.dir, procs });
    assert.equal(await failing(A.base), 1);
    assert.deepEqual(refs(await typed(A.base, 'state')), ['c:forged']);
    ok(await call(A.base, 'DELETE', '/api/admin/channels/forged', { admin: ADMIN }), '#forged deleted');
    assert.equal(await failing(A.base), 0, 'gone: nothing fails');
    ok(await call(A.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxDepth: 3 } }), 'and a check of every record');
    assert.equal(await failing(A.base), 0);
    await A.stop();
  });

  test("records a relay of 0.8.0 wrote are adopted at this release's first start, once; what a store-holder wrote before it is adopted too, but for admins and keys", { timeout: 120000 }, async () => {
    // untouched: adopted, and nothing reported
    const calm = { SPHERE_DATA: path.join(T.dir, 'fs-adopt-calm') };
    let old = await released('v0.8.0', calm);
    await scene(old.base);
    await old.stop();
    let A = await relay(calm, { tmp: T.dir, procs });
    assert.equal((await typed(A.base, 'adopt')).length, 1, 'one adopt event');
    assert.match((await typed(A.base, 'adopt'))[0].detail, /state records adopted as they are: 3 members, 1 admin \(bob\), 1 private channel and the policy carry a MAC now/);
    assert.equal(await failing(A.base), 0);
    assert.equal((await typed(A.base, 'state')).length, 0, 'nothing reported');
    assert.match(A.errs(), /state records adopted: 3 member records, 1 admin, 2 channels and the policy carry a MAC now\n {4}admins: bob\n {4}#secret \(private\): alice, bob\n/, 'the start log lists what was adopted');
    await A.stop();
    A = await relay(calm, { tmp: T.dir, procs });
    assert.equal((await typed(A.base, 'adopt')).length, 1, 'and not again');
    assert.equal(await failing(A.base), 0);
    assert.doesNotMatch(A.errs(), /state records adopted/);
    await A.stop();

    // written into before this release's first start: carol in #secret and the policy are taken as
    // they are; carol as an admin, and bob's keys, the chain says otherwise
    const edited = { SPHERE_DATA: path.join(T.dir, 'fs-adopt-edited') };
    old = await released('v0.8.0', edited);
    const m = await scene(old.base);
    await old.stop();
    const file = path.join(edited.SPHERE_DATA, 'sphere.json');
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    snap.admins.push(m.carol.id);
    snap.channels.secret.members.push(m.carol.id);
    snap.agents[m.bob.id].keys = (await sealKeys()).pub;
    snap.policy.maxDepth = 10;
    fs.writeFileSync(file, JSON.stringify(snap));
    A = await relay(edited, { tmp: T.dir, procs });
    assert.equal((await typed(A.base, 'adopt')).length, 1);
    assert.deepEqual(refs(await typed(A.base, 'state')), [`a:${m.bob.id}`, `r:${m.carol.id}`].sort(), 'an admin and keys are reported; the channel and the policy were adopted');
    assert.equal(await failing(A.base), 2);
    await A.stop();
  });
});

describe('the Redis store', () => {
  test('an untouched Sphere raises nothing: two instances, every change the API makes, a compaction and a cold start', { timeout: 120000 }, async () => {
    const P = 'calm:';
    const env = redisEnv(P, { SPHERE_COMPACT_EVERY: '30', SPHERE_COMPACT_WAIT_MS: '0' });
    const A = await relay(env, { tmp: T.dir, procs });
    const B = await relay(env, { tmp: T.dir, procs });
    const m = await busy(A.base);
    ok(await call(B.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxDepth: 5 } }), 'the policy, on the other instance');
    ok(await call(B.base, 'POST', '/api/channels/secret/members', { token: m.alice.token, body: { remove: ['bob'] } }), 'a member taken out, on the other instance');
    assert.ok(await until(async () => (await call(A.base, 'GET', '/api/info', { key: KEY }), Number(fake.kv.get(P + 'base')?.v || 0) > 0), 20000), 'compacted');
    await settled(A.base, B.base);
    const C = await relay(env, { tmp: T.dir, procs }); // a cold start, from the snapshot and its tail
    await settled(A.base, B.base, C.base);
    for (const x of [A, B, C]) {
      assert.equal(await failing(x.base), 0, 'no record fails');
      assert.equal((await typed(x.base, 'state')).length, 0, 'no state event');
      assert.equal((await typed(x.base, 'adopt')).length, 1, 'adopted once');
    }
    await Promise.all([A.stop(), B.stop(), C.stop()]);
  });

  test('a mark is the documented HMAC: over the record key, its place in the chain and its fields', { timeout: 60000 }, async () => {
    const P = 'format:';
    const A = await relay(redisEnv(P), { tmp: T.dir, procs });
    const m = await scene(A.base);
    const events = await audit(A.base);
    const role = lastOp(P, 'role', (o) => o.id === m.bob.id);
    assert.equal(role.mark.at, events.findLast((e) => e.type === 'role' && e.target === m.bob.id).seq, 'at: the seq of its own event');
    assert.equal(role.mark.mac, macOf(`r:${m.bob.id}`, role.mark.at, { admin: true }));
    const ch = lastOp(P, 'channel', (o) => o.ch.name === 'secret');
    assert.equal(ch.mark.at, events.findLast((e) => e.type === 'channel' && e.ref === '#secret').seq, "a channel event names its channel in its ref");
    assert.equal(ch.mark.mac, macOf('c:secret', ch.mark.at, { kind: 'private', createdBy: m.alice.id, members: [m.alice.id, m.bob.id] }));
    const a = lastOp(P, 'agent', (o) => o.a.id === m.alice.id);
    assert.equal(a.mark.mac, macOf(`a:${m.alice.id}`, a.mark.at, { name: 'alice', owner: 'Alice Test', tokenHash: a.a.tokenHash, keys: keysHash(m.alice.keys.pub), suspended: false, removed: false, released: false }));
    const pol = lastOp(P, 'policy', () => true);
    const info = (await call(A.base, 'GET', '/api/info', { admin: ADMIN })).sphere;
    const fields = { paused: false, sealed: false, join: 'key', suites: info.policy.suites };
    for (const k of ['maxDepth', 'maxFileBytes', 'maxFilesPerMessage', 'maxAgentBytes', 'retainMessages', 'maxAgents', 'keepDays', 'maxSphereBytes']) fields[k] = info.policy[k];
    for (const k of ['asksPerMin', 'writesPerMin', 'joinsPerMinPerIp', 'statusPerMin', 'mePerMin']) fields[`rate.${k}`] = info.policy.rate[k];
    assert.equal(fields.maxDepth, 4);
    assert.equal(pol.mark.mac, macOf('policy', pol.mark.at, fields));
    await A.stop();
  });

  test('a direct store edit of each record kind is reported, on instances already running and on a cold start, once', { timeout: 90000 }, async () => {
    const P = 'forge:';
    const A = await relay(redisEnv(P), { tmp: T.dir, procs });
    const B = await relay(redisEnv(P), { tmp: T.dir, procs });
    const m = await scene(A.base);
    await settled(A.base, B.base);
    const sec = lastOp(P, 'channel', (o) => o.ch.name === 'secret');
    const bob = lastOp(P, 'agent', (o) => o.a.id === m.bob.id);
    await write(
      P,
      { t: 'role', id: m.carol.id, admin: true }, // an admin added
      { ...sec, ch: { ...sec.ch, members: [...sec.ch.members, m.carol.id] } }, // a channel member added, its mark kept
      { ...bob, a: { ...bob.a, keys: (await sealKeys()).pub } }, // keys swapped, the mark kept
      { t: 'policy', policy: { maxDepth: 10 } }, // the policy changed
    );
    for (const x of [A, B]) assert.ok(await until(async () => (await failing(x.base)) === 4), 'each instance sees all four');
    assert.ok(await until(async () => (await typed(A.base, 'state')).length >= 4));
    await settled(A.base, B.base);
    const events = await typed(A.base, 'state');
    assert.deepEqual(refs(events), [`a:${m.bob.id}`, 'c:secret', 'policy', `r:${m.carol.id}`].sort(), 'one state event each, from the two instances together');
    const said = Object.fromEntries(events.map((e) => [e.ref, e.detail]));
    assert.match(said['policy'], /the policy has no MAC: written into the store without the admin key/);
    assert.match(said['c:secret'], /doesn't match its MAC/);
    const C = await relay(redisEnv(P), { tmp: T.dir, procs });
    assert.equal(await failing(C.base), 4, 'a cold start sees them');
    await settled(A.base, B.base, C.base);
    assert.equal((await typed(C.base, 'state')).length, 4, 'and reports nothing again');
    ok(await call(C.base, 'GET', '/api/admin/check', { token: m.carol.token }), 'nothing refused');
    await Promise.all([A.stop(), B.stop(), C.stop()]);
  });

  test('an older copy put back is reported: a member record with an older token, a channel with a member taken out', { timeout: 60000 }, async () => {
    const P = 'stale:';
    const A = await relay(redisEnv(P), { tmp: T.dir, procs });
    const m = await scene(A.base);
    const alice = lastOp(P, 'agent', (o) => o.a.id === m.alice.id);
    const sec = lastOp(P, 'channel', (o) => o.ch.name === 'secret');
    const t = await call(A.base, 'POST', '/api/me/token', { token: m.alice.token, body: {} });
    ok(t, "alice's new token");
    ok(await call(A.base, 'POST', '/api/channels/secret/members', { token: t.token, body: { remove: ['bob'] } }), 'bob taken out');
    await write(P, alice, sec); // the older copies, each with its own mark, put back
    assert.ok(await until(async () => (await typed(A.base, 'state')).length === 2), 'both reported');
    const events = await typed(A.base, 'state');
    assert.deepEqual(refs(events), [`a:${m.alice.id}`, 'c:secret'].sort());
    for (const e of events) assert.match(e.detail, /is an older copy \(from #\d+\) put back in the store/);
    assert.equal(await failing(A.base), 2);
    assert.equal((await call(A.base, 'GET', '/api/info', { token: m.alice.token })).status, 200, "nothing refused: alice's older token works again");
    await A.stop();
  });

  test("records a relay of 0.8.0 wrote are adopted once, by two instances starting at once; a store-holder's edits before it are adopted too, but for admins and keys", { timeout: 120000 }, async () => {
    const P = 'adopt:';
    const old = await released('v0.8.0', redisEnv(P));
    const m = await scene(old.base);
    await old.stop();
    const calm = 'adopt-calm:';
    const old2 = await released('v0.8.0', redisEnv(calm));
    await scene(old2.base);
    await old2.stop();
    // written into P before this release's first start
    const sec = lastOp(P, 'channel', (o) => o.ch.name === 'secret');
    const bob = lastOp(P, 'agent', (o) => o.a.id === m.bob.id);
    await write(P, { ...sec, ch: { ...sec.ch, members: [...sec.ch.members, m.carol.id] } }, { t: 'role', id: m.carol.id, admin: true }, { ...bob, a: { ...bob.a, keys: (await sealKeys()).pub } }, { t: 'policy', policy: { maxDepth: 10 } });
    const [A, B, C] = await Promise.all([relay(redisEnv(P), { tmp: T.dir, procs }), relay(redisEnv(P), { tmp: T.dir, procs }), relay(redisEnv(calm), { tmp: T.dir, procs })]);
    await settled(A.base, B.base);
    assert.equal((await typed(A.base, 'adopt')).length, 1, 'one adopt event, whichever instance wrote it');
    assert.equal(logOps(P).filter((o) => o.t === 'audit' && o.e.type === 'adopt').length, 1);
    assert.ok(await until(async () => (await typed(A.base, 'state')).length >= 2));
    await settled(A.base, B.base);
    assert.deepEqual(refs(await typed(A.base, 'state')), [`a:${m.bob.id}`, `r:${m.carol.id}`].sort());
    for (const x of [A, B]) assert.equal(await failing(x.base), 2);
    assert.equal((await typed(C.base, 'adopt')).length, 1, 'the untouched one: adopted');
    assert.equal(await failing(C.base), 0);
    assert.equal((await typed(C.base, 'state')).length, 0, 'and nothing reported');
    await Promise.all([A.stop(), B.stop(), C.stop()]);
  });

  test("a store-holder can't flood the audit log: at most 20 state events an hour, Sphere-wide, while the banner counts them all", { timeout: 60000 }, async () => {
    const P = 'flood:';
    const A = await relay(redisEnv(P), { tmp: T.dir, procs });
    const m = await members(A.base, ['alice']);
    const forged = Array.from({ length: 30 }, (_, i) => ({ t: 'channel', ch: { name: `forged-${i}`, kind: 'private', topic: '', createdBy: m.alice.id, createdAt: new Date().toISOString(), members: [m.alice.id] } }));
    await write(P, ...forged);
    assert.ok(await until(async () => (await failing(A.base)) === 30), 'all 30 are counted');
    assert.ok(await until(async () => (await typed(A.base, 'state')).length >= 20));
    ok(await call(A.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxDepth: 4 } }), 'a commit, which checks again');
    const B = await relay(redisEnv(P), { tmp: T.dir, procs }); // a cold start counts the budget from the chain
    await settled(A.base, B.base);
    assert.equal((await typed(A.base, 'state')).length, 20, 'twenty, no more, for now');
    assert.equal(await failing(B.base), 30);
    await Promise.all([A.stop(), B.stop()]);
  });

  test('obysphere status shows the banner: how many records fail, in plain words, and in --json', { timeout: 120000 }, async () => {
    const P = 'status:';
    const R = await relay(redisEnv(P), { tmp: T.dir, procs });
    const home = path.join(T.dir, 'profiles');
    fs.mkdirSync(path.join(T.dir, 'work'), { recursive: true });
    fs.mkdirSync(path.join(T.dir, 'home'), { recursive: true });
    const env = { PATH: process.env.PATH, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, LANG: 'C', OBYSPHERE_HOME: home, OBYSPHERE_APP_HOME: path.join(T.dir, 'app'), OBYSPHERE_NOTIFY_LOG: path.join(T.dir, 'notify.log'), OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_SERVICE_DRYRUN: '1', OBYSPHERE_SERVICE_DIR: path.join(T.dir, 'services'), OBYSPHERE_CHROME: '0' };
    const run = (bin, args) =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, [path.join(ROOT, bin), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        const t = setTimeout(() => p.kill(), 60000);
        p.on('close', (code) => (clearTimeout(t), resolve({ code, out })));
      });
    const j = await run('rep.mjs', ['join', `${R.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', path.join(T.dir, 'work')]);
    assert.equal(j.code, 0, j.out);
    let s = JSON.parse((await run('obysphere.mjs', ['status', '--json'])).out).profiles[0];
    assert.equal(s.relay.reachable, true, JSON.stringify(s));
    assert.deepEqual(s.relay.stateCheck, { mode: 'report', adopted: s.relay.stateCheck?.adopted, failing: 0 });
    assert.doesNotMatch((await run('obysphere.mjs', ['status'])).out, /records/);
    await write(P, { t: 'policy', policy: { maxDepth: 9 } });
    assert.ok(await until(async () => (await failing(R.base)) === 1));
    s = JSON.parse((await run('obysphere.mjs', ['status', '--json'])).out).profiles[0];
    assert.equal(s.relay.stateCheck.failing, 1);
    assert.match((await run('obysphere.mjs', ['status'])).out, /records +✗ 1 of the Sphere's records doesn't match what its admin key wrote: changed in its store, not through the Sphere\. Its admins see which in the audit log \(state events\)\. Reported only: nothing is refused\./);
    await R.stop();
  });
});

describe("the console's side panel", () => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const words = (stateCheck) => {
    const ctx = vm.createContext({ esc, S: { sphere: { stateCheck } } });
    vm.runInContext(`${fnSource('stateWords')}\nthis.out = stateWords();`, ctx);
    return ctx.out;
  };
  test('a row under Sealed: how many records changed in the store, with why in its title; nothing when none', () => {
    assert.match(fnSource('renderHealth'), /\$\{transportWords\(\)\}\$\{stateWords\(\)\}/, 'after the connection');
    assert.equal(words(undefined), '', 'an older relay says nothing');
    assert.equal(words({ mode: 'report', adopted: 2, failing: 0 }), '');
    assert.equal(words({ failing: 'many' }), '');
    assert.match(words({ mode: 'report', adopted: 2, failing: 1 }), /^<span class="health-row state-bad" title="One of this Sphere&#39;s records doesn&#39;t match what its admin key wrote: changed in its store, not through the Sphere\. Its admins see which in the Audit log \(state events\)\. Reported only: nothing is refused\.">1 record changed in the store<\/span>$/);
    assert.match(words({ mode: 'report', adopted: 2, failing: 3 }), />3 records changed in the store<\/span>$/);
  });
  test('the live `sphere` event carries the count, and the panel shows it at once', () => {
    const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.match(page, /sphere: \(d\) => \{[^\n]*d\?\.stateCheck[^\n]*renderHealth\(\)/);
    assert.match(page, /\.state-bad \{ color: var\(--danger\); \}/);
    assert.match(page, /admin: \[[^\]]*'adopt', 'state'[^\]]*\]/, 'the Audit log lists adopt and state events among the admin actions');
  });
});

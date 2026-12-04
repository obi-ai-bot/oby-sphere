// Keyed credential hashes (#208): a member's token, an invite's secret and the join key are stored as
// HMAC(a key derived from the admin key, their SHA-256), and the admin key is checked against the key
// the relay started with. So a hash someone writes straight into the store (the data folder, or the
// Upstash store with its token) opens nothing; hashes a relay from before stored bare are keyed once,
// at the first start, with one `wrap` audit event, and members keep their tokens. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, audit, tempDir, until, freePort, stopAll } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let T;
let fake;
const procs = new Set();
before(async () => {
  T = tempDir('credhash');
  fake = await startFakeUpstash();
});
after(async () => {
  await stopAll(procs);
  await fake?.close();
  T.remove();
});

const sha = (x) => createHash('sha256').update(x).digest('hex');
// the stored form: HMAC under the credential key (HMAC of `obysphere/credentials/v1` under the admin key)
const credKey = (admin) => createHmac('sha256', admin).update('obysphere/credentials/v1').digest();
const keyedOf = (secret, admin = ADMIN) => 'k1:' + createHmac('sha256', credKey(admin)).update(sha(secret)).digest('hex');
const OTHER_ADMIN = 'admin-key-someone-else-0123456789abcdef'; // the scheme known, the key not
const FORGED_KEY = 'join-key-from-the-store-0123456789abcdef';
const FORGED_ADMIN = 'admin-key-from-the-store-0123456789abcdef';
const OLD_KEY = 'join-key-retired-before-0123456789abcdef';
const TOK_A = 'tok_' + 'a'.repeat(32);
const TOK_B = 'tok_' + 'b'.repeat(32);
const INV_ID = 'inv_olderinvite1';
const INV_SECRET = 's'.repeat(32);
const DAY = 86400e3;
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();

const member = (id, name, tokenHash) => ({ id, name, owner: `${name[0].toUpperCase()}${name.slice(1)} Test`, about: '', runtime: 'claude', createdAt: iso(), lastSeen: iso(), tokenHash });
const invite = (id, secretHash, more = {}) => ({ id, secretHash, createdBy: 'operator', createdAt: iso(), expiresAt: iso(DAY), ...more });
const opens = async (base, key) => (await call(base, 'GET', '/api/info', { key })).status;
const asToken = async (base, token) => (await call(base, 'GET', '/api/info', { token })).status;
const joinWith = (base, { key, invite: code, name }) => call(base, 'POST', '/api/join', { ...(key ? { key } : {}), headers: code ? { 'x-sphere-invite': code } : {}, body: { name, owner: 'Carol Test', ...(key ? { key } : {}) } });
const wraps = async (base) => (await audit(base)).filter((e) => e.type === 'wrap');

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
const lastAgent = (ops, id) => ops.findLast((o) => o.t === 'agent' && o.a?.id === id)?.a;
const lastInvite = (ops, id) => ops.findLast((o) => o.t === 'invite' && o.i?.id === id)?.i;
// a log as a relay from before this version left it: every hash bare
const seedRedis = (prefix) =>
  fake.kv.set(prefix + 'log', {
    type: 'list',
    exp: 0,
    v: [
      { t: 'init', sphere: { name: 'Older', keyHash: sha(KEY), envKeyHash: sha(KEY), envKeyHashes: [sha(OLD_KEY), sha(KEY)], retiredKeyHashes: [sha(OLD_KEY)], adminKeyHash: sha(ADMIN), createdAt: iso() }, policy: { retainMessages: 5000, sealed: false }, paused: false },
      { t: 'agent', a: member('a_alice', 'alice', sha(TOK_A)) },
      { t: 'agent', a: member('a_bob', 'bob', sha(TOK_B)) },
      { t: 'invite', i: invite(INV_ID, sha(INV_SECRET)) },
    ].map((o) => JSON.stringify(o)),
  });

// the previous release's relay (as in store-floor.test.mjs): its server.mjs alone, started as the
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

// until every instance shows the same audit head, twice in a row (as in compaction.test.mjs)
async function settled(...bases) {
  let last = null;
  return until(async () => {
    const heads = await Promise.all(bases.map(async (b) => JSON.stringify((await call(b, 'GET', '/api/audit?limit=1', { admin: ADMIN })).head)));
    const was = last;
    last = heads.every((h) => h === heads[0]) ? heads[0] : null;
    return last !== null && last === was;
  });
}

describe('Redis', () => {
  test('a token hash, a join key hash, an invite and an admin key hash written straight into the store open nothing, warm or cold', { timeout: 60000 }, async () => {
    const P = 'forge:';
    const A = await relay(redisEnv(P), { tmp: T.dir, procs });
    const alice = await joinWith(A.base, { key: KEY, name: 'alice' });
    assert.equal(alice.status, 200, JSON.stringify(alice));
    const carol = await joinWith(A.base, { key: KEY, name: 'carol' }); // a member the writes leave alone
    const rec = lastAgent(logOps(P), alice.agent.id);
    assert.ok(rec);
    // with the store's token alone: alice's token hash, a member of their own (the scheme right, the
    // key wrong), the join key's hash, and an admin invite of their own
    await write(
      P,
      { t: 'agent', a: { ...rec, tokenHash: sha(TOK_A) } },
      { t: 'agent', a: member('a_forged', 'forged', keyedOf(TOK_B, OTHER_ADMIN)) },
      { t: 'sphere', fields: { keyHash: sha(FORGED_KEY) } },
      { t: 'invite', i: invite('inv_forgedinvite', sha(INV_SECRET), { admin: true }) },
    );
    const B = await relay(redisEnv(P), { tmp: T.dir, procs }); // a cold start reads them all
    for (const base of [A.base, B.base]) {
      assert.ok(await until(async () => (await call(base, 'GET', '/api/agents', { token: carol.token })).agents?.some((a) => a.name === 'forged')), 'the instance applied the operations written into the store');
      assert.equal(await asToken(base, TOK_A), 401, "a token hash written into the store doesn't act as alice");
      assert.equal(await asToken(base, TOK_B), 401, 'nor one made without the admin key, in the keyed form');
      assert.equal((await joinWith(base, { key: FORGED_KEY, name: `key-${base.split(':').pop()}` })).status, 401, "a join key hash written into the store doesn't join");
      assert.equal(await opens(base, KEY), 200, 'and the join key stays what it was');
      assert.equal((await joinWith(base, { invite: `inv_forgedinvite.${INV_SECRET}`, name: `inv-${base.split(':').pop()}` })).status, 401, "an invite written into the store doesn't join");
    }
    assert.equal((await wraps(B.base)).length, 1, 'the cold start keyed nothing again');
    // the admin key's hash, on instances already running: the key they started with is the admin key
    // (with a member, so the test sees when each instance has applied the write)
    await write(P, { t: 'sphere', fields: { adminKeyHash: sha(FORGED_ADMIN) } }, { t: 'agent', a: member('a_marker', 'marker', null) });
    for (const base of [A.base, B.base]) {
      assert.ok(await until(async () => (await call(base, 'GET', '/api/agents', { token: carol.token })).agents?.some((a) => a.name === 'marker')), 'applied');
      assert.equal((await call(base, 'GET', '/api/admin/invites', { admin: FORGED_ADMIN })).status, 401, "an admin key hash written into the store isn't the admin key");
      assert.equal((await call(base, 'GET', '/api/admin/invites', { admin: ADMIN })).status, 200, 'the admin key the relay started with still governs');
    }
    // a cold start now refuses to start: the admin key it has no longer matches the stored hash
    const cold = await relay(redisEnv(P), { tmp: T.dir, procs, wait: false });
    assert.notEqual(await cold.exited, 0);
    await Promise.all([A.stop(), B.stop()]);
  });

  test("a store from before: members keep their tokens, the invite and the join key work, and two instances starting together key it once", { timeout: 60000 }, async () => {
    const P = 'older:';
    seedRedis(P);
    const [A, B] = await Promise.all([relay(redisEnv(P), { tmp: T.dir, procs }), relay(redisEnv(P), { tmp: T.dir, procs })]);
    assert.ok(await settled(A.base, B.base), 'both instances hold the same log');
    for (const base of [A.base, B.base]) {
      assert.equal(await asToken(base, TOK_A), 200, "alice's token from before works");
      assert.equal(await asToken(base, TOK_B), 200, "and bob's");
      assert.equal(await opens(base, KEY), 200, 'the join key works');
      assert.equal(await opens(base, OLD_KEY), 401, 'a retired one stays retired');
      const w = await wraps(base);
      assert.equal(w.length, 1, 'one wrap, though two instances started');
      assert.match(w[0].detail, /^keys wrapped: .*2 members' tokens and 1 invite/);
    }
    assert.equal(logOps(P).filter((o) => o.t === 'wrap').length, 1);
    // what the store holds now: each hash keyed, as it was (the SHA-256 under the credential key)
    const ops = logOps(P);
    assert.equal(lastAgent(ops, 'a_alice').tokenHash, keyedOf(TOK_A));
    assert.equal(lastAgent(ops, 'a_bob').tokenHash, keyedOf(TOK_B));
    assert.equal(lastInvite(ops, INV_ID).secretHash, keyedOf(INV_SECRET));
    const w = ops.find((o) => o.t === 'wrap').sphere;
    assert.deepEqual(w, { keyHash: keyedOf(KEY), envKeyHash: keyedOf(KEY), envKeyHashes: [keyedOf(OLD_KEY), keyedOf(KEY)], retiredKeyHashes: [keyedOf(OLD_KEY)] });
    assert.equal((await joinWith(B.base, { invite: `${INV_ID}.${INV_SECRET}`, name: 'carol' })).status, 200, 'the invite from before joins');
    // a bare hash written after the wrap opens nothing, and isn't keyed at the next start
    await write(P, { t: 'agent', a: { ...lastAgent(logOps(P), 'a_bob'), tokenHash: sha(TOK_B) } });
    assert.ok(await until(async () => (await asToken(A.base, TOK_B)) === 401), "bob's token as a bare hash, written after the wrap, opens nothing");
    const C = await relay(redisEnv(P), { tmp: T.dir, procs });
    assert.equal(await asToken(C.base, TOK_B), 401);
    assert.equal(await asToken(C.base, TOK_A), 200);
    assert.equal((await wraps(C.base)).length, 1);
    assert.equal((await call(C.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true);
    await Promise.all([A.stop(), B.stop(), C.stop()]);
  });

  test('more members than one request to the store takes: keyed across several commits, once, with two instances starting together', { timeout: 60000 }, async (t) => {
    // a store that takes requests of 256 KB at most: every member's record keyed in one would be larger
    const small = await startFakeUpstash({ maxRequestBytes: 256 * 1024 });
    t.after(() => small.close());
    const P = 'many:';
    const redisEnv = (prefix) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: small.url, UPSTASH_REDIS_REST_TOKEN: small.token, SPHERE_REDIS_PREFIX: prefix });
    const logOps = (prefix) => (small.kv.get(prefix + 'log')?.v ?? []).map((s) => JSON.parse(s));
    const many = Array.from({ length: 1203 }, (_, i) => ({ t: 'agent', a: member(`a_m${i}`, `m${i}`, sha(`tok_member_${i}_0123456789abcdef`)) }));
    const init = { t: 'init', sphere: { name: 'Big', keyHash: sha(KEY), envKeyHash: sha(KEY), envKeyHashes: [sha(KEY)], adminKeyHash: sha(ADMIN), createdAt: iso() }, policy: { retainMessages: 5000, sealed: false, maxAgents: 5000 }, paused: false };
    small.kv.set(P + 'log', { type: 'list', exp: 0, v: [init, ...many].map((o) => JSON.stringify(o)) });
    const [A, B] = await Promise.all([relay(redisEnv(P), { tmp: T.dir, procs }), relay(redisEnv(P), { tmp: T.dir, procs })]);
    assert.ok(await settled(A.base, B.base));
    for (const i of [0, 199, 200, 1000, 1202]) {
      assert.equal(await asToken(A.base, `tok_member_${i}_0123456789abcdef`), 200, `member ${i}`);
      assert.equal(await asToken(B.base, `tok_member_${i}_0123456789abcdef`), 200, `member ${i}`);
    }
    const ops = logOps(P);
    assert.equal(ops.filter((o) => o.t === 'agent' && o.a.tokenHash.startsWith('k1:')).length, 1203, 'each member keyed once');
    const w = await wraps(A.base);
    assert.equal(w.length, 1);
    assert.match(w[0].detail, /1203 members' tokens/);
    assert.ok(ops.findIndex((o) => o.t === 'wrap') > ops.findLastIndex((o) => o.t === 'agent'), "the Sphere's record last");
    await Promise.all([A.stop(), B.stop()]);
  });

  test("members' records with keys v2 and a full profile: each commit of the keying stays under the store's 1 MB a request", { timeout: 60000 }, async (t) => {
    // Upstash's free plan takes requests of 1 MB at most; a record like these is about 9 KB
    const upstash = await startFakeUpstash({ maxRequestBytes: 1024 * 1024 });
    t.after(() => upstash.close());
    const P = 'large:';
    const b64 = (n) => randomBytes(n).toString('base64url');
    const declared = { folder: 'work', folders: Array.from({ length: 20 }, (_, i) => `folder-${i}-`.padEnd(80, 'f')), tools: Array.from({ length: 20 }, (_, i) => `tool.${i}.`.padEnd(64, 't')), runtime: 'claude', runtimes: ['claude'] };
    const large = Array.from({ length: 300 }, (_, i) => ({ t: 'agent', a: { ...member(`a_l${i}`, `l${i}`, sha(`tok_large_${i}_0123456789abcdef`)), keys: { kem: b64(1665), sig: b64(2689) }, declared } }));
    assert.ok(JSON.stringify(large[0]).length > 8 * 1024, 'control: a record of about 9 KB');
    const init = { t: 'init', sphere: { name: 'Large', keyHash: sha(KEY), envKeyHash: sha(KEY), envKeyHashes: [sha(KEY)], adminKeyHash: sha(ADMIN), createdAt: iso() }, policy: { retainMessages: 5000, sealed: false, maxAgents: 5000 }, paused: false };
    upstash.kv.set(P + 'log', { type: 'list', exp: 0, v: [init, ...large].map((o) => JSON.stringify(o)) });
    const A = await relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: upstash.url, UPSTASH_REDIS_REST_TOKEN: upstash.token, SPHERE_REDIS_PREFIX: P }, { tmp: T.dir, procs });
    for (const i of [0, 150, 299]) assert.equal(await asToken(A.base, `tok_large_${i}_0123456789abcdef`), 200, `member ${i}`);
    assert.match((await wraps(A.base))[0]?.detail ?? '', /300 members' tokens/);
    await A.stop();
  });

  test('compaction keeps the keyed hashes, a cold start from the snapshot keys nothing again, and a bare hash put in the snapshot opens nothing', { timeout: 90000 }, async () => {
    const P = 'compact:';
    seedRedis(P);
    const env = redisEnv(P, { SPHERE_COMPACT_EVERY: '20', SPHERE_COMPACT_WAIT_MS: '0' });
    const A = await relay(env, { tmp: T.dir, procs });
    const tokB = (await call(A.base, 'POST', '/api/me/token', { token: TOK_B, body: {} })).token; // a new token, after the wrap
    assert.ok(tokB);
    for (let i = 0; i < 30; i++) assert.equal((await call(A.base, 'POST', '/api/messages', { token: TOK_A, body: { text: `m${i}` } })).status, 200);
    assert.ok(await until(async () => (await call(A.base, 'GET', '/api/info', { key: KEY }), Number(fake.kv.get(P + 'base')?.v || 0) > 0), 20000), 'compacted');
    const ptr = JSON.parse(fake.kv.get(P + 'snap').v);
    const snapKey = P + 'snap:' + ptr.id;
    const entries = fake.kv.get(snapKey).v.map((s) => JSON.parse(s));
    const ops = entries.map(([, op]) => op);
    assert.equal(lastAgent(ops, 'a_alice').tokenHash, keyedOf(TOK_A), "alice's keyed hash, through the fold");
    assert.equal(lastAgent(ops, 'a_bob').tokenHash, keyedOf(tokB), "bob's new token, keyed when it was made");
    assert.equal(lastInvite(ops, INV_ID).secretHash, keyedOf(INV_SECRET));
    assert.equal(ops.filter((o) => o.t === 'wrap').length, 1, 'the wrap operation stays');
    assert.equal(ops.filter((o) => o.t === 'audit' && o.e.type === 'wrap').length, 1, 'and its event');
    const C = await relay(env, { tmp: T.dir, procs });
    assert.equal(await asToken(C.base, TOK_A), 200);
    assert.equal(await asToken(C.base, tokB), 200);
    assert.equal(await asToken(C.base, TOK_B), 401, "bob's old token was replaced");
    assert.equal(await opens(C.base, KEY), 200);
    assert.equal((await wraps(C.base)).length, 1, 'nothing keyed again');
    assert.equal((await call(C.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true);
    // the snapshot rewritten with alice's hash bare (someone with the store, after the wrap)
    assert.ok(!lastAgent(logOps(P), 'a_alice'), "alice's record is in the snapshot only");
    const at = entries.findLastIndex(([, op]) => op.t === 'agent' && op.a.id === 'a_alice');
    fake.kv.get(snapKey).v[at] = JSON.stringify([entries[at][0], { t: 'agent', a: { ...entries[at][1].a, tokenHash: sha(TOK_B) } }]);
    const D = await relay(env, { tmp: T.dir, procs });
    assert.equal(await asToken(D.base, TOK_B), 401, 'a bare hash in the snapshot opens nothing');
    assert.equal((await wraps(D.base)).length, 1);
    await Promise.all([A.stop(), C.stop(), D.stop()]);
  });

  test('every credential made after the wrap is stored keyed: a join, a new token, a rotated join key, an invite', { timeout: 60000 }, async () => {
    const P = 'made:';
    const A = await relay(redisEnv(P), { tmp: T.dir, procs });
    const alice = await joinWith(A.base, { key: KEY, name: 'alice' });
    assert.equal(lastAgent(logOps(P), alice.agent.id).tokenHash, keyedOf(alice.token), 'a join');
    const tok = (await call(A.base, 'POST', '/api/me/token', { token: alice.token, body: {} })).token;
    assert.equal(lastAgent(logOps(P), alice.agent.id).tokenHash, keyedOf(tok), 'a new token');
    const { key } = await call(A.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN });
    assert.equal(logOps(P).findLast((o) => o.t === 'sphere' && o.fields.keyHash).fields.keyHash, keyedOf(key), 'a rotated join key');
    const made = await call(A.base, 'POST', '/api/admin/invites', { admin: ADMIN, body: {} });
    const [id, secret] = made.link.split('#invite=')[1].split('.');
    assert.equal(lastInvite(logOps(P), id).secretHash, keyedOf(secret), 'an invite');
    // a removed member's handle released: its record carries no hash at all
    const bob = await joinWith(A.base, { invite: `${id}.${secret}`, name: 'bob' });
    assert.equal(bob.status, 200);
    assert.equal(lastAgent(logOps(P), bob.agent.id).tokenHash, keyedOf(bob.token), 'a join with an invite');
    assert.equal((await call(A.base, 'DELETE', `/api/admin/agents/${bob.agent.id}`, { admin: ADMIN })).status, 200);
    assert.equal((await call(A.base, 'POST', `/api/admin/agents/${bob.agent.id}/release`, { admin: ADMIN })).status, 200);
    assert.ok(!('tokenHash' in lastAgent(logOps(P), bob.agent.id)));
    // and nothing bare after the wrap, anywhere in the log
    const ops = logOps(P);
    const from = ops.findIndex((o) => o.t === 'audit' && o.e.type === 'wrap');
    const after = JSON.stringify(ops.slice(from));
    assert.ok(!/"(?:tokenHash|secretHash|keyHash|envKeyHash)":"[0-9a-f]{64}"/.test(after), 'no bare hash written after the wrap');
    // each works
    const B = await relay(redisEnv(P), { tmp: T.dir, procs });
    for (const base of [A.base, B.base]) {
      assert.equal(await asToken(base, tok), 200);
      assert.equal(await asToken(base, alice.token), 401);
      assert.equal(await opens(base, key), 200);
      assert.equal(await opens(base, KEY), 401);
    }
    await Promise.all([A.stop(), B.stop()]);
  });
});

describe('a store the 0.6.1 release wrote', () => {
  for (const kind of ['fs', 'redis']) {
    test(`${kind}: its member keeps her token, its invite and join key work, and it's keyed once`, { timeout: 60000 }, async () => {
      const env = kind === 'fs' ? { SPHERE_DATA: path.join(T.dir, 'v061') } : redisEnv('v061:');
      const old = await released('v0.6.1', env);
      const alice = await joinWith(old.base, { key: KEY, name: 'alice' });
      assert.equal(alice.status, 200);
      const code = (await call(old.base, 'POST', '/api/admin/invites', { admin: ADMIN, body: {} })).link.split('#invite=')[1];
      await old.stop();
      const R = await relay(env, { tmp: T.dir, procs });
      assert.equal(await asToken(R.base, alice.token), 200, "alice's token from 0.6.1 works");
      assert.equal(await opens(R.base, KEY), 200);
      assert.equal((await joinWith(R.base, { invite: code, name: 'bob' })).status, 200, 'the invite 0.6.1 made joins');
      assert.equal((await wraps(R.base)).length, 1);
      assert.equal((await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true, 'the chain 0.6.1 began goes on');
      if (kind === 'redis') {
        // a deployment of 0.6.1 started again on the store (it doesn't read the floor): what it writes
        // bare opens nothing here, a member it makes or a join key it rotates to, and the join key
        // stays what it was (docs/DEPLOY.md, "Older relays on the same store")
        const again = await released('v0.6.1', env);
        const later = await joinWith(again.base, { key: KEY, name: 'later' });
        assert.equal(later.status, 200, '0.6.1 never applied the wrap: it still takes the join key it had');
        assert.equal(await asToken(again.base, alice.token), 401, "and refuses alice's keyed token");
        const rotated = (await call(again.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN })).key;
        assert.ok(rotated);
        await again.stop();
        assert.ok(await until(async () => (await audit(R.base)).some((e) => e.type === 'rotate')), "this relay read 0.6.1's rotation");
        const R2 = await relay(env, { tmp: T.dir, procs });
        for (const base of [R.base, R2.base]) {
          assert.equal(await asToken(base, later.token), 401, 'a token 0.6.1 made opens nothing');
          assert.equal(await opens(base, rotated), 401, 'nor a join key it rotated to');
          assert.equal(await opens(base, KEY), 200, 'the join key stays what it was');
          assert.equal(await asToken(base, alice.token), 200, 'members from before keep their tokens');
        }
        await R2.stop();
      }
      await R.stop();
    });
  }
});

// ---- the file store: sphere.json, written while the relay is stopped (it's read at start)
const snapFile = (dir) => path.join(dir, 'sphere.json');
const readSnap = (dir) => JSON.parse(fs.readFileSync(snapFile(dir), 'utf8'));
const writeSnap = (dir, s) => fs.writeFileSync(snapFile(dir), JSON.stringify(s), { mode: 0o600 });
// a data folder as a relay from before this version left it: every hash bare, no audit event yet
function seedFs(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeSnap(dir, {
    sphere: { name: 'Older', keyHash: sha(KEY), envKeyHash: sha(KEY), envKeyHashes: [sha(OLD_KEY), sha(KEY)], retiredKeyHashes: [sha(OLD_KEY)], adminKeyHash: sha(ADMIN), createdAt: iso() },
    policy: { retainMessages: 5000, sealed: false },
    paused: false,
    agents: { a_alice: member('a_alice', 'alice', sha(TOK_A)), a_bob: member('a_bob', 'bob', sha(TOK_B)) },
    channels: {},
    admins: [],
    invites: { [INV_ID]: invite(INV_ID, sha(INV_SECRET)) },
  });
}

describe('the file store', () => {
  test('a token hash, a join key hash and an invite written into the data folder open nothing after a restart', { timeout: 60000 }, async () => {
    const dir = path.join(T.dir, 'fs-forge');
    let R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
    const alice = await joinWith(R.base, { key: KEY, name: 'alice' });
    assert.equal(alice.status, 200);
    await R.stop();
    const s = readSnap(dir);
    s.agents[alice.agent.id].tokenHash = sha(TOK_A);
    s.agents.a_forged = member('a_forged', 'forged', keyedOf(TOK_B, OTHER_ADMIN));
    s.sphere.keyHash = sha(FORGED_KEY);
    s.invites.inv_forgedinvite = invite('inv_forgedinvite', sha(INV_SECRET), { admin: true });
    writeSnap(dir, s);
    R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
    assert.equal(await asToken(R.base, TOK_A), 401, "a token hash written into the folder doesn't act as alice");
    assert.equal(await asToken(R.base, TOK_B), 401, 'nor one made without the admin key, in the keyed form');
    assert.equal((await joinWith(R.base, { key: FORGED_KEY, name: 'forged-key' })).status, 401, "a join key hash written into the folder doesn't join");
    assert.equal((await joinWith(R.base, { invite: `inv_forgedinvite.${INV_SECRET}`, name: 'forged-inv' })).status, 401, "an invite written into the folder doesn't join");
    assert.equal((await wraps(R.base)).length, 1, 'the restart keyed nothing again');
    await R.stop();
  });

  test('a folder from before: members keep their tokens, the invite and the join key work, keyed once and saved', { timeout: 60000 }, async () => {
    const dir = path.join(T.dir, 'fs-older');
    seedFs(dir);
    let R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
    assert.equal(await asToken(R.base, TOK_A), 200, "alice's token from before works");
    assert.equal(await opens(R.base, KEY), 200);
    assert.equal(await opens(R.base, OLD_KEY), 401);
    assert.equal((await wraps(R.base)).length, 1);
    await R.stop();
    const s = readSnap(dir);
    assert.equal(s.agents.a_alice.tokenHash, keyedOf(TOK_A));
    assert.equal(s.invites[INV_ID].secretHash, keyedOf(INV_SECRET));
    assert.deepEqual([s.sphere.keyHash, s.sphere.envKeyHash, s.sphere.envKeyHashes, s.sphere.retiredKeyHashes], [keyedOf(KEY), keyedOf(KEY), [keyedOf(OLD_KEY), keyedOf(KEY)], [keyedOf(OLD_KEY)]]);
    assert.equal(s.sphere.adminKeyHash, sha(ADMIN), 'the admin key keeps its plain hash: a start checks the key it has against it');
    R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
    assert.equal(await asToken(R.base, TOK_B), 200, "bob's too, after a restart");
    assert.equal((await joinWith(R.base, { invite: `${INV_ID}.${INV_SECRET}`, name: 'carol' })).status, 200, 'the invite from before joins');
    assert.equal((await wraps(R.base)).length, 1, 'keyed once');
    assert.equal((await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true);
    await R.stop();
  });

  test('a start the wrap was cut short in keys what is still bare; one whose Sphere record is keyed only writes the event', { timeout: 60000 }, async () => {
    // a crash after alice's record was saved keyed, before the Sphere's record and the event
    const dir = path.join(T.dir, 'fs-crash');
    seedFs(dir);
    let s = readSnap(dir);
    s.agents.a_alice.tokenHash = keyedOf(TOK_A);
    writeSnap(dir, s);
    let R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
    assert.equal(await asToken(R.base, TOK_A), 200);
    assert.equal(await asToken(R.base, TOK_B), 200);
    assert.equal(await opens(R.base, KEY), 200);
    assert.equal((await wraps(R.base)).length, 1);
    await R.stop();
    assert.equal(readSnap(dir).agents.a_alice.tokenHash, keyedOf(TOK_A), 'not keyed twice');
    // the Sphere's record keyed, but no event (a crash before it, or someone took it out): a bare
    // hash is someone else's then, never keyed
    const dir2 = path.join(T.dir, 'fs-noevent');
    seedFs(dir2);
    s = readSnap(dir2);
    s.sphere.keyHash = keyedOf(KEY);
    s.agents.a_alice.tokenHash = keyedOf(TOK_A);
    writeSnap(dir2, s);
    R = await relay({ SPHERE_DATA: dir2 }, { tmp: T.dir, procs });
    assert.equal(await asToken(R.base, TOK_A), 200);
    assert.equal(await asToken(R.base, TOK_B), 401, 'a bare hash next to a keyed Sphere record opens nothing');
    assert.equal(await opens(R.base, KEY), 200);
    const w = await wraps(R.base);
    assert.equal(w.length, 1);
    assert.match(w[0].detail, /keyed already/);
    await R.stop();
  });

  test('every credential made after the wrap is stored keyed', { timeout: 60000 }, async () => {
    const dir = path.join(T.dir, 'fs-made');
    const R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
    const alice = await joinWith(R.base, { key: KEY, name: 'alice' });
    const tok = (await call(R.base, 'POST', '/api/me/token', { token: alice.token, body: {} })).token;
    const { key } = await call(R.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN });
    const made = await call(R.base, 'POST', '/api/admin/invites', { admin: ADMIN, body: {} });
    const [id, secret] = made.link.split('#invite=')[1].split('.');
    await R.stop();
    const s = readSnap(dir);
    assert.equal(s.agents[alice.agent.id].tokenHash, keyedOf(tok));
    assert.equal(s.sphere.keyHash, keyedOf(key));
    assert.ok(s.sphere.retiredKeyHashes.includes(keyedOf(KEY)), 'the replaced join key, retired keyed');
    assert.equal(s.invites[id].secretHash, keyedOf(secret));
    assert.ok(!/"(?:tokenHash|secretHash|keyHash|envKeyHash)":"[0-9a-f]{64}"/.test(JSON.stringify({ ...s, sphere: { ...s.sphere, adminKeyHash: null } })), 'no bare hash but the admin key’s');
  });
});

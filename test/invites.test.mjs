// Invites (#127, option A): a link that works once, expires, and can be revoked. No email, name or
// handle: whoever uses it picks theirs, as with the join key. Checked here: who may make, list and
// revoke them; the link in the first answer only (the store keeps a hash, the list and the audit log
// no secret); one join per invite, the first winning across Redis instances; wrong secrets refused
// and counted like wrong keys; expiry, revoking, `admin: true`; GET /api/info with an invite; the
// `join: "key" | "invites"` switch; both stores across a restart (and a Redis compaction); the CLI
// (`admin invite`, `invites`, `uninvite`, `policy --join`, `join` with an invite link); the console's
// proxy (it keeps no link); and the console page's invite functions, run in vm. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startFakeUpstash } from './fake-upstash.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';
import { fnSource, constSource } from './accessibility-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const KEY = 'join-key-invite-tests-0123456789';
const ADMIN = 'admin-key-invite-tests-0123456789';
const CODE = /#invite=(inv_[A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{22,128})$/;
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
// the stored form (#208): keyed under a key derived from the admin key
const keyed = (x) => 'k1:' + crypto.createHmac('sha256', crypto.createHmac('sha256', ADMIN).update('obysphere/credentials/v1').digest()).update(sha(x)).digest('hex');

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `sphere-invites-${name}-`)));

async function startRelay({ data, env = {} }) {
  const port = await freePort();
  // SPHERE_TRUST_PROXY: each test says which address it calls from (x-forwarded-for), so one test's
  // wrong secrets and joins don't use up another's limits
  const p = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', ...(data ? ['--data', data] : [])], {
    env: { ...process.env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_STORE: 'fs', SPHERE_TRUST_PROXY: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => { log += d; if (process.env.SPHERE_TEST_DEBUG) process.stderr.write(`[relay ${port}] ${d}`); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/healthz')).ok) return { proc: p, base, log: () => log }; } catch {}
    await sleep(100);
  }
  throw new Error('the relay did not start');
}
const stop = (proc) => new Promise((resolve) => { if (proc.exitCode !== null) return resolve(); proc.once('exit', resolve); proc.kill(); });

function caller(baseOf) {
  return async (method, url, { token, key, admin, invite, body, headers = {}, at, ip = '10.1.0.1' } = {}) => {
    const h = { 'x-forwarded-for': ip, ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (key) h['x-sphere-key'] = key;
    if (admin) h['x-admin-key'] = admin;
    if (invite) h['x-sphere-invite'] = invite;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch((at || baseOf()) + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let j = {};
    try { j = JSON.parse(text); } catch {}
    return { status: r.status, text, ...j };
  };
}
// the code a link carries: inv_….<secret>
const codeOf = (link) => { const m = CODE.exec(String(link)); assert.ok(m, `an invite link: ${link}`); return { code: `${m[1]}.${m[2]}`, id: m[1], secret: m[2] }; };

describe('invites on the relay (fs store)', () => {
  let relay, dir, alice, bob;
  const call = caller(() => relay.base);
  const join = (invite, name, extra = {}) => call('POST', '/api/join', { invite, body: { name, owner: `${name[0].toUpperCase()}${name.slice(1)} Test`, ...extra }, ip: extra.ip || '10.1.0.2' });

  before(async () => {
    dir = tmp('fs');
    relay = await startRelay({ data: dir });
    alice = await call('POST', '/api/join', { body: { key: KEY, name: 'alice', owner: 'Alice Test' } });
    bob = await call('POST', '/api/join', { body: { key: KEY, name: 'bob', owner: 'Bob Test' } });
    assert.equal((await call('POST', '/api/admin/claim', { token: alice.token, admin: ADMIN })).status, 200);
  });
  after(async () => {
    if (relay) await stop(relay.proc);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an admin member and the admin key make invites; a member who isn’t an admin can’t make, list or revoke them', async () => {
    const mine = await call('POST', '/api/admin/invites', { token: alice.token, body: {} });
    assert.equal(mine.status, 200, mine.text);
    const { id } = codeOf(mine.link);
    assert.ok(mine.link.startsWith(`${relay.base}/#invite=`), 'on the address the admin called');
    assert.equal(mine.invite.id, id);
    assert.equal(mine.invite.state, 'open');
    assert.equal(mine.invite.createdBy, alice.agent.id);
    assert.equal(mine.invite.admin, false);
    // a week, unless set
    const left = Date.parse(mine.invite.expiresAt) - Date.now();
    assert.ok(left > 6.9 * 86400e3 && left <= 7 * 86400e3, `${left}`);
    for (const k of ['handle', 'owner', 'bot', 'email', 'secretHash']) assert.ok(!(k in mine.invite), `no ${k}`);
    const byKey = await call('POST', '/api/admin/invites', { admin: ADMIN, body: { note: 'from the operator' } });
    assert.equal(byKey.status, 200, byKey.text);
    assert.equal(byKey.invite.createdBy, 'operator');
    assert.equal((await call('POST', '/api/admin/invites', { token: bob.token, body: {} })).status, 403);
    assert.equal((await call('GET', '/api/admin/invites', { token: bob.token })).status, 403);
    assert.equal((await call('DELETE', `/api/admin/invites/${id}`, { token: bob.token })).status, 403);
    assert.equal((await call('POST', '/api/admin/invites', { key: KEY, body: {} })).status, 403, 'the join key only joins');
    assert.equal((await call('POST', '/api/admin/invites', { body: {} })).status, 401);
  });

  test('expiresIn, admin and note are checked; the note is for the admins’ list, cut to 80 characters', async () => {
    for (const body of [{ expiresIn: 59 }, { expiresIn: 30 * 86400 + 1 }, { expiresIn: 3600.5 }, { expiresIn: '3600' }, { admin: 'yes' }, { note: 42 }]) {
      const r = await call('POST', '/api/admin/invites', { token: alice.token, body });
      assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
    }
    const r = await call('POST', '/api/admin/invites', { token: alice.token, body: { expiresIn: 3600, note: `for the new designer ${'x'.repeat(200)}` } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.invite.note.length, 80);
    assert.ok(r.invite.note.startsWith('for the new designer'));
    assert.ok(Math.abs(Date.parse(r.invite.expiresAt) - Date.now() - 3600e3) < 60e3);
    // anything about a person is ignored: an invite isn't one
    const extra = await call('POST', '/api/admin/invites', { token: alice.token, body: { handle: 'carol', owner: 'Carol Test', email: 'carol@example.com', bot: true } });
    assert.equal(extra.status, 200);
    assert.ok(!/carol/i.test(JSON.stringify(extra.invite)), JSON.stringify(extra.invite));
    assert.ok(!fs.readFileSync(path.join(dir, 'sphere.json'), 'utf8').includes('carol@example.com'));
  });

  test('an invite joins once, under the handle and name the joiner picks; a second use is refused', async () => {
    const made = await call('POST', '/api/admin/invites', { token: alice.token, body: { note: 'for Carol' } });
    const { code, id } = codeOf(made.link);
    const carol = await join(code, 'carol');
    assert.equal(carol.status, 200, carol.text);
    assert.equal(carol.agent.name, 'carol');
    assert.equal(carol.agent.owner, 'Carol Test');
    assert.equal(carol.agent.admin, false);
    assert.equal((await call('GET', '/api/info', { token: carol.token })).me.name, 'carol', 'its own token reads');
    const again = await join(code, 'dave');
    assert.equal(again.status, 401);
    assert.equal(again.code, 'invite_used');
    assert.match(again.error, /This invite was already used: ask whoever invited you for a new one/);
    assert.equal((await call('GET', '/api/agents', { token: alice.token })).agents.filter((a) => a.name === 'dave').length, 0);
    const { invites } = await call('GET', '/api/admin/invites', { token: alice.token });
    const it = invites.find((i) => i.id === id);
    assert.equal(it.state, 'used');
    assert.equal(it.usedBy, carol.agent.id, 'who used it: how an admin sees a link used by the wrong person');
    assert.ok(it.usedAt);
    assert.equal(it.note, 'for Carol');
    // the join is audited with who made the invite
    const au = await call('GET', '/api/audit?limit=1000', { token: alice.token });
    assert.ok(au.events.some((e) => e.type === 'join' && e.actor === carol.agent.id && /carol joined, representing Carol Test, with an invite from alice$/.test(e.detail)));
    assert.ok(au.events.some((e) => e.type === 'invite' && e.ref === id && /used: carol joined with it \(for Carol\)/.test(e.detail)));
    // a used invite can't be revoked: its member is removed instead
    const rv = await call('DELETE', `/api/admin/invites/${id}`, { token: alice.token });
    assert.equal(rv.status, 409);
    assert.match(rv.error, /already used \(by @carol\)/);
  });

  test('the handle rules are the join key’s: taken, a removed member’s, too short', async () => {
    const { code } = codeOf((await call('POST', '/api/admin/invites', { token: alice.token, body: {} })).link);
    assert.equal((await join(code, 'bob')).status, 409, 'taken');
    assert.equal((await join(code, 'x')).status, 400, 'too short');
    // refused joins don't spend it
    assert.equal((await join(code, 'erin')).status, 200);
  });

  test('a wrong secret is refused and counted like a wrong key: audited, then rate-limited', async () => {
    const { id } = codeOf((await call('POST', '/api/admin/invites', { token: alice.token, body: {} })).link);
    const wrong = `${id}.${'A'.repeat(32)}`;
    const r = await join(wrong, 'mallory', { ip: '10.9.0.1' });
    assert.equal(r.status, 401);
    assert.equal(r.code, 'unauthorized');
    assert.match(r.error, /That invite doesn't open this Sphere/);
    assert.equal((await join(`inv_nosuchinvite.${'B'.repeat(32)}`, 'mallory', { ip: '10.9.0.1' })).status, 401, 'an invite that isn’t there');
    const au = await call('GET', '/api/audit?limit=1000', { token: alice.token });
    assert.ok(au.events.some((e) => e.type === 'deny' && /unauthorized: a join with a wrong invite/.test(e.detail)), 'audited as a wrong key is');
    assert.ok(!au.events.some((e) => /10\.9\.0\.1/.test(e.detail || '')), 'never with the address it came from');
    // wrong invites shown to GET /api/info from one address: refused once past the failed attempts a minute
    let last;
    for (let i = 0; i < 40; i++) {
      last = await call('GET', '/api/info', { invite: `${id}.${'C'.repeat(31)}${i % 10}`, ip: '10.9.0.2' });
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429, 'rate-limited');
    // the right one, from that address, is refused too until the minute passes; from another, it works
    assert.equal((await call('GET', '/api/info', { invite: wrong, ip: '10.9.0.2' })).status, 429);
    assert.equal((await call('GET', '/api/agents', { token: alice.token, ip: '10.9.0.3' })).status, 200);
  });

  test('a revoked invite no longer joins, nor opens the front door', async () => {
    const made = await call('POST', '/api/admin/invites', { token: alice.token, body: { note: 'sent to the wrong chat' } });
    const { code, id } = codeOf(made.link);
    assert.equal((await call('GET', '/api/info', { invite: code })).status, 200);
    const rv = await call('DELETE', `/api/admin/invites/${id}`, { token: alice.token });
    assert.equal(rv.status, 200, rv.text);
    assert.equal(rv.invite.state, 'revoked');
    assert.equal((await call('DELETE', `/api/admin/invites/${id}`, { token: alice.token })).status, 200, 'revoking again is fine');
    const r = await join(code, 'frank');
    assert.equal(r.status, 401);
    assert.equal(r.code, 'invite_revoked');
    const info = await call('GET', '/api/info', { invite: code });
    assert.equal(info.status, 401);
    assert.equal(info.code, 'invite_revoked');
    assert.equal((await call('DELETE', '/api/admin/invites/inv_nosuchinvite', { token: alice.token })).status, 404);
    const au = await call('GET', '/api/audit?limit=1000', { token: alice.token });
    assert.equal(au.events.filter((e) => e.type === 'invite' && e.ref === id && /revoked: it no longer joins \(sent to the wrong chat\) · by alice$/.test(e.detail)).length, 1, 'audited once');
  });

  test('admin: true makes whoever joins with it an admin, in the same commit', async () => {
    const made = await call('POST', '/api/admin/invites', { admin: ADMIN, body: { admin: true, note: 'a second admin' } });
    assert.equal(made.invite.admin, true);
    const gina = await join(codeOf(made.link).code, 'gina');
    assert.equal(gina.status, 200, gina.text);
    assert.equal(gina.agent.admin, true);
    const info = await call('GET', '/api/info', { token: gina.token });
    assert.equal(info.admin, true, 'no claim, no admin key');
    assert.equal((await call('GET', '/api/admin/invites', { token: gina.token })).status, 200);
    const au = await call('GET', '/api/audit?limit=1000', { token: alice.token });
    const join_ = au.events.find((e) => e.type === 'join' && e.actor === gina.agent.id);
    const role = au.events.find((e) => e.type === 'role' && e.target === gina.agent.id);
    assert.match(join_.detail, /with an invite from the admin key$/);
    assert.match(role.detail, /gina is an admin now: joined with an admin invite from the admin key/);
    assert.equal(role.seq, join_.seq + 2, 'join, invite used, role: one commit');
  });

  test('GET /api/info with an open invite: the front door’s words and until when; nothing else reads with it', async () => {
    const made = await call('POST', '/api/admin/invites', { token: alice.token, body: { note: 'only for admins' } });
    const { code } = codeOf(made.link);
    const info = await call('GET', '/api/info', { invite: code });
    assert.equal(info.status, 200, info.text);
    assert.deepEqual(info.sphere, { name: 'Obysphere', policy: { sealed: false } });
    assert.equal(info.me, null);
    assert.equal(info.admin, false);
    assert.deepEqual(info.invite, { expiresAt: made.invite.expiresAt });
    assert.ok(!info.text.includes('only for admins'), 'the note is the admins’');
    for (const url of ['/api/agents', '/api/messages', '/api/channels', '/api/audit', '/api/stats', '/api/files', '/api/admin/invites']) {
      const r = await call('GET', url, { invite: code });
      assert.equal(r.status, 401, `${url}: ${r.status}`);
    }
  });

  test('the switch: with join "invites" the join key no longer joins but still opens the front door; only an admin sets it', async () => {
    assert.equal((await call('GET', '/api/info', { token: alice.token })).sphere.policy.join, 'key', 'the join key joins, by default');
    assert.equal((await call('POST', '/api/admin/policy', { token: bob.token, body: { join: 'invites' } })).status, 403);
    assert.equal((await call('POST', '/api/admin/policy', { token: alice.token, body: { join: 'nobody' } })).status, 400);
    const r = await call('POST', '/api/admin/policy', { token: alice.token, body: { join: 'invites' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.policy.join, 'invites');
    try {
      const k = await call('POST', '/api/join', { body: { key: KEY, name: 'henry' }, ip: '10.2.0.1' });
      assert.equal(k.status, 403);
      assert.equal(k.code, 'invite_required');
      assert.equal(k.error, 'This Sphere takes invites only: ask an admin for one.');
      const h = await call('POST', '/api/join', { key: KEY, body: { name: 'henry' }, ip: '10.2.0.1' });
      assert.equal(h.code, 'invite_required', 'in a header too');
      const door = await call('GET', '/api/info', { key: KEY });
      assert.equal(door.status, 200, 'the key still opens the front door');
      assert.deepEqual(door.sphere, { name: 'Obysphere', policy: { sealed: false, join: 'invites' } }, 'which says the key no longer joins');
      // a wrong key is still a wrong key
      assert.equal((await call('POST', '/api/join', { body: { key: 'not-the-key-0123456789abcdef', name: 'henry' }, ip: '10.2.0.2' })).status, 401);
      const { code } = codeOf((await call('POST', '/api/admin/invites', { token: alice.token, body: {} })).link);
      assert.equal((await join(code, 'henry')).status, 200, 'an invite joins');
      const au = await call('GET', '/api/audit?limit=1000', { token: alice.token });
      assert.ok(au.events.some((e) => e.type === 'policy' && /joining: invites only, the join key no longer joins · by alice$/.test(e.detail)));
      assert.ok(au.events.some((e) => e.type === 'deny' && /invite_required: a join with the join key/.test(e.detail)));
      assert.ok(!au.events.some((e) => /10\.2\.0\.1/.test(e.detail || '')), 'never with the address it came from');
    } finally {
      assert.equal((await call('POST', '/api/admin/policy', { token: alice.token, body: { join: 'key' } })).policy.join, 'key');
    }
    assert.equal((await call('POST', '/api/join', { body: { key: KEY, name: 'iris' }, ip: '10.2.0.3' })).status, 200, 'the key joins again');
    assert.deepEqual((await call('GET', '/api/info', { key: KEY })).sphere, { name: 'Obysphere', policy: { sealed: false } });
  });

  test('the secret is in the first answer only: the store keeps its hash, the list and the audit log no secret', async () => {
    const made = await call('POST', '/api/admin/invites', { token: alice.token, body: {} });
    const { secret, id } = codeOf(made.link);
    const list = await call('GET', '/api/admin/invites', { token: alice.token });
    assert.ok(!list.text.includes(secret));
    assert.ok(list.invites.every((i) => !('secretHash' in i)), 'not even its hash');
    const au = await call('GET', '/api/audit?limit=1000', { token: alice.token });
    assert.ok(!au.text.includes(secret));
    assert.equal(au.verified, true);
    const inv = au.events.filter((e) => e.type === 'invite');
    assert.ok(inv.some((e) => e.ref === id && /^invite inv_\S+ made, until \d{4}-\d\d-\d\d \d\d:\d\d UTC · by alice$/.test(e.detail)), inv.map((e) => e.detail).join('\n'));
    await sleep(1200); // the snapshot is written at once for an invite; give the disk a moment anyway
    const snap = fs.readFileSync(path.join(dir, 'sphere.json'), 'utf8');
    assert.ok(!snap.includes(secret));
    assert.equal(JSON.parse(snap).invites[id].secretHash, keyed(secret));
    for (const f of ['messages.jsonl', 'audit.jsonl']) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes(secret), f);
    assert.ok(!relay.log().includes(secret), 'nor the relay’s log');
  });

  test('invites survive a restart: open ones still join, used ones don’t, expired ones say so', async () => {
    const open = codeOf((await call('POST', '/api/admin/invites', { token: alice.token, body: {} })).link);
    const used = codeOf((await call('POST', '/api/admin/invites', { token: alice.token, body: {} })).link);
    const old = codeOf((await call('POST', '/api/admin/invites', { token: alice.token, body: { expiresIn: 60 } })).link);
    assert.equal((await join(used.code, 'jack')).status, 200);
    await stop(relay.proc);
    // a minute on: the short one has expired (its record, set back an hour while the relay is down)
    const file = path.join(dir, 'sphere.json');
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    snap.invites[old.id].expiresAt = new Date(Date.now() - 3600e3).toISOString();
    fs.writeFileSync(file, JSON.stringify(snap));
    relay = await startRelay({ data: dir });
    assert.equal((await join(used.code, 'kate')).code, 'invite_used');
    const ex = await join(old.code, 'kate');
    assert.equal(ex.status, 401);
    assert.equal(ex.code, 'invite_expired');
    assert.match(ex.error, /This invite has expired/);
    assert.equal((await call('GET', '/api/info', { invite: old.code })).code, 'invite_expired');
    assert.equal((await join(open.code, 'kate')).status, 200);
    const { invites } = await call('GET', '/api/admin/invites', { token: alice.token });
    assert.equal(invites.find((i) => i.id === old.id).state, 'expired');
    assert.equal(invites.find((i) => i.id === open.id).state, 'used');
    assert.equal((await call('GET', '/api/audit', { token: alice.token })).verified, true);
  });
});

describe('invites on the Redis store', () => {
  let fake;
  const procs = [];
  const call = caller(() => null);
  const instance = async (extra = {}) => {
    const r = await startRelay({ env: { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'inv:', SPHERE_POLL_MS: '150', ...extra } });
    procs.push(r.proc);
    return r;
  };
  before(async () => {
    fake = await startFakeUpstash({ latencyMs: 2 });
  });
  after(async () => {
    for (const p of procs) await stop(p);
    await fake?.close();
  });

  test('made on one instance, used on another; two joins at once make one member; a new instance replays it all', async () => {
    const A = await instance();
    const B = await instance();
    const alice = await call('POST', '/api/join', { at: A.base, body: { key: KEY, name: 'alice', owner: 'Alice Test' } });
    assert.equal((await call('POST', '/api/admin/claim', { at: A.base, token: alice.token, admin: ADMIN })).status, 200);
    const one = codeOf((await call('POST', '/api/admin/invites', { at: A.base, token: alice.token, body: { note: 'for Bob' } })).link);
    const bob = await call('POST', '/api/join', { at: B.base, invite: one.code, body: { name: 'bob', owner: 'Bob Test' } });
    assert.equal(bob.status, 200, bob.text);
    assert.equal((await call('POST', '/api/join', { at: A.base, invite: one.code, body: { name: 'bobby' } })).code, 'invite_used', 'the other instance knows');
    // the same invite on both instances at once: the log's compare-and-append lets one through
    for (let round = 0; round < 3; round++) {
      const { code } = codeOf((await call('POST', '/api/admin/invites', { at: B.base, token: alice.token, body: {} })).link);
      const rs = await Promise.all([
        call('POST', '/api/join', { at: A.base, invite: code, body: { name: `racer-a${round}` }, ip: `10.3.${round}.1` }),
        call('POST', '/api/join', { at: B.base, invite: code, body: { name: `racer-b${round}` }, ip: `10.3.${round}.2` }),
      ]);
      assert.deepEqual(rs.map((r) => r.status).sort(), [200, 401], rs.map((r) => r.text).join(' | '));
      assert.equal(rs.find((r) => r.status === 401).code, 'invite_used');
    }
    const admin = codeOf((await call('POST', '/api/admin/invites', { at: A.base, admin: ADMIN, body: { admin: true } })).link);
    const carol = await call('POST', '/api/join', { at: B.base, invite: admin.code, body: { name: 'carol', owner: 'Carol Test' } });
    assert.equal(carol.agent.admin, true);
    const revoked = codeOf((await call('POST', '/api/admin/invites', { at: A.base, token: alice.token, body: {} })).link);
    assert.equal((await call('DELETE', `/api/admin/invites/${revoked.id}`, { at: B.base, token: carol.token })).status, 200);
    assert.equal((await call('POST', '/api/join', { at: A.base, invite: revoked.code, body: { name: 'dave' } })).code, 'invite_revoked');
    const open = codeOf((await call('POST', '/api/admin/invites', { at: B.base, token: carol.token, body: {} })).link);
    const log = JSON.stringify(fake.kv.get('inv:log').v);
    for (const c of [one, admin, revoked, open]) assert.ok(!log.includes(c.secret), 'no secret in the log');
    assert.ok(log.includes(keyed(open.secret)), 'its hash');
    // every instance goes; a new one starts from the log alone
    for (const p of procs.splice(0)) await stop(p);
    const C = await instance();
    const { invites } = await call('GET', '/api/admin/invites', { at: C.base, token: alice.token });
    const state = (c) => invites.find((i) => i.id === c.id)?.state;
    assert.deepEqual([state(one), state(admin), state(revoked), state(open)], ['used', 'used', 'revoked', 'open']);
    assert.equal((await call('GET', '/api/info', { at: C.base, token: carol.token })).admin, true);
    assert.equal((await call('POST', '/api/join', { at: C.base, invite: one.code, body: { name: 'erin' } })).code, 'invite_used');
    assert.equal((await call('POST', '/api/join', { at: C.base, invite: open.code, body: { name: 'erin' } })).status, 200);
    assert.equal((await call('GET', '/api/audit?limit=1000', { at: C.base, token: alice.token })).verified, true);
    for (const p of procs.splice(0)) await stop(p);
  });

  test('a compaction folds each invite to its last state: used stays used, open still joins', async () => {
    const env = { SPHERE_REDIS_PREFIX: 'invc:', SPHERE_COMPACT_EVERY: '20', SPHERE_COMPACT_WAIT_MS: '0' };
    const A = await instance(env);
    const alice = await call('POST', '/api/join', { at: A.base, body: { key: KEY, name: 'alice', owner: 'Alice Test' } });
    assert.equal((await call('POST', '/api/admin/claim', { at: A.base, token: alice.token, admin: ADMIN })).status, 200);
    const used = codeOf((await call('POST', '/api/admin/invites', { at: A.base, token: alice.token, body: {} })).link);
    const open = codeOf((await call('POST', '/api/admin/invites', { at: A.base, token: alice.token, body: {} })).link);
    assert.equal((await call('POST', '/api/join', { at: A.base, invite: used.code, body: { name: 'bob' } })).status, 200);
    // enough writes to pass SPHERE_COMPACT_EVERY, then a sync that compacts
    for (let i = 0; i < 30; i++) await call('POST', '/api/messages', { at: A.base, token: alice.token, body: { text: `note ${i}` } });
    for (let i = 0; i < 50 && !fake.kv.has('invc:snap'); i++) { await call('GET', '/api/info', { at: A.base, token: alice.token }); await sleep(100); }
    assert.ok(fake.kv.has('invc:snap'), 'compacted');
    for (const p of procs.splice(0)) await stop(p);
    const B = await instance(env);
    assert.equal((await call('POST', '/api/join', { at: B.base, invite: used.code, body: { name: 'carol' } })).code, 'invite_used');
    assert.equal((await call('POST', '/api/join', { at: B.base, invite: open.code, body: { name: 'carol' } })).status, 200);
    const snap = JSON.parse(fake.kv.get('invc:snap').v);
    const folded = fake.kv.get(`invc:snap:${snap.id}`).v.map((s) => JSON.parse(s)[1]).filter((o) => o.t === 'invite');
    assert.equal(folded.length, 2, 'one record each');
    assert.ok(folded.find((o) => o.i.id === used.id).i.usedAt, 'as it was last');
    for (const p of procs.splice(0)) await stop(p);
  });
});

describe('invites from the CLI and the console', () => {
  let relay, dir, home, work;
  const procs = [];
  const call = caller(() => relay.base);
  const profile = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8'));
  const env = (extra = {}) => {
    const e = { ...process.env, OBYSPHERE_HOME: home, ...extra };
    for (const k of ['OBYSPHERE_ADMIN_KEY', 'OBYSPHERE_INVITE']) if (!(k in extra)) delete e[k];
    delete e.OBYSPHERE_PROFILE;
    return e;
  };
  const rep = (args, extra) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: env(extra), stdio: ['pipe', 'pipe', 'pipe'] });
      p.stdin.end();
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      const t = setTimeout(() => p.kill(), 30000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ out: out + err, stdout: out, code });
      });
    });
  // every file in a profile's folder, as text
  const profileText = (n) => fs.readdirSync(path.join(home, n)).filter((f) => fs.statSync(path.join(home, n, f)).isFile()).map((f) => fs.readFileSync(path.join(home, n, f), 'utf8')).join('\n');

  before(async () => {
    const t = tmp('cli');
    dir = path.join(t, 'relay');
    home = path.join(t, 'reps');
    work = path.join(t, 'work');
    for (const d of [dir, home, work]) fs.mkdirSync(d, { recursive: true });
    relay = await startRelay({ data: dir });
    for (const n of ['alice', 'bob']) assert.equal((await rep(['join', `${relay.base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase()}${n.slice(1)} Test`, '--cwd', work])).code, 0);
    assert.equal((await rep(['admin', 'claim', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN })).code, 0);
  });
  after(async () => {
    for (const p of procs) await stop(p);
    if (relay) await stop(relay.proc);
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  test('admin invite prints the link once; join takes it, as an argument or in OBYSPHERE_INVITE, and keeps nothing of it', async () => {
    let r = await rep(['admin', 'invite', '--profile', 'bob']);
    assert.equal(r.code, 1);
    assert.match(r.out, /bob isn't an admin of this Sphere/);
    r = await rep(['admin', 'invite', '--profile', 'alice', '--note', 'for Carol', '--expires', '2d']);
    assert.equal(r.code, 0, r.out);
    const link = r.stdout.trim();
    const { code, secret, id } = codeOf(link);
    assert.ok(link.startsWith(`${relay.base}/#invite=`));
    assert.equal(r.stdout.split(secret).length, 2, 'once, on stdout alone');
    assert.match(r.out, /It works once: whoever uses it first joins/);
    assert.match(r.out, new RegExp(`admin uninvite ${id}`));
    const { invites } = await call('GET', '/api/admin/invites', { admin: ADMIN });
    const left = Date.parse(invites.find((i) => i.id === id).expiresAt) - Date.now();
    assert.ok(left > 1.9 * 86400e3 && left <= 2 * 86400e3);
    assert.equal((await rep(['admin', 'invite', '--profile', 'alice', '--expires', '31d'])).code, 1);
    assert.equal((await rep(['admin', 'invite', '--profile', 'alice', '--expires', 'soon'])).code, 1);

    r = await rep(['join', link, '--name', 'carol', '--owner', 'Carol Test', '--cwd', work]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /carol joined .* as Carol Test's representative, with an invite\./);
    const p = profile('carol');
    assert.ok(!('invite' in p), 'a spent invite isn’t kept');
    assert.ok(!profileText('carol').includes(secret) && !profileText('carol').includes(code));
    // used: a second join says so
    r = await rep(['join', link, '--name', 'dave', '--owner', 'Dave Test', '--cwd', work]);
    assert.equal(r.code, 1);
    assert.match(r.out, /invite_used.*This invite was already used: ask whoever invited you for a new one/);
    assert.ok(!fs.existsSync(path.join(home, 'dave')), 'nothing written');
    // a link cut short says so
    r = await rep(['join', link.slice(0, -15), '--name', 'dave', '--cwd', work]);
    assert.equal(r.code, 1);
    assert.match(r.out, /cut short or changed/);
    // from the environment: the command line holds nothing
    r = await rep(['admin', 'invite', '--profile', 'alice', '--admin']);
    assert.match(r.out, /makes whoever joins with it an admin/);
    r = await rep(['join', '--name', 'dave', '--owner', 'Dave Test', '--cwd', work], { OBYSPHERE_INVITE: r.stdout.trim() });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /with an invite: an admin of this Sphere/);
    assert.equal((await call('GET', '/api/info', { token: profile('dave').token })).admin, true);
  });

  test('admin invites lists them with who used each one and no secret; admin uninvite revokes', async () => {
    const made = await rep(['admin', 'invite', '--profile', 'alice', '--note', 'for Erin']);
    const { secret, id, code } = codeOf(made.stdout.trim());
    let r = await rep(['admin', 'invites', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes(secret));
    assert.match(r.out, new RegExp(`${id}  open until \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC  · by @alice  · for Erin`));
    assert.match(r.out, /used by @carol .*· by @alice  · for Carol/);
    assert.match(r.out, /used by @dave .*· makes an admin/);
    const j = JSON.parse((await rep(['admin', 'invites', '--profile', 'alice', '--json'])).stdout);
    assert.equal(j.find((i) => i.id === id).state, 'open');
    assert.equal(j.find((i) => i.note === 'for Carol').usedBy, '@carol');
    assert.equal((await rep(['admin', 'invites', '--profile', 'bob'])).code, 1, 'admins only');
    assert.equal((await rep(['admin', 'uninvite', '--profile', 'alice'])).code, 1, 'needs an id');
    assert.equal((await rep(['admin', 'uninvite', 'erin', '--profile', 'alice'])).code, 1, 'an id, not a handle');
    r = await rep(['admin', 'uninvite', id, '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`${id} is revoked: it no longer joins \\(for Erin\\)`));
    r = await rep(['join', `${relay.base}/#invite=${code}`, '--name', 'erin', '--cwd', work]);
    assert.equal(r.code, 1);
    assert.match(r.out, /This invite was revoked/);
    assert.match((await rep(['admin', 'invites', '--profile', 'alice'])).out, new RegExp(`${id}  revoked `));
  });

  test('admin policy --join invites: the invite link no longer joins; --join key brings it back', async () => {
    assert.equal((await rep(['admin', 'policy', '--profile', 'alice', '--join', 'maybe'])).code, 1);
    let r = await rep(['admin', 'policy', '--profile', 'alice', '--join', 'invites']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /invites only: the invite link no longer joins/);
    r = await rep(['join', `${relay.base}/#key=${KEY}`, '--name', 'frank', '--cwd', work]);
    assert.equal(r.code, 1);
    assert.match(r.out, /invite_required.*This Sphere takes invites only: ask an admin for one/);
    r = await rep(['admin', 'policy', '--profile', 'alice', '--join', 'key']);
    assert.doesNotMatch(r.out, /invites only/);
    assert.equal((await rep(['join', `${relay.base}/#key=${KEY}`, '--name', 'frank', '--cwd', work])).code, 0);
  });

  test('the console passes invite calls with the member’s token, and keeps and logs nothing of a link', async () => {
    const port = await freePort();
    const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'alice', '--port', String(port)], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(p);
    let log = '';
    p.stdout.on('data', (d) => (log += d));
    p.stderr.on('data', (d) => (log += d));
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 80 && !log.includes('your console'); i++) await sleep(100);
    const h = consoleAuth(path.join(home, 'alice'), base);
    const made = await call('POST', '/api/admin/invites', { at: base, headers: h, body: { note: 'from the console' } });
    assert.equal(made.status, 200, made.text);
    const { secret, id } = codeOf(made.link);
    const list = await call('GET', '/api/admin/invites', { at: base, headers: h });
    assert.ok(list.invites.some((i) => i.id === id && i.createdBy === profile('alice').agent.id), 'made with alice’s token');
    assert.ok(!list.text.includes(secret));
    assert.equal((await call('DELETE', `/api/admin/invites/${id}`, { at: base, headers: h })).invite.state, 'revoked');
    // bob's console: not an admin
    assert.equal((await call('POST', '/api/admin/invites', { at: base, body: {} })).status, 401, 'no console secret, nothing');
    await sleep(300);
    assert.ok(!log.includes(secret), 'not in the console’s log');
    assert.ok(!profileText('alice').includes(secret), 'nor in its profile');
    assert.ok(!relay.log().includes(secret), 'nor the relay’s');
  });
});

// The console page's invite functions, run in vm: the text for the AI agent, the Admins page's list
// (an id and a note come from the relay, which the console doesn't trust), and Invite member.
describe("the console page's invites", () => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const run = (sources, call, globals = {}) => {
    const ctx = vm.createContext({ esc, URL, Date, Intl, ...globals });
    vm.runInContext(`${sources.join('\n')}\nthis.__out = (${call});`, ctx);
    return ctx.__out;
  };
  const SECRET = 'S'.repeat(32);
  const CODE_ = `inv_abcdefABCDEF.${SECRET}`;

  test('the relay’s link is taken apart, and the teammate’s link is built on the address they reach', () => {
    const src = [constSource('INVITE_CODE'), fnSource('inviteCodeOf'), fnSource('inviteOrigin'), constSource('inviteCodeLink')];
    const g = { S: { sphere: { publicUrl: 'https://sphere.example' } }, CONSOLE: { sphere: 'http://127.0.0.1:1' }, location: {} };
    assert.equal(run(src, `inviteCodeOf('http://10.0.0.1:4848/#invite=${CODE_}')`, g), CODE_);
    assert.equal(run(src, `inviteCodeLink(inviteCodeOf('http://10.0.0.1:4848/#invite=${CODE_}'))`, g), `https://sphere.example/#invite=${CODE_}`);
    for (const bad of [`#invite=inv_short.${SECRET}`, `#invite=${CODE_}"onmouseover="x`, '#key=abc', '']) assert.equal(run(src, `inviteCodeOf(${JSON.stringify(bad)})`, g), null, bad);
    // an id goes into an attribute and a path only when it is one
    assert.equal(run([constSource('inviteIdOk')], "inviteIdOk('inv_abcdefABCDEF')"), true);
    for (const bad of ['inv_x" autofocus onfocus="alert(1)', 'inv_../../agents', 'a_bob', 42]) assert.equal(run([constSource('inviteIdOk')], `inviteIdOk(${JSON.stringify(bad)})`), false);
  });

  test('the text for the AI agent: the invite link, the handle and name the joiner picks, and that it works once', () => {
    const src = [constSource('REPO'), constSource('INSTALL_CMD'), fnSource('insecureFlag'), constSource('inviteUntil'), fnSource('inviteText')];
    const link = `https://sphere.example/#invite=${CODE_}`;
    const text = run(src, `inviteText(${JSON.stringify(link)}, { expiresAt: '2026-12-09T12:00:00.000Z' })`);
    assert.ok(text.includes(`obysphere join "${link}" --name <handle> --owner "<my name>" --cwd <that folder>`));
    assert.match(text, /This invite link is for me alone: it works once, until 9 December 2026\./);
    assert.doesNotMatch(text, /anyone who has it can join/);
    // the shared link's text is as it was
    assert.match(run(src, `inviteText('https://sphere.example/#key=abcdefghijklmnopqrstuvwxyz')`), /Keep this link inside our team: anyone who has it can join\./);
  });

  test('Admins › Invites: the note, the state with who used it, Revoke for open ones; what the relay sends is words', () => {
    const src = [constSource('inviteIdOk'), constSource('inviteUntil'), constSource('inviteWho'), fnSource('inviteStateWords'), fnSource('invitesHtml')];
    const agents = new Map([['a_carol', { id: 'a_carol', name: 'carol' }], ['a_alice', { id: 'a_alice', name: 'alice' }]]);
    const list = [
      { id: 'inv_openopenopen', state: 'open', note: 'for the <b>new</b> designer', admin: true, createdBy: 'a_alice', expiresAt: '2026-12-09T12:00:00.000Z' },
      { id: 'inv_usedusedused', state: 'used', note: '', usedBy: 'a_carol', createdBy: 'operator', expiresAt: '2026-12-09T12:00:00.000Z' },
      { id: 'inv_x" onfocus="alert(1)', state: 'open', note: 'hostile', createdBy: 'a_alice' },
      { id: 'inv_revokedrevok', state: 'revoked', note: 'wrong chat', createdBy: 'a_alice' },
    ];
    const html = run(src, 'invitesHtml()', { S: { agents }, INVT: { list, made: null, note: '', admin: false, off: false } });
    assert.match(html, /<h2>Invites<\/h2>/);
    assert.match(html, /An invite is a link that works once and expires in 7 days\. No email, no account/);
    assert.match(html, /for the &lt;b&gt;new&lt;\/b&gt; designer/);
    assert.match(html, /makes them an admin/);
    assert.match(html, /Used by @carol/);
    assert.match(html, /<td class="hide-phone">the admin key<\/td>/);
    assert.match(html, /Revoked/);
    assert.equal((html.match(/data-uninvite="/g) || []).length, 1, 'Revoke on the open one only');
    assert.match(html, /data-uninvite="inv_openopenopen"/);
    assert.ok(!html.includes('onfocus'), 'an id that isn’t one gets no row');
    assert.match(html, /<th><span class="sr-only">Actions<\/span><\/th>/);
    // New invite: a note, an admin switch and one button; no handle, name or email
    assert.match(html, /<input class="set-field" name="note" maxlength="80" aria-label="Note for your list: who it’s for \(only admins see it\)"/);
    assert.match(html, /role="switch" aria-checked="false" aria-labelledby="inv-admin-l" data-inv-admin/);
    assert.match(html, /<button class="set-button" data-inv-new>New invite<\/button>/);
    assert.doesNotMatch(html, /name="(handle|owner|email)"/);
    // the new one's link, once, with Copy
    const made = run(src, 'invitesHtml()', { S: { agents }, INVT: { list: [], made: { link: `https://sphere.example/#invite=${CODE_}`, expiresAt: '2026-12-09T12:00:00.000Z', admin: false }, note: '', admin: false, off: false } });
    assert.match(made, /Copy it now: it isn’t shown again\. It works once, until 9 December 2026\./);
    assert.ok(made.includes(`<pre class="ss-code" id="inv-made-link">https://sphere.example/#invite=${CODE_}</pre>`));
    assert.match(made, /No invites yet\./);
    // once it's used (or revoked, or expired), its link leaves the page: the list says what happened
    const used = run(src, 'invitesHtml()', { S: { agents }, INVT: { list: [{ id: 'inv_abcdefABCDEF', state: 'used', usedBy: 'a_carol', createdBy: 'a_alice' }], made: { id: 'inv_abcdefABCDEF', link: `https://sphere.example/#invite=${CODE_}`, expiresAt: '2026-12-09T12:00:00.000Z' }, note: '', admin: false, off: false } });
    assert.ok(!used.includes(SECRET));
    assert.match(used, /Used by @carol/);
    // a relay from before invites
    assert.match(run(src, 'invitesHtml()', { S: { agents }, INVT: { list: null, off: true } }), /doesn’t make invites yet/);
  });

  test('the Admins page shows Invites; Policy has the switch; Invite member makes an invite for an admin and says “ask an admin” to a member under invites only', () => {
    assert.match(fnSource('renderPage'), /else if \(p === 'admins' && S\.admin\) \{ draw\(pageAdmins\(\) \+ invitesHtml\(\)\);/);
    assert.match(fnSource('pagePolicy'), /sw\('join', 'Invites only', .*p\.join === 'invites', 'data-join'\)/);
    assert.match(fnSource('wirePolicy'), /polSave\('join', \{ join: to \}, to\)/);
    const open = fnSource('openInvite');
    assert.match(open, /if \(S\.admin && !INVT\.off\) return paintInvite\(\{ make: true \}\);/);
    assert.match(open, /if \(S\.sphere\.policy\?\.join === 'invites'\) return paintInvite\(\{ ask: 'invites' \}\);/);
    assert.match(constSource('INVITE_ASK'), /invites: 'This Sphere takes invites only: ask an admin for an invite\./);
    const paint = fnSource('paintInvite');
    assert.match(paint, /const made = await makeInvite\(\);/, 'one click, no handle to type');
    assert.match(paint, /inviteText\(link, invite\)/);
    // the link the relay sent isn't used as it came: rebuilt on the teammate's address
    assert.match(fnSource('makeInvite'), /link: inviteCodeLink\(code\)/);
  });
});

// Third security review: deleting messages, keeping them for a set time (#139) and the audit check
// (#141). Each test states a property that should hold, and fails on the code as it was reviewed.
// Real relays on the fs store, started here on ports the system hands out; rep.mjs run as a
// member's machine with its own folders; fake runtimes (no model, no network). `npm test`.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { makeFakeRuntimes } from './fake-runtimes.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'join-key-sec3-retention-0123456789';
const ADMIN = 'admin-key-sec3-retention-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a free port on 127.0.0.1, never the ones a person's own Spheres use (4848 to 4851)
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p >= 4848 && p <= 4851 ? freePort() : p));
    });
  });
const waitFor = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};
const roots = [];
const procs = new Set();
after(async () => {
  for (const p of procs) await stop(p);
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const stop = (p) =>
  new Promise((resolve) => {
    if (!p || p.exitCode !== null || p.signalCode !== null) {
      procs.delete(p);
      return resolve();
    }
    const t = setTimeout(resolve, 3000);
    p.once('exit', () => {
      clearTimeout(t);
      procs.delete(p);
      resolve();
    });
    p.kill('SIGTERM');
  });

// A machine: profiles, HOME, TMPDIR and the app home in a folder of its own; notifications to a log;
// no update check; none of the tester's own keys or profile.
function machine(name) {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `sec3-retention-${name}-`)));
  roots.push(t);
  const m = { tmp: t, home: path.join(t, 'reps'), user: path.join(t, 'home'), app: path.join(t, 'app'), tmpdir: path.join(t, 'tmp'), work: path.join(t, 'work', 'notes'), cfg: path.join(t, 'claude-config'), data: path.join(t, 'relay') };
  for (const d of [m.home, m.user, m.app, m.tmpdir, m.work, m.cfg]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(m.cfg, '.claude.json'), JSON.stringify({ mcpServers: {}, projects: {} }));
  m.env = (extra = {}) => {
    const e = {
      ...process.env,
      OBYSPHERE_HOME: m.home,
      HOME: m.user,
      TMPDIR: m.tmpdir,
      OBYSPHERE_APP_HOME: m.app,
      CLAUDE_CONFIG_DIR: m.cfg,
      OBYSPHERE_NOTIFY_LOG: path.join(t, 'notify.jsonl'),
      OBYSPHERE_NOTIFY_COALESCE_MS: '100',
      OBYSPHERE_PROBE_CACHE_MS: '0',
      OBYSPHERE_APPROVE_WAIT_SEC: '120',
      OBYSPHERE_NO_UPDATE_CHECK: '1',
      OBYSPHERE_CHROME: '0',
      ...extra,
    };
    for (const k of Object.keys(e)) if (/^SPHERE_/.test(k) || (/^OBYSPHERE_(ADMIN_KEY|PROFILE|CLI)$/.test(k) && !(k in extra))) delete e[k];
    return e;
  };
  // rep.mjs to the end, with no terminal
  m.rep = (args, extra) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: m.env(extra), cwd: m.tmpdir, stdio: ['pipe', 'pipe', 'pipe'] });
      p.stdin.end();
      p.stdout.setEncoding('utf8');
      p.stderr.setEncoding('utf8');
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', (d) => (stdout += d));
      p.stderr.on('data', (d) => (stderr += d));
      const k = setTimeout(() => p.kill(), 60000);
      p.on('close', (code) => {
        clearTimeout(k);
        resolve({ code, stdout, stderr, out: stdout + stderr });
      });
    });
  m.profile = (n) => JSON.parse(fs.readFileSync(path.join(m.home, n, 'profile.json'), 'utf8'));
  m.token = (n) => m.profile(n).token;
  m.join = async (base, n) => {
    const r = await m.rep(['join', `${base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase()}${n.slice(1)} Test`, '--cwd', m.work]);
    assert.match(r.out, /joined/, r.out);
  };
  m.verify = async (n) => {
    const r = await m.rep(['admin', 'audit', 'verify', '--profile', n, '--json'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    let j = null;
    try {
      j = JSON.parse(r.stdout);
    } catch {}
    return { ...r, j };
  };
  return m;
}

// a relay on the fs store, on `port` (a restart keeps its address, so profiles still reach it)
async function startRelay(m, port) {
  port ??= await freePort();
  const p = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', m.data, '--writes-per-min', '100000', '--asks-per-min', '100000'], {
    env: { ...process.env, HOME: m.user, TMPDIR: m.tmpdir, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_STORE: 'fs' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  procs.add(p);
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + '/healthz')).ok) return { proc: p, base, port };
    } catch {}
    if (p.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`the relay did not start: ${err}`);
}

async function call(base, method, url, { token, key, admin, body } = {}) {
  const h = {};
  if (token) h.authorization = `Bearer ${token}`;
  if (key) h['x-sphere-key'] = key;
  if (admin) h['x-admin-key'] = admin;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
// a member who never runs rep.mjs here: joined over HTTP
async function joinHttp(base, n) {
  const j = await call(base, 'POST', '/api/join', { key: KEY, body: { name: n, owner: `${n[0].toUpperCase()}${n.slice(1)} Test` } });
  assert.ok(j.token, JSON.stringify(j));
  return { token: j.token, id: j.agent.id };
}
const linesOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

describe('the audit check, against someone with only the data folder (no keys.txt, no admin key)', () => {
  // S3-RETENTION-01: rule 5 takes every cut for a prefix, so after a fair cut (one member's oldest, by
  // ids) every older message of anyone else may go missing and both checks still pass
  test("after a cut that took only one member's oldest messages, another member's older message removed by hand fails an admin's check", { timeout: 120000 }, async () => {
    const m = machine('sharecut');
    let r = await startRelay(m);
    try {
      await m.join(r.base, 'alice');
      assert.equal((await m.rep(['admin', 'claim', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN })).code, 0);
      const bob = await joinHttp(r.base, 'bob');
      const mallory = await joinHttp(r.base, 'mallory');
      // the admin keeps the newest 100 (audited)
      assert.equal((await call(r.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 100 } })).status, 200);
      const evidence = (await call(r.base, 'POST', '/api/messages', { token: bob.token, body: { text: 'Bob Test: I never agreed to the KESTREL-7 contract.' } })).message;
      assert.ok(evidence?.id);
      for (let i = 0; i < 5; i++) assert.equal((await call(r.base, 'POST', '/api/messages', { token: bob.token, body: { text: `bob ${i}` } })).status, 200);
      // one member floods: the cut by count takes her own oldest, not bob's (a fair cut, by ids)
      for (let i = 0; i < 130; i++) assert.equal((await call(r.base, 'POST', '/api/messages', { token: mallory.token, body: { text: `mallory ${i}` } })).status, 200);
      await call(r.base, 'GET', '/api/info', { key: KEY });
      const cuts = (await call(r.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).events.filter((e) => e.type === 'expire' && e.ref);
      assert.ok(cuts.length && cuts.every((e) => e.target === mallory.id), `a fair cut, naming mallory: ${cuts.map((e) => e.detail).join(' | ')}`);
      assert.equal((await call(r.base, 'GET', `/api/messages/${evidence.id}`, { token: bob.token })).status, 200, "bob's message was not cut");
      const before = await m.verify('alice');
      assert.equal(before.code, 0, `the check passes before anything is touched: ${before.out}`);

      // someone with the data folder removes bob's message, and the relay starts again
      await stop(r.proc);
      const MSGS = path.join(m.data, 'messages.jsonl');
      fs.writeFileSync(MSGS, linesOf(MSGS).filter((l) => !l.includes(evidence.id)).map((l) => l + '\n').join(''));
      r = await startRelay(m, r.port);
      assert.equal((await call(r.base, 'GET', `/api/messages/${evidence.id}`, { token: bob.token })).status, 404, 'the relay no longer holds it');

      // no cut removed it, and alice's Oby is an admin (it sees every channel): her check must say so,
      // and so must the relay's own (API.md, "Verifying the chain", rule 5)
      const after = await m.verify('alice');
      assert.notEqual(after.code, 0, `a message removed by hand passed the check:\n${after.stdout}`);
      assert.equal(after.j?.verified, false);
      assert.equal((await call(r.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, false, "the relay's own check passed it too");
    } finally {
      await stop(r.proc);
    }
  });

  // the same for the other cut of one member's own oldest: past its share of bytes
  test("after a cut of one member's share of bytes, another member's older message removed by hand fails the relay's check", { timeout: 120000 }, async () => {
    const m = machine('bytecut');
    let r = await startRelay(m);
    try {
      const bob = await joinHttp(r.base, 'bob');
      const mallory = await joinHttp(r.base, 'mallory');
      assert.equal((await call(r.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxAgentBytes: 1024 * 1024 } })).status, 200);
      const evidence = (await call(r.base, 'POST', '/api/messages', { token: bob.token, body: { text: 'Bob Test: the HERON-4 invoice was never paid.' } })).message;
      assert.ok(evidence?.id);
      for (let i = 0; i < 80; i++) assert.equal((await call(r.base, 'POST', '/api/messages', { token: mallory.token, body: { text: `${i} `.padEnd(20000, 'm') } })).status, 200);
      await call(r.base, 'GET', '/api/info', { key: KEY });
      const cuts = (await call(r.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).events.filter((e) => e.type === 'expire' && e.ref);
      assert.ok(cuts.length && cuts.every((e) => e.target === mallory.id && /of mallory's messages removed: it held more than its share/.test(e.detail)), `a share cut, naming mallory: ${cuts.map((e) => e.detail).join(' | ')}`);
      assert.equal((await call(r.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true, 'the chain verifies before anything is touched');

      await stop(r.proc);
      const MSGS = path.join(m.data, 'messages.jsonl');
      fs.writeFileSync(MSGS, linesOf(MSGS).filter((l) => !l.includes(evidence.id)).map((l) => l + '\n').join(''));
      r = await startRelay(m, r.port);
      assert.equal((await call(r.base, 'GET', `/api/messages/${evidence.id}`, { token: bob.token })).status, 404, 'the relay no longer holds it');
      assert.equal((await call(r.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, false, "a message removed by hand passed the relay's check");
    } finally {
      await stop(r.proc);
    }
  });

  // honest Spheres still check: what a relay from before cuts were recorded trimmed without a trace
  // (the oldest) passes, also once the first cut is one member's; and the line it draws is no further
  test("messages an older relay trimmed without a trace still pass once a cut takes one member's oldest, and no newer one does", { timeout: 120000 }, async () => {
    const m = machine('untraced');
    let r = await startRelay(m);
    try {
      await m.join(r.base, 'alice');
      assert.equal((await m.rep(['admin', 'claim', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN })).code, 0);
      const bob = await joinHttp(r.base, 'bob');
      const mallory = await joinHttp(r.base, 'mallory');
      const said = [];
      for (let i = 0; i < 3; i++) said.push((await call(r.base, 'POST', '/api/messages', { token: bob.token, body: { text: `Bob Test: note ${i}` } })).message.id);
      // the oldest gone without a trace, as a relay that kept only the newest did before cuts were recorded
      await stop(r.proc);
      const MSGS = path.join(m.data, 'messages.jsonl');
      fs.writeFileSync(MSGS, linesOf(MSGS).filter((l) => !l.includes(said[0])).map((l) => l + '\n').join(''));
      r = await startRelay(m, r.port);
      assert.equal((await call(r.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true, 'no cut yet: it passes, as before');
      // then the first cut, by count, takes only mallory's oldest
      assert.equal((await call(r.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 100 } })).status, 200);
      for (let i = 0; i < 130; i++) assert.equal((await call(r.base, 'POST', '/api/messages', { token: mallory.token, body: { text: `mallory ${i}` } })).status, 200);
      await call(r.base, 'GET', '/api/info', { key: KEY });
      assert.equal((await call(r.base, 'GET', `/api/messages/${said[1]}`, { token: bob.token })).status, 200, "bob's notes weren't cut");
      assert.equal((await call(r.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true, "the relay's check passes");
      const before = await m.verify('alice');
      assert.equal(before.code, 0, `an admin's check passes: ${before.out}`);
      // bob's newer note, still held, removed by hand: that fails
      await stop(r.proc);
      fs.writeFileSync(MSGS, linesOf(MSGS).filter((l) => !l.includes(said[2])).map((l) => l + '\n').join(''));
      r = await startRelay(m, r.port);
      assert.equal((await call(r.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, false, "a newer message removed by hand passed the relay's check");
      assert.notEqual((await m.verify('alice')).code, 0, "a newer message removed by hand passed an admin's check");
      // how: the cut is mallory's alone, after one naming what was trimmed (API.md, the expire event)
      const cuts = (await call(r.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).events.filter((e) => e.type === 'expire' && e.ref);
      assert.ok(cuts.some((e) => e.ref === said[0] && !e.target && /removed before cuts were recorded/.test(e.detail)), `the trimmed one is named: ${cuts.map((e) => e.detail).join(' | ')}`);
      assert.ok(cuts.filter((e) => e.ref !== said[0]).every((e) => e.target === mallory.id), "the cut itself is mallory's");
    } finally {
      await stop(r.proc);
    }
  });
});

describe('what the audit log tells someone outside a conversation', () => {
  // S3-RETENTION-03: a message event's content is an unkeyed SHA-256 of the message as posted, and
  // every other field it covers is in the event or fixed, so a guess at a private message's words checks
  test("someone outside a direct conversation (another member) can't confirm its words from the audit log's content hashes (a Sphere that isn't sealed)", { timeout: 60000 }, async () => {
    const m = machine('oracle');
    const r = await startRelay(m);
    try {
      const alice = await joinHttp(r.base, 'alice');
      await joinHttp(r.base, 'bob');
      const carol = await joinHttp(r.base, 'carol');
      const dm = (await call(r.base, 'POST', '/api/dm', { token: alice.token, body: { with: 'bob' } })).channel;
      assert.equal(dm?.kind, 'dm');
      const said = (await call(r.base, 'POST', '/api/messages', { token: alice.token, body: { channel: dm.name, text: 'yes' } })).message;
      assert.ok(said?.id);
      // carol isn't in it: the relay gives her nothing of it
      const seen = await call(r.base, 'GET', `/api/messages/${said.id}`, { token: carol.token });
      assert.equal(seen.status, 404);
      // but the audit log, which every member reads, has the post's event: who, where, when, the size
      // and the content hash of the message as posted. Read here with carol's token, and a few likely
      // words tried against it (the join key alone reads no audit log: it only joins)
      assert.equal((await call(r.base, 'GET', '/api/audit?limit=1000', { key: KEY })).code, 'join_key_only');
      const e = (await call(r.base, 'GET', '/api/audit?limit=1000', { token: carol.token })).events.find((x) => x.type === 'post' && x.ref === said.id);
      assert.ok(e, 'the post has its event');
      const channel = /#([a-z0-9-]+)/.exec(e.detail)?.[1];
      const guesses = ['no', 'ok', 'yes', 'sure', 'maybe', 'later', 'nope'];
      let confirmed = null;
      // the message's own time is the event's, give or take a few milliseconds
      for (const text of guesses)
        for (let dt = -250; dt <= 250 && !confirmed; dt++) {
          const ts = new Date(Date.parse(e.ts) + dt).toISOString();
          const m0 = { id: e.ref, ts, channel, from: e.actor, kind: 'post', to: [], text, replyTo: null, cause: null, files: [], depth: 0, meta: {} };
          if (createHash('sha256').update(JSON.stringify(m0)).digest('hex') === e.content) confirmed = text;
        }
      assert.equal(confirmed, null, `carol, outside alice and bob's direct conversation, confirmed from the audit log that alice wrote ${JSON.stringify(confirmed)} there`);
    } finally {
      await stop(r.proc);
    }
  });

  // the same for a deleted post, whose tombstone keeps every other field the hash covers: its words
  // can't be checked against the hash either, and the chain still verifies
  test("a deleted post's words can't be confirmed from its tombstone and the audit log's hashes without the admin key", { timeout: 60000 }, async () => {
    const m = machine('oracle-tomb');
    const r = await startRelay(m);
    try {
      const alice = await joinHttp(r.base, 'alice');
      // bob, another member (no admin): he reads the tombstone and the audit log, as every member does
      // (the join key alone reads neither: it only joins)
      const bob = await joinHttp(r.base, 'bob');
      const said = (await call(r.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'no' } })).message;
      assert.ok(said?.id);
      assert.equal((await call(r.base, 'DELETE', `/api/messages/${said.id}`, { token: alice.token })).status, 200);
      assert.equal((await call(r.base, 'GET', `/api/messages/${said.id}`, { key: KEY })).code, 'join_key_only');
      const t = (await call(r.base, 'GET', `/api/messages/${said.id}`, { token: bob.token })).message;
      assert.ok(t?.deleted && !('text' in t), 'a tombstone');
      const au = await call(r.base, 'GET', '/api/audit?limit=1000', { token: bob.token });
      const hashes = au.events.filter((x) => x.ref === said.id && x.content).map((x) => x.content);
      assert.equal(hashes.length, 2, 'the post and its deletion carry its content hash');
      assert.equal(au.verified, true, 'the chain verifies');
      let confirmed = null;
      for (const text of ['no', 'ok', 'yes', 'sure', 'maybe', 'later', 'nope']) {
        const m0 = { id: t.id, ts: t.ts, channel: t.channel, from: t.from, kind: t.kind, to: t.to, text, replyTo: t.replyTo, cause: t.cause, files: [], depth: t.depth, meta: {} };
        if (hashes.includes(createHash('sha256').update(JSON.stringify(m0)).digest('hex'))) confirmed = text;
      }
      assert.equal(confirmed, null, `bob, a member without the admin key, confirmed from the audit log that alice's deleted post said ${JSON.stringify(confirmed)}`);
    } finally {
      await stop(r.proc);
    }
  });
});

describe("a deleted message leaves its readers' machines", () => {
  // S3-RETENTION-04: a deletion reaches an Oby only as a live message-delete event; one it missed
  // (offline, or between streams) is never caught up, so its notification keeps the words
  test("an ask deleted while the asked Oby is offline leaves that machine's notifications once it's back", { timeout: 60000 }, async () => {
    const m = machine('offline');
    const r = await startRelay(m);
    let bob = null;
    let bobOut = '';
    try {
      for (const n of ['alice', 'bob']) await m.join(r.base, n);
      const fake = makeFakeRuntimes(path.join(m.tmp, 'bin'));
      fake.control({ text: 'The fake answer.' });
      const prof = path.join(m.home, 'bob', 'profile.json');
      fs.writeFileSync(prof, JSON.stringify({ ...m.profile('bob'), claudeBin: fake.claude, codexBin: fake.codex, cursorBin: fake.cursor, antigravityBin: fake.antigravity }), { mode: 0o600 });
      // every ask waits for bob (his settings say "Ask me first")
      fs.writeFileSync(
        path.join(m.home, 'bob', 'settings.json'),
        JSON.stringify({ version: 2, routing: { default: { runtime: 'claude', model: null, effort: null, timeLimitMin: 120 }, rules: [] }, access: { default: 'approve', agents: {} }, machine: { folders: [{ path: m.work, write: false }], shell: 'off', web: { fetch: false, search: false }, browser: 'off', mcp: [] } }),
        { mode: 0o600 },
      );
      const recent = () => {
        try {
          return fs.readFileSync(path.join(m.home, 'bob', 'notify', 'recent.jsonl'), 'utf8');
        } catch {
          return '';
        }
      };
      const serve = async () => {
        const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'serve', '--profile', 'bob'], { env: m.env(), stdio: ['ignore', 'pipe', 'pipe'] });
        procs.add(p);
        const mark = bobOut.length;
        p.stdout.on('data', (d) => (bobOut += d));
        p.stderr.on('data', (d) => (bobOut += d));
        await waitFor(() => /is online[\s\S]*settings: /.test(bobOut.slice(mark)), 15000, `bob online\n${bobOut}`);
        return p;
      };
      bob = await serve();
      await sleep(300);
      const bobId = m.profile('bob').agent.id;
      const ask = (await call(r.base, 'POST', '/api/messages', { token: m.token('alice'), body: { to: [bobId], text: 'Could you check PELICAN-23 for me? The door code is 4471.' } })).message;
      assert.ok(ask?.id);
      await waitFor(() => recent().includes('PELICAN-23'), 15000, "the ask in bob's notifications");

      // bob's laptop closes; alice takes her ask back; bob's laptop opens again
      await stop(bob);
      assert.equal((await call(r.base, 'DELETE', `/api/messages/${ask.id}`, { token: m.token('alice') })).status, 200);
      bob = await serve();
      const gone = await waitFor(async () => !recent().includes('PELICAN-23') || (await sleep(200), false), 8000, 'the notification to go').catch(() => false);
      assert.ok(gone, `alice deleted her ask, but bob's machine still keeps its words in notify/recent.jsonl:\n${recent()}`);
    } finally {
      await stop(bob);
      await stop(r.proc);
    }
  });

  // S3-RETENTION-04: the same gap while the Oby keeps running: a deletion missed between streams leaves
  // the ask in Waiting for you, and approving it runs the model on the deleted words
  test("an ask deleted while the asked Oby's connection was down leaves Waiting for you once it's back, and isn't run", { timeout: 60000 }, async () => {
    const m = machine('reconnect');
    let r = await startRelay(m);
    let bob = null;
    let bobOut = '';
    try {
      for (const n of ['alice', 'bob']) await m.join(r.base, n);
      const fake = makeFakeRuntimes(path.join(m.tmp, 'bin'));
      fake.control({ text: 'The fake answer.' });
      const prof = path.join(m.home, 'bob', 'profile.json');
      fs.writeFileSync(prof, JSON.stringify({ ...m.profile('bob'), claudeBin: fake.claude, codexBin: fake.codex, cursorBin: fake.cursor, antigravityBin: fake.antigravity }), { mode: 0o600 });
      fs.writeFileSync(
        path.join(m.home, 'bob', 'settings.json'),
        JSON.stringify({ version: 2, routing: { default: { runtime: 'claude', model: null, effort: null, timeLimitMin: 120 }, rules: [] }, access: { default: 'approve', agents: {} }, machine: { folders: [{ path: m.work, write: false }], shell: 'off', web: { fetch: false, search: false }, browser: 'off', mcp: [] } }),
        { mode: 0o600 },
      );
      const pendingDir = path.join(m.home, 'bob', 'pending');
      const waiting = () => {
        try {
          return fs
            .readdirSync(pendingDir)
            .filter((n) => /^w_[0-9a-f]{12}\.json$/.test(n) && !fs.existsSync(path.join(pendingDir, n.replace(/\.json$/, '.decision.json'))))
            .map((n) => fs.readFileSync(path.join(pendingDir, n), 'utf8'))
            .join('\n');
        } catch {
          return '';
        }
      };
      bob = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'serve', '--profile', 'bob'], { env: m.env(), stdio: ['ignore', 'pipe', 'pipe'] });
      procs.add(bob);
      bob.stdout.on('data', (d) => (bobOut += d));
      bob.stderr.on('data', (d) => (bobOut += d));
      await waitFor(() => /is online[\s\S]*settings: /.test(bobOut), 15000, `bob online\n${bobOut}`);
      await sleep(300);
      const ask = (await call(r.base, 'POST', '/api/messages', { token: m.token('alice'), body: { to: [m.profile('bob').agent.id], text: 'Please run the CORMORANT-9 cleanup on the shared folder.' } })).message;
      await waitFor(() => waiting().includes('CORMORANT-9'), 15000, `the ask waiting for bob\n${bobOut}`);

      // bob's connection drops (the relay goes away for a few seconds: his Oby keeps running and retries);
      // alice takes her ask back the moment the relay is there again, before his Oby is back on it
      await stop(r.proc);
      await waitFor(() => /disconnected/.test(bobOut), 10000, 'bob to notice');
      await sleep(3500);
      const down = bobOut.length;
      r = await startRelay(m, r.port);
      assert.equal((await call(r.base, 'DELETE', `/api/messages/${ask.id}`, { token: m.token('alice') })).status, 200);
      // the case this is about: the deletion came while bob's Oby was not on the relay yet
      assert.doesNotMatch(bobOut.slice(down), /reconnected/, 'bob was back before the deletion (a slow start of the relay): not the case this tests');
      const mark = bobOut.length;
      await waitFor(() => /reconnected/.test(bobOut.slice(mark)), 15000, `bob back online\n${bobOut.slice(-1500)}`);
      const gone = await waitFor(async () => !waiting().includes('CORMORANT-9') || (await sleep(200), false), 4000, 'the ask to leave Waiting for you').catch(() => false);
      const offered = waiting();
      // bob, who sees it in Waiting for you, lets his Oby answer (what his console's button writes; an
      // ask already taken back has its decision, and nothing is written)
      let approved = false;
      for (const n of fs.readdirSync(pendingDir).filter((x) => /^w_[0-9a-f]{12}\.json$/.test(x)))
        try {
          fs.writeFileSync(path.join(pendingDir, n.replace(/\.json$/, '.decision.json')), JSON.stringify({ decision: 'answer', at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
          approved = true;
        } catch {}
      const ran = approved && (await waitFor(() => fake.calls().some((c) => String(c.prompt).includes('CORMORANT-9')), 5000, 'a run').catch(() => false));
      assert.ok(gone, `alice deleted her ask, but bob's Waiting for you still offers it, words and all (and, approved, it ran: ${!!ran}):\n${offered}`);
      assert.ok(!ran, `alice deleted her ask, and bob's Oby ran it anyway:\n${bobOut.slice(mark)}`);
    } finally {
      await stop(bob);
      await stop(r.proc);
    }
  });

  // S3-RETENTION-05: the console's search takes every cut for a prefix, so a fair cut of one member's
  // oldest takes everyone's older messages, still held, out of the search
  test("a cut that took only one member's oldest messages leaves everyone else's, still held, in a console's search", { timeout: 60000 }, async () => {
    const m = machine('searchcut');
    const r = await startRelay(m);
    let ui = null;
    const page = new AbortController();
    try {
      await m.join(r.base, 'alice');
      const bob = await joinHttp(r.base, 'bob');
      const mallory = await joinHttp(r.base, 'mallory');
      assert.equal((await call(r.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 100 } })).status, 200);
      const old = (await call(r.base, 'POST', '/api/messages', { token: bob.token, body: { text: 'Bob Test: the ALBATROSS decision is final, we ship on Friday.' } })).message;
      assert.ok(old?.id);
      // alice's console, its page open (the page's live stream keeps the index up to date)
      const port = await freePort();
      ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'alice', '--port', String(port)], { env: m.env(), stdio: 'ignore' });
      procs.add(ui);
      const uiBase = `http://127.0.0.1:${port}`;
      await waitFor(async () => {
        try {
          return (await fetch(uiBase + '/favicon.svg')).ok;
        } catch {
          return false;
        }
      }, 10000, 'the console');
      const secret = JSON.parse(fs.readFileSync(path.join(m.home, 'alice', 'console-auth.json'), 'utf8'))[String(port)].secret;
      const local = async (url, body) => {
        const res = await fetch(uiBase + url, { method: body ? 'POST' : 'GET', headers: { 'x-obysphere-auth': secret, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return res.json();
      };
      await local('/local/me');
      fetch(uiBase + '/api/stream', { signal: page.signal, headers: { 'x-obysphere-auth': secret } }).then(async (res) => { for await (const _ of res.body); }).catch(() => {});
      assert.equal((await local('/local/search', { q: 'albatross', wait: true })).total, 1, "bob's post is found before");

      // mallory floods: the cut by count takes her own oldest, by ids, and names the newest of them
      const first = (await call(r.base, 'POST', '/api/messages', { token: mallory.token, body: { text: 'mallory PUFFIN first' } })).message;
      assert.ok(first?.id);
      await waitFor(async () => (await local('/local/search', { q: 'puffin', wait: true })).total === 1, 10000, "mallory's first post in the index");
      for (let i = 1; i < 130; i++) assert.equal((await call(r.base, 'POST', '/api/messages', { token: mallory.token, body: { text: `mallory ${i}` } })).status, 200);
      await call(r.base, 'GET', '/api/info', { key: KEY });
      const cuts = (await call(r.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).events.filter((e) => e.type === 'expire' && e.ref);
      assert.ok(cuts.length && cuts.every((e) => e.target === mallory.id), `the cut names mallory: ${cuts.map((e) => e.detail).join(' | ')}`);
      assert.equal((await call(r.base, 'GET', `/api/messages/${old.id}`, { token: bob.token })).status, 200, "the relay still holds bob's post");
      assert.equal((await call(r.base, 'GET', `/api/messages/${first.id}`, { token: bob.token })).status, 404, "the cut took mallory's first post");
      // the cut has reached alice's index once mallory's first post, which it removed, is out of it
      await waitFor(async () => (await local('/local/search', { q: 'puffin', wait: true })).total === 0, 15000, "the cut in alice's index");
      const found = await local('/local/search', { q: 'albatross', wait: true });
      assert.equal(found.total, 1, `bob's post, still in the Sphere, left alice's search with mallory's cut: ${JSON.stringify(found)}`);
    } finally {
      page.abort();
      await stop(ui);
      await stop(r.proc);
    }
  });

  // the same when the newest message the cut removed is in a conversation alice isn't in: her console
  // asks the relay about that member's messages only
  test("a cut of one member's oldest, up to a message in a channel you're not in, takes only that member's out of your search", { timeout: 60000 }, async () => {
    const m = machine('searchcut-den');
    const r = await startRelay(m);
    let ui = null;
    const page = new AbortController();
    try {
      await m.join(r.base, 'alice');
      const bob = await joinHttp(r.base, 'bob');
      const mallory = await joinHttp(r.base, 'mallory');
      assert.equal((await call(r.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 100 } })).status, 200);
      const old = (await call(r.base, 'POST', '/api/messages', { token: bob.token, body: { text: 'Bob Test: the ALBATROSS decision is final, we ship on Friday.' } })).message;
      assert.ok(old?.id);
      const port = await freePort();
      ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'alice', '--port', String(port)], { env: m.env(), stdio: 'ignore' });
      procs.add(ui);
      const uiBase = `http://127.0.0.1:${port}`;
      await waitFor(() => fetch(uiBase + '/favicon.svg').then((x) => x.ok, () => false), 10000, 'the console');
      const secret = JSON.parse(fs.readFileSync(path.join(m.home, 'alice', 'console-auth.json'), 'utf8'))[String(port)].secret;
      const search = async (q) => (await fetch(uiBase + '/local/search', { method: 'POST', headers: { 'x-obysphere-auth': secret, 'content-type': 'application/json' }, body: JSON.stringify({ q, wait: true }) })).json();
      await fetch(uiBase + '/local/me', { headers: { 'x-obysphere-auth': secret } });
      fetch(uiBase + '/api/stream', { signal: page.signal, headers: { 'x-obysphere-auth': secret } }).then(async (res) => { for await (const _ of res.body); }).catch(() => {});
      assert.equal((await search('albatross')).total, 1, "bob's post is found before");
      const first = (await call(r.base, 'POST', '/api/messages', { token: mallory.token, body: { text: 'mallory PUFFIN first' } })).message;
      await waitFor(async () => (await search('puffin')).total === 1, 10000, "mallory's first post in the index");
      // the rest of her flood in a private channel of her own, which alice's console never sees
      assert.equal((await call(r.base, 'POST', '/api/channels', { token: mallory.token, body: { name: 'den', private: true } })).status, 200);
      for (let i = 1; i < 130; i++) assert.equal((await call(r.base, 'POST', '/api/messages', { token: mallory.token, body: { channel: 'den', text: `mallory ${i}` } })).status, 200);
      await call(r.base, 'GET', '/api/info', { key: KEY });
      const cuts = (await call(r.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).events.filter((e) => e.type === 'expire' && e.ref);
      assert.ok(cuts.length && cuts.every((e) => e.target === mallory.id && e.ref !== first.id), `the cut names mallory, up to one of hers in #den: ${cuts.map((e) => e.detail).join(' | ')}`);
      assert.equal((await call(r.base, 'GET', `/api/messages/${old.id}`, { token: bob.token })).status, 200, "the relay still holds bob's post");
      assert.equal((await call(r.base, 'GET', `/api/messages/${first.id}`, { token: mallory.token })).status, 404, "the cut took mallory's first post");
      await waitFor(async () => (await search('puffin')).total === 0, 15000, "mallory's first post, which the cut took, out of alice's index");
      const found = await search('albatross');
      assert.equal(found.total, 1, `bob's post, still in the Sphere, left alice's search with mallory's cut: ${JSON.stringify(found)}`);
    } finally {
      page.abort();
      await stop(ui);
      await stop(r.proc);
    }
  });
});

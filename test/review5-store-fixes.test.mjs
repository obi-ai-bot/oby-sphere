// The fifth review's store findings (#258), past what test/review5-store.test.mjs shows: a page on
// Vercel of sealed messages, and of plain words any JSON escape takes, under 4.5 MB; a member's share
// counted as stored; the purge of one message too large to share a request, alone, and of one too
// large for any, refused in plain words; a purge `delete` event put in the store without the admin
// key, not counted; past the storage quota, a member's first keys, then one replacement a day; and
// the rehearsal's count of what a copy holds, after a cut by `upto` in its log. A real server.mjs on
// either store, Redis behind test/fake-upstash.mjs (1 MB a request), and as Vercel runs it. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, tempDir, until, stopAll, freePort, members, envelope } from './relay-hardening-helpers.mjs';
import { templateOf, growLog, v2Envelope } from './pq-purge-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MB = 1024 * 1024;
const VERCEL_BODY = 4.5 * MB;
const FAST = { SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000', SPHERE_POLL_MS: '150' };
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const chainKey = (admin = ADMIN) => crypto.createHmac('sha256', admin).update('obysphere/audit/v1').digest();
const hashOf = (e, k = chainKey()) => crypto.createHmac('sha256', k).update(e.prev + JSON.stringify([e.seq, e.ts, e.type, e.actor, e.target, e.ref, e.detail, e.content ?? null])).digest('hex');
let T;
before(() => (T = tempDir('review5-store-fixes')));
after(() => T.remove());

const auditAll = async (base) => {
  const out = [];
  for (let after = 0; ; ) {
    const page = await call(base, 'GET', `/api/audit?after=${after}&limit=1000`, { admin: ADMIN });
    out.push(...page.events);
    if (page.events.length < 1000) return { events: out, verified: page.verified };
    after = page.events.at(-1).seq;
  }
};
const purgedCount = (e) => Number(/^(\d[\d,]*) message/.exec(e.detail)?.[1].replace(/,/g, ''));
const redisEnv = (up, prefix, more = {}) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: up.url, UPSTASH_REDIS_REST_TOKEN: up.token, SPHERE_REDIS_PREFIX: prefix, ...FAST, ...more });
// the newest event a Sphere's Redis lists hold, and the log (or its tail) to go on from
function headOf(fake, prefix) {
  let head = { seq: 0, hash: '0'.repeat(64) };
  for (const [key, e] of fake.kv) {
    if (!key.startsWith(prefix) || e.type !== 'list') continue;
    for (const s of e.v) {
      let o;
      try {
        o = JSON.parse(s);
      } catch {
        continue;
      }
      const op = Array.isArray(o) ? o[1] : o;
      if (op?.t === 'audit' && op.e.seq > head.seq) head = op.e;
    }
  }
  return head;
}

// ---- Vercel, as test/review5-store.test.mjs runs it: the function behind a front that measures answers
async function vercel(env, procs) {
  const port = await freePort();
  const harness = `import http from 'node:http'; const { default: handler } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'api', 'sphere.mjs')).href)}); http.createServer((q, s) => handler(q, s)).listen(${port}, '127.0.0.1');`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', harness], { env: { ...process.env, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, VERCEL: '1', VERCEL_URL: 'sphere-test.vercel.app', SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STREAM_MAX_MS: '20000', ...env }, stdio: 'ignore' });
  procs.add(p);
  const target = `http://127.0.0.1:${port}`;
  assert.ok(await until(async () => (await fetch(`${target}/api/sphere?__path=%2Fhealthz`).catch(() => null))?.ok, 15000), 'the function started');
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!['host', 'connection', 'content-length'].includes(k)) headers[k] = v;
    const u = new URL(req.url, 'http://x');
    const r = await fetch(`${target}/api/sphere?__path=${encodeURIComponent(u.pathname)}${u.search ? '&' + u.search.slice(1) : ''}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))) };
}

// R5-STORE-01: a page counts what a read serves, as JSON, for sealed messages as for plain ones
describe('R5-STORE-01: on Vercel, a page of sealed messages, or of plain words any JSON escape takes, stays under 4.5 MB', () => {
  for (const sealed of [true, false]) {
    describe(sealed ? 'sealed (v3, three readers, 40 KB bodies)' : 'plain (quotes, backslashes, controls, astral and accented letters)', () => {
      const procs = new Set();
      let fake, front, m;
      before(async () => {
        need();
        fake = await startFakeUpstash({ maxRequestBytes: MB });
        front = await vercel({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'r5f-page:', SPHERE_SEALED: sealed ? '1' : '0', ...FAST }, procs);
        m = await members(front.base, ['alice', 'bob', 'carol']);
        const readers = Object.values(m).map((x) => x.id);
        const words = '"\\\n\t\u0001é😀'.repeat(2500); // 20,000 characters
        for (let i = 0; i < (sealed ? 80 : 160); i++) {
          const body = sealed ? { channel: 'general', text: '', sealed: envelope(m.alice.keys, { from: m.alice.id, readers, ctBytes: 40000 }) } : { channel: 'general', text: words };
          const r = await call(front.base, 'POST', '/api/messages', { token: m.alice.token, body });
          assert.equal(r.status, 200, JSON.stringify(r).slice(0, 300));
        }
      });
      after(async () => {
        await front?.close();
        await stopAll(procs);
        await fake?.close();
      });

      test("another member's read of #general is under 4.5 MB, and still a page of several", { timeout: 120000 }, async (t) => {
        const r = await fetch(`${front.base}/api/messages?channel=general&limit=1000`, { headers: { authorization: `Bearer ${m.bob.token}` } });
        const text = await r.text();
        const page = JSON.parse(text);
        t.diagnostic(`${page.messages.length} messages, ${Buffer.byteLength(text)} bytes`);
        assert.ok(Buffer.byteLength(text) <= VERCEL_BODY, `a page of ${Buffer.byteLength(text)} bytes`);
        assert.ok(page.messages.length > 10 && page.more, 'a page, and more after it');
      });
    });
  }
});

// R5-STORE-01: a member's share (maxAgentBytes) holds what the store keeps of its messages, as JSON:
// 40 posts of 20,000 quotes are 0.8 MB of words but 1.6 MB stored; a share of 1 MB cuts the oldest
describe("R5-STORE-01: a member's share counts its words as the store keeps them", () => {
  const procs = new Set();
  let R, a, b;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'share'), ...FAST }, { tmp: T.dir, procs });
    a = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
    b = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test' } });
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxAgentBytes: MB } })).status, 200);
    for (let i = 0; i < 40; i++) assert.equal((await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: '"'.repeat(20000) } })).status, 200);
  });
  after(() => stopAll(procs));

  test("what the store keeps of alice's messages is within her share of 1 MB", { timeout: 30000 }, async (t) => {
    const held = async () => {
      const msgs = (await call(R.base, 'GET', '/api/messages?channel=general&limit=1000', { token: b.token })).messages.filter((x) => x.from === a.agent.id);
      return msgs.reduce((n, x) => n + Buffer.byteLength(JSON.stringify(x)), 0);
    };
    await until(async () => (await held()) <= 1.1 * MB, 10000);
    const stored = fs.readFileSync(path.join(T.dir, 'share', 'messages.jsonl'), 'utf8').split('\n').filter((l) => l.includes(a.agent.id) && l.includes('"text"')).reduce((n, l) => n + Buffer.byteLength(l), 0);
    t.diagnostic(`served ${await held()} bytes of alice's messages; messages.jsonl holds ${stored}`);
    assert.ok((await held()) <= 1.1 * MB, `alice's messages take ${await held()} bytes as served`);
    assert.ok(stored <= 1.1 * MB, `and ${stored} bytes as stored`);
  });
});

// R5-STORE-02: a commit of the purge is sized by what it sends. One message whose files' records take
// about 880 KB to overwrite goes alone, between twenty that take about 37 KB each (200 a commit would
// send them all at once, past 1 MB); one that takes 1.2 MB can't go in a request at
// all, and the start stops, saying so, before the store has to refuse it
for (const [label, records, starts] of [
  ['one message whose purge takes about 880 KB goes in a commit of its own, and the rest around it', 240, true],
  ['one message whose purge takes past 1 MB stops the start, saying which, and nothing is refused by the store', 330, false],
]) {
  describe(`R5-STORE-02: ${label}`, () => {
    const procs = new Set();
    const prefix = `r5f-big${records}:`;
    let up, R, b, old, started;
    before(async () => {
      need();
      up = await startFakeUpstash({ maxRequestBytes: MB });
      const R0 = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
      const a = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
      b = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test', keys: (await pq.memberKeys()).pub } });
      const id = (await call(R0.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'a post' } })).message.id;
      await R0.stop();
      const template = templateOf(up, prefix, id);
      const readers = [a.agent.id, b.agent.id];
      // ten messages on each side whose files take about 37 KB each to purge: with the large one, past 1 MB
      const some = () => Array.from({ length: 10 }, () => bigOne(up, prefix, { template, readers, files: 50, records: 10 }));
      old = [...some(), bigOne(up, prefix, { template, readers, files: 50, records }), ...some()];
      R = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs, wait: false });
      started = await until(async () => (await fetch(R.base + '/healthz').catch(() => null))?.ok || R.errs().includes('could not start'), 60000).then(async () => (await fetch(R.base + '/healthz').catch(() => null))?.ok);
    });
    after(async () => {
      await stopAll(procs);
      await up?.close();
    });

    test(starts ? 'the relay starts, every request within 1 MB, and one purge event says 21' : 'the relay says which message, and the store refused nothing', { timeout: 90000 }, async (t) => {
      t.diagnostic(`largest request ${up.largest()} bytes, refused ${up.refused()}`);
      assert.equal(up.refused(), 0, 'no request past 1 MB');
      if (!starts) {
        assert.ok(!started, 'it does not start');
        assert.match(R.errs(), new RegExp(`The message ${old[10]}, sealed before v3, takes [\\d.]+ (?:KB|MB) to purge, past the 960\\.0 KB one request to the store may carry`));
        return;
      }
      assert.ok(started, R.errs().slice(-500));
      assert.ok(up.largest() > 750 * 1024, 'the large one went in a request of its own');
      const { events, verified } = await auditAll(R.base);
      assert.equal(verified, true);
      assert.deepEqual(events.filter((e) => e.type === 'purge').map(purgedCount), [old.length]);
      const left = (await call(R.base, 'GET', '/api/messages?channel=general&limit=1000', { token: b.token })).messages.filter((x) => old.includes(x.id) && !x.deleted);
      assert.equal(left.length, 0);
    });
  });
}
// one message sealed v2 with `files` files, each file's record in the log `records` times (an upload
// named again and again), then the message and its event, chained on from the head. Returns its id
function bigOne(fake, prefix, { template, readers, files, records }) {
  const k = chainKey();
  const head = headOf(fake, prefix);
  const log = fake.kv.get(prefix + 'log');
  const id = 'm_' + crypto.randomBytes(9).toString('base64url');
  const ts = new Date().toISOString();
  const metas = [];
  for (let j = 0; j < files; j++) {
    const meta = { id: 'f_' + crypto.randomBytes(8).toString('base64url'), name: 'sealed', mime: 'application/octet-stream', size: 1024, sha256: crypto.randomBytes(32).toString('hex'), by: template.m.from, ts, messageId: id, channel: 'general' };
    for (let r = 0; r < records; r++) log.v.push(JSON.stringify({ t: 'file', f: meta }));
    metas.push(meta);
  }
  const m = { ...structuredClone(template.m), id, ts, text: '', files: metas.map(({ id: fid, name, mime, size, sha256 }) => ({ id: fid, name, mime, size, sha256 })), sealed: v2Envelope(readers, '', 600), salt: crypto.randomBytes(16).toString('base64url') };
  const { claimedAt, startedAt, waiting, ...posted } = m;
  const e = { ...template.e, seq: head.seq + 1, ts, ref: id, content: crypto.createHash('sha256').update(JSON.stringify(posted)).digest('hex'), prev: head.hash };
  e.hash = hashOf(e, k);
  log.v.push(JSON.stringify({ t: 'audit', e }), JSON.stringify({ t: 'msg', m }));
  return id;
}

// R5-STORE-03: the purge counts its own `delete` events in the chain, each checked under the chain's
// key: one written into the store without the admin key, saying it purged, isn't counted
describe('R5-STORE-03: a purge `delete` event written into the store without the admin key is not counted', () => {
  const procs = new Set();
  const prefix = 'r5f-forged:';
  let up, R;
  before(async () => {
    need();
    up = await startFakeUpstash({ maxRequestBytes: MB });
    const R0 = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
    const a = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
    const id = (await call(R0.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'a post' } })).message.id;
    await R0.stop();
    growLog(up, prefix, 'log', { n: 2, template: templateOf(up, prefix, id), readers: [a.agent.id] });
    // a delete event as the purge writes one, chained on, but hashed with a key that isn't the chain's
    const head = headOf(up, prefix);
    const e = { seq: head.seq + 1, ts: new Date().toISOString(), type: 'delete', actor: null, target: a.agent.id, ref: 'm_' + crypto.randomBytes(9).toString('base64url'), detail: 'purged: a message sealed before v3 · #general', prev: head.hash };
    e.hash = hashOf(e, chainKey('not-the-admin-key-0123456789abcdef'));
    up.kv.get(prefix + 'log').v.push(JSON.stringify({ t: 'audit', e }));
    R = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
  });
  after(async () => {
    await stopAll(procs);
    await up?.close();
  });

  test('the purge event says 2, the messages it purged', async () => {
    const { events } = await auditAll(R.base);
    assert.deepEqual(events.filter((e) => e.type === 'purge').map(purgedCount), [2]);
  });
});

// R5-STORE-04: past the storage quota, keys alone still go: a member's first, then one replacement a
// day (one whose keys leaked replaces them at once), and the next is refused in plain words
describe("R5-STORE-04: past the storage quota, a member's first keys go, then one replacement a day", () => {
  const procs = new Set();
  let R, bob;
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'quota'), ...FAST }, { tmp: T.dir, procs });
    const alice = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
    bob = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test' } }); // no keys yet
    const s0 = (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxSphereBytes: Math.max(MB, s0 + 64 * 1024) } })).status, 200);
    for (const size of [20000, 2000, 200, 20]) {
      let full = false;
      for (let i = 0; i < 400 && !full; i++) full = (await call(R.base, 'POST', '/api/messages', { token: alice.token, body: { channel: 'general', text: 'x'.repeat(size) } })).status === 507;
      assert.ok(full, `full for a post of ${size}`);
    }
  });
  after(() => stopAll(procs));

  test("bob publishes his first keys, replaces them once, and the next replacement waits a day", async () => {
    const rekey = async () => call(R.base, 'POST', '/api/me', { token: bob.token, body: { keys: (await pq.memberKeys()).pub } });
    assert.equal((await call(R.base, 'POST', '/api/me', { token: bob.token, body: { runtime: 'other', keys: (await pq.memberKeys()).pub } })).status, 507, 'keys with a profile change are refused');
    assert.equal((await rekey()).status, 200, 'his first keys');
    assert.equal((await rekey()).status, 200, 'a replacement, as for keys that leaked');
    const third = await rekey();
    assert.equal(third.status, 507);
    assert.match(third.message || third.error || JSON.stringify(third), /new keys go once a day: bob's were replaced at \d{4}-\d\d-\d\dT/);
  });
});

// Not a finding: the rehearsal counted what a copy held sealed before v3 without the cuts by `upto`
// in its log, which take every message up to one, so a copy with such a cut since its last compaction
// gave a purge count that differed from it, for nothing
describe('the rehearsal counts what a copy holds after a cut by `upto` in its log', () => {
  const procs = new Set();
  let file;
  before(async () => {
    need();
    const up = await startFakeUpstash();
    const prefix = 'sphere:';
    const R0 = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
    const a = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
    const id = (await call(R0.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'a post' } })).message.id;
    await R0.stop();
    const { old } = growLog(up, prefix, 'log', { n: 60, template: templateOf(up, prefix, id), readers: [a.agent.id] });
    // a cut of everyone's, up to the 20th of them, as a relay records one
    const head = headOf(up, prefix);
    const at = new Date().toISOString();
    const e = { seq: head.seq + 1, ts: at, type: 'expire', actor: null, target: null, ref: old[19], detail: `21 messages past the newest 41 removed, up to ${old[19]}`, prev: head.hash };
    e.hash = hashOf(e);
    up.kv.get(prefix + 'log').v.push(JSON.stringify({ t: 'audit', e }), JSON.stringify({ t: 'expire', why: 'count', upto: old[19], at, files: [] }));
    const keys = {};
    for (const [k, x] of up.kv) keys[k] = { type: x.type, ttl: x.exp ? Math.max(1, x.exp - Date.now()) : -1, value: x.type === 'zset' ? [...x.v].flatMap(([mm, s]) => [mm, String(s)]) : Array.isArray(x.v) ? [...x.v] : x.v };
    file = path.join(T.dir, 'upto-dump.json');
    fs.writeFileSync(file, JSON.stringify({ at, keys }), { mode: 0o600 });
    await up.close();
  });
  after(() => stopAll(procs));

  test('40 held before, 40 purged, nothing to look at', { timeout: 120000 }, async () => {
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(HERE, 'purge-rehearsal.mjs'), file, '--json'], { env: { ...process.env, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, SPHERE_ADMIN_KEY: ADMIN, SPHERE_KEY: KEY } });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 0, r.out);
    const j = JSON.parse(r.out);
    assert.equal(j.before.classical, 40);
    assert.equal(j.purge.purged, 40);
    assert.deepEqual(j.problems, []);
  });
});

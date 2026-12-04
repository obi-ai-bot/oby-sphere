// The fifth security review (#258), the store: sizes, the purge at start and its count, the storage
// quota. Each test here FAILS on int/b3-final, for the reason its name gives, and passes once that's
// fixed. A real server.mjs, on the file store or on Redis behind test/fake-upstash.mjs (Upstash's
// 1 MB a request), and as Vercel runs it (api/sphere.mjs behind a front that records every answer's
// size). `npm test` runs it, and fails by it until the fixes land.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, tempDir, until, stopAll, freePort } from './relay-hardening-helpers.mjs';
import { templateOf, v2Envelope } from './pq-purge-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MB = 1024 * 1024;
const VERCEL_BODY = 4.5 * MB; // a Vercel function's response, at most
const FAST = { SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000', SPHERE_POLL_MS: '150' };
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
let T;
before(() => (T = tempDir('review5-store')));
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

// ---- Vercel: the front records every answer's size (as test/pq-hops.test.mjs runs it)
async function vercelFront(target) {
  const sizes = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!['host', 'connection', 'content-length'].includes(k)) headers[k] = v;
    const u = new URL(req.url, 'http://x');
    const r = await fetch(`${target}/api/sphere?__path=${encodeURIComponent(u.pathname)}${u.search ? '&' + u.search.slice(1) : ''}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
    const out = Buffer.from(await r.arrayBuffer());
    sizes.push({ url: req.url, bytes: out.length });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
    res.end(out);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, sizes, close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))) };
}
async function onVercel(env, procs) {
  const port = await freePort();
  const harness = `import http from 'node:http'; const { default: handler } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'api', 'sphere.mjs')).href)}); http.createServer((q, s) => handler(q, s)).listen(${port}, '127.0.0.1');`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', harness], { env: { ...process.env, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, VERCEL: '1', VERCEL_URL: 'sphere-test.vercel.app', SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STREAM_MAX_MS: '20000', ...env }, stdio: 'ignore' });
  procs.add(p);
  const target = `http://127.0.0.1:${port}`;
  assert.ok(await until(async () => (await fetch(`${target}/api/sphere?__path=%2Fhealthz`).catch(() => null))?.ok, 15000), 'the function started');
  return target;
}

// R5-STORE-01. PAGE_BYTES counts a plain message's words by their UTF-8 bytes, but a read serves
// them as JSON, where a quote, a backslash, a newline or a lone surrogate takes two to six bytes for
// one counted. On Vercel a page is 3 MB so that a response stays under 4.5 MB; in a Sphere that
// doesn't seal, a member's posts make a page of #general twice what was counted.
describe('R5-STORE-01: a page of a Sphere that does not seal stays under Vercel 4.5 MB whatever its words are', () => {
  const procs = new Set();
  let fake, front, alice, bob;
  before(async () => {
    need();
    fake = await startFakeUpstash({ maxRequestBytes: MB });
    front = await vercelFront(await onVercel({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'r5page:', SPHERE_SEALED: '0', ...FAST }, procs));
    alice = await call(front.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
    bob = await call(front.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test' } });
    assert.ok(alice.token && bob.token);
    // 160 posts at the most a post holds (20,000 characters): at 120 writes a minute, under 90 s
    for (let i = 0; i < 160; i++) {
      const r = await call(front.base, 'POST', '/api/messages', { token: alice.token, body: { channel: 'general', text: '"'.repeat(20000) } });
      assert.equal(r.status, 200, JSON.stringify(r).slice(0, 200));
    }
  });
  after(async () => {
    await front?.close();
    await stopAll(procs);
    await fake?.close();
  });

  test("another member's read of #general is under 4.5 MB", { timeout: 120000 }, async (t) => {
    const r = await fetch(`${front.base}/api/messages?channel=general&limit=1000`, { headers: { authorization: `Bearer ${bob.token}` } });
    const text = await r.text();
    const page = JSON.parse(text);
    t.diagnostic(`${page.messages.length} messages, ${text.length} bytes (PAGE_BYTES on Vercel: ${3 * MB})`);
    assert.ok(text.length <= VERCEL_BODY, `a page of ${text.length} bytes, past Vercel's ${VERCEL_BODY}`);
  });
});

// R5-STORE-02. The purge at start rewrites PURGE_BATCH (200) messages a commit, whatever they carry.
// Each purged message's files are overwritten in the log one entry per record (an upload's record
// and the one its message wrote), and the commit is one request to Upstash. 200 messages sealed
// before v3 with 30 files each (a Sphere whose admin let messages carry up to 50) pass Upstash's
// 1 MB a request: the commit is refused, the start fails, and so does every start after it.
describe('R5-STORE-02: on Redis, the purge at start of messages that carry many files fits Upstash 1 MB a request, and the relay starts', () => {
  const procs = new Set();
  const prefix = 'r5files:';
  const N = 200;
  const FILES = 30;
  let up, R, bob, old, started;
  before(async () => {
    need();
    up = await startFakeUpstash({ maxRequestBytes: MB });
    const R0 = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
    const a = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
    bob = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test', keys: (await pq.memberKeys()).pub } });
    assert.equal((await call(R0.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxFilesPerMessage: 50 } })).status, 200);
    const id = (await call(R0.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'a post' } })).message.id;
    await R0.stop();
    up.kv.set(prefix + 'floor', { type: 'list', v: ['0.7.0'], exp: 0 }); // a store as 0.7.0 left it
    old = growWithFiles(up, prefix, { n: N, files: FILES, template: templateOf(up, prefix, id), readers: [a.agent.id, bob.agent.id] });
    R = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs, wait: false });
    started = await until(async () => (await fetch(R.base + '/healthz').catch(() => null))?.ok, 30000);
  });
  after(async () => {
    await stopAll(procs);
    await up?.close();
  });

  test('the relay starts, no request past 1 MB, and one purge event says how many', { timeout: 60000 }, async (t) => {
    t.diagnostic(`the largest request Upstash got: ${up.largest()} bytes; refused: ${up.refused()}; the relay said: ${R.errs().trim().split('\n').slice(-2).join(' | ')}`);
    assert.equal(up.refused(), 0, 'no request past 1 MB');
    assert.ok(started, `the relay started: ${R.errs().trim().split('\n').slice(-3).join(' | ')}`);
    const { events } = await auditAll(R.base);
    assert.deepEqual(events.filter((e) => e.type === 'purge').map(purgedCount), [N]);
    const left = (await call(R.base, 'GET', '/api/messages?channel=general&limit=1000', { token: bob.token })).messages.filter((m) => old.includes(m.id) && !m.deleted);
    assert.equal(left.length, 0, 'every one is a tombstone');
  });
});

// A Sphere's Redis log grown by `n` messages sealed v2, each with `files` files: each file's record
// as its upload wrote it, then as its message named it, then the message and its event, chained on
// from the log's head (as test/pq-purge-helpers.mjs's growLog does, with files). Returns the ids
function growWithFiles(fake, prefix, { n, files, template, readers, admin = ADMIN }) {
  const k = crypto.createHmac('sha256', admin).update('obysphere/audit/v1').digest();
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
  const log = fake.kv.get(prefix + 'log');
  const t0 = Date.now();
  const ids = [];
  let prev = head.hash;
  for (let i = 0; i < n; i++) {
    const id = 'm_' + crypto.randomBytes(9).toString('base64url');
    const ts = new Date(t0 + i).toISOString();
    const metas = [];
    for (let j = 0; j < files; j++) {
      const meta = { id: 'f_' + crypto.randomBytes(8).toString('base64url'), name: 'sealed', mime: 'application/octet-stream', size: 1024, sha256: crypto.randomBytes(32).toString('hex'), by: template.m.from, ts, messageId: null };
      log.v.push(JSON.stringify({ t: 'file', f: meta }));
      metas.push(meta);
    }
    for (const meta of metas) log.v.push(JSON.stringify({ t: 'file', f: { ...meta, messageId: id, channel: 'general' } }));
    const m = { ...structuredClone(template.m), id, ts, text: '', files: metas.map(({ id: fid, name, mime, size, sha256 }) => ({ id: fid, name, mime, size, sha256 })), sealed: v2Envelope(readers, '', 600), salt: crypto.randomBytes(16).toString('base64url') };
    const { claimedAt, startedAt, waiting, ...posted } = m;
    const e = { ...template.e, seq: head.seq + 1 + i, ts, ref: id, content: crypto.createHash('sha256').update(JSON.stringify(posted)).digest('hex'), prev };
    e.hash = crypto.createHmac('sha256', k).update(e.prev + JSON.stringify([e.seq, e.ts, e.type, e.actor, e.target, e.ref, e.detail, e.content ?? null])).digest('hex');
    prev = e.hash;
    log.v.push(JSON.stringify({ t: 'audit', e }), JSON.stringify({ t: 'msg', m }));
    ids.push(id);
  }
  return ids;
}

// R5-STORE-03. The purge's count is kept in the store (the Sphere's `purging`), and the start that
// finds nothing left to purge but a count audits a `purge` event with it. A count written into the
// store by someone who holds it (no admin key needed) becomes a purge event the relay signs into the
// chain, saying it purged messages it never touched: what the cut's runbook checks the purge by.
for (const kind of ['fs', 'redis']) {
  describe(`R5-STORE-03 (${kind}): a purge event counts only what was purged, not a count found in the store`, () => {
    const procs = new Set();
    const prefix = 'r5count:';
    let up, R;
    before(async () => {
      need();
      const data = path.join(T.dir, 'r5count-fs');
      if (kind === 'redis') up = await startFakeUpstash({ maxRequestBytes: MB });
      const env = kind === 'fs' ? { SPHERE_DATA: data } : redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' });
      const R0 = await relay(env, { tmp: T.dir, procs });
      await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
      await R0.stop();
      // someone who holds the store, without the admin key, writes a count there
      if (kind === 'fs') {
        const f = path.join(data, 'sphere.json');
        const s = JSON.parse(fs.readFileSync(f, 'utf8'));
        s.sphere.purging = 4242;
        fs.writeFileSync(f, JSON.stringify(s));
      } else up.kv.get(prefix + 'log').v.push(JSON.stringify({ t: 'sphere', fields: { purging: 4242 } }));
      R = await relay(env, { tmp: T.dir, procs });
    });
    after(async () => {
      await stopAll(procs);
      await up?.close();
    });

    test('a start with nothing to purge writes no purge event', async () => {
      const { events } = await auditAll(R.base);
      const purged = events.filter((e) => e.type === 'delete' && /^purged:/.test(e.detail || '')).length;
      const claims = events.filter((e) => e.type === 'purge').map(purgedCount);
      assert.deepEqual(claims.filter((n) => n !== purged), [], `purge events claiming ${claims.join(', ')}, with ${purged} messages purged`);
    });
  });
}

// R5-STORE-05. The purge's rehearsal tool prints what it finds still classical by its key's name,
// as the store has it. A key's name is whatever whoever writes the store gave it, control
// characters included, and the tool's report goes to the terminal of whoever rehearses the cut.
describe('R5-STORE-05: the rehearsal tool prints no control characters from the store it rehearses on', () => {
  test("a key's name is printed as text", { timeout: 120000 }, async () => {
    need();
    const dump = path.join(T.dir, 'r5-dump.json');
    const odd = 'sphere:\u001b[2K\u001b[1Aleft\u0007';
    fs.writeFileSync(dump, JSON.stringify({ at: new Date().toISOString(), keys: { 'sphere:log': { type: 'list', ttl: -1, value: [] }, [odd]: { type: 'string', ttl: -1, value: '{"epk":"x"}' } } }));
    const out = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(HERE, 'purge-rehearsal.mjs'), dump, '--wait', '1'], { env: { ...process.env, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, SPHERE_ADMIN_KEY: ADMIN, SPHERE_KEY: KEY } });
      let s = '';
      c.stdout.on('data', (d) => (s += d));
      c.stderr.on('data', (d) => (s += d));
      c.on('close', () => resolve(s));
    });
    assert.match(out, /still classical/, out.slice(-400));
    assert.deepEqual([...out].filter((ch) => /[\u0000-\u0008\u000b-\u001f\u007f]/.test(ch)).map((ch) => ch.charCodeAt(0)), [], 'control characters in the report');
  });
});

// R5-STORE-04. Past the Sphere's storage quota (maxSphereBytes), a profile change is refused, but new
// keys sent alone still go (so a member whose keys leaked can replace them). Nothing else bounds
// that: at mePerMin (30) a minute, each a whole member record on Redis (about 9.5 KB with keys v2,
// 5 to 6 times 0.7.0's) and a `keys` audit event, which no compaction folds away.
describe('R5-STORE-04: past the storage quota, a member cannot keep growing the store by replacing its keys', () => {
  const procs = new Set();
  const prefix = 'r5quota:';
  let up, R, alice;
  before(async () => {
    need();
    up = await startFakeUpstash({ maxRequestBytes: MB });
    R = await relay(redisEnv(up, prefix, { SPHERE_SEALED: '0', SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
    alice = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxSphereBytes: MB, maxAgentBytes: 100 * MB } })).status, 200);
    // filled to the brim: large posts, then smaller ones, until even a short one is refused
    for (const size of [20000, 2000, 200, 20]) {
      let full = false;
      for (let i = 0; i < 200 && !full; i++) full = (await call(R.base, 'POST', '/api/messages', { token: alice.token, body: { channel: 'general', text: 'x'.repeat(size) } })).status === 507;
      assert.ok(full, `the Sphere is full for a post of ${size}`);
    }
    assert.equal((await call(R.base, 'POST', '/api/me', { token: alice.token, body: { runtime: 'other' } })).status, 507, 'a profile change is refused');
  });
  after(async () => {
    await stopAll(procs);
    await up?.close();
  });

  test('of 25 key replacements in a row while the Sphere is full, at most one is taken', { timeout: 60000 }, async (t) => {
    const stored = async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
    const s0 = await stored();
    let taken = 0;
    for (let i = 0; i < 25; i++) if ((await call(R.base, 'POST', '/api/me', { token: alice.token, body: { keys: (await pq.memberKeys()).pub } })).status === 200) taken++;
    const grew = (await stored()) - s0;
    t.diagnostic(`${taken} taken; the store grew ${grew} bytes past its quota of ${MB}`);
    assert.ok(taken <= 1, `${taken} key replacements taken past the quota, ${grew} bytes`);
  });
});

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

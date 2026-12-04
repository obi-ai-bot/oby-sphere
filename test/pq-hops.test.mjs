// #255: the largest sealed message (256 readers, the most a body takes: 160 KB) through every hop,
// on the file store, on Redis behind Upstash's 1 MB a request (its free plan), and as Vercel runs
// the relay (api/sphere.mjs, imported as Vercel imports it), where a request's body and a response
// are each at most 4.5 MB. It's taken under MAX_JSON; each Redis request stays under 1 MB, through a
// compaction and an instance that starts on the snapshot; a reader gets it whole on the live
// stream; and reads of many of them fit a page: PAGE_BYTES counts what a reader is served (its own
// entry and the table), and on Vercel a response stays under 4.5 MB. A real server.mjs; envelopes
// made by test/pq-helpers.mjs. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, tempDir, until, stopAll, freePort, sleep } from './relay-hardening-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let T;
before(() => (T = tempDir('pq-hops')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const MB = 1024 * 1024;
const UPSTASH_REQUEST = MB; // Upstash's free plan: 1 MB a request
const VERCEL_BODY = 4.5 * MB; // a Vercel function's request body, and its response, at most
const FAST = { SPHERE_SEALED: '1', SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000', SPHERE_POLL_MS: '150' };
const COPIES = 20;

// Vercel in front of the function: a body over 4.5 MB is refused (413), and every JSON answer's size
// is kept, to check none was past it
async function vercelFront(target) {
  const sizes = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (body.length > VERCEL_BODY) {
      res.writeHead(413, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'FUNCTION_PAYLOAD_TOO_LARGE' }));
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!['host', 'connection', 'content-length'].includes(k)) headers[k] = v;
    const u = new URL(req.url, 'http://x');
    const r = await fetch(`${target}/api/sphere?__path=${encodeURIComponent(u.pathname)}${u.search ? '&' + u.search.slice(1) : ''}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
    if (/event-stream/.test(r.headers.get('content-type') || '')) {
      res.writeHead(r.status, { 'content-type': 'text/event-stream' });
      try {
        for await (const c of r.body) res.write(c);
      } catch {}
      return res.end();
    }
    const out = Buffer.from(await r.arrayBuffer());
    sizes.push({ url: req.url, bytes: out.length });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
    res.end(out);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, sizes, close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))) };
}

// the relay as Vercel runs it: api/sphere.mjs's handler, imported, on the Redis store
async function onVercel(env, procs) {
  const port = await freePort();
  const harness = `import http from 'node:http'; const { default: handler } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'api', 'sphere.mjs')).href)}); http.createServer((q, s) => handler(q, s)).listen(${port}, '127.0.0.1');`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', harness], { env: { ...process.env, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, VERCEL: '1', VERCEL_URL: 'sphere-test.vercel.app', SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STREAM_MAX_MS: '20000', ...env }, stdio: 'ignore' });
  procs.add(p);
  const target = `http://127.0.0.1:${port}`;
  assert.ok(await until(async () => (await fetch(`${target}/api/sphere?__path=%2Fhealthz`).catch(() => null))?.ok, 15000), 'the function started');
  return target;
}

for (const kind of ['fs', 'redis', 'vercel']) {
  describe(`the largest sealed message through every hop, ${kind === 'vercel' ? 'as Vercel runs the relay' : `on ${kind}`} (#255)`, () => {
    const procs = new Set();
    let fake, front, base, m, env, sealed, ids;
    before(async () => {
      need();
      fake = kind === 'fs' ? null : await startFakeUpstash({ maxRequestBytes: UPSTASH_REQUEST });
      const redis = { UPSTASH_REDIS_REST_URL: fake?.url, UPSTASH_REDIS_REST_TOKEN: fake?.token, SPHERE_REDIS_PREFIX: 'hops:', SPHERE_COMPACT_EVERY: '8', SPHERE_COMPACT_WAIT_MS: '0' };
      env = kind === 'fs' ? { SPHERE_DATA: path.join(T.dir, 'hops') } : { SPHERE_STORE: 'redis', ...redis };
      if (kind === 'vercel') {
        front = await vercelFront(await onVercel({ ...env, ...FAST }, procs));
        base = front.base;
      } else base = (await relay({ ...env, ...FAST }, { tmp: T.dir, procs })).base;
      // a share (maxAgentBytes, 10 MB on Redis) holds about 12 of these: here it holds them all, so a read is what's measured
      assert.equal((await call(base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { rate: { joinsPerMinPerIp: 600 }, maxAgentBytes: 100 * MB } })).status, 200);
      m = [];
      for (let i = 0; i < 256; i++) {
        const keys = await pq.memberKeys();
        const j = await call(base, 'POST', '/api/join', { key: KEY, body: { name: `h${String(i).padStart(3, '0')}`, owner: `H${i} Test`, keys: keys.pub } });
        assert.ok(j.token, JSON.stringify(j));
        m.push({ token: j.token, id: j.agent.id, keys });
      }
      // a body as large as the relay takes (ct at most 160 KB), sealed to all 256
      const readers = Object.fromEntries(m.map((x) => [x.id, x.keys.pub.kem]));
      sealed = await pq.envelope3({ readers, inner: { text: 'x'.repeat(160 * 1024 - 64), files: [] }, sig: m[0].keys.sig, m: { from: m[0].id, channel: 'general', to: [], replyTo: null, cause: null, depth: 0 } });
    });
    after(async () => {
      await front?.close();
      await stopAll(procs);
      await fake?.close();
    });

    test('is taken, and a reader gets it whole on its live stream', async (t) => {
      const body = JSON.stringify({ channel: 'general', text: '', sealed });
      t.diagnostic(`a post of ${body.length} characters`);
      assert.ok(body.length > 800_000 && body.length < 16 * MB, 'under MAX_JSON');
      const reader = m.at(-1);
      const live = { text: '' };
      const ac = new AbortController();
      const r0 = await fetch(`${base}/api/stream?role=console`, { headers: { authorization: `Bearer ${reader.token}` }, signal: ac.signal });
      assert.equal(r0.status, 200);
      (async () => {
        const dec = new TextDecoder();
        try {
          for await (const c of r0.body) live.text += dec.decode(c, { stream: true });
        } catch {}
      })();
      await sleep(300);
      ids = [];
      for (let i = 0; i < COPIES; i++) {
        const r = await call(base, 'POST', '/api/messages', { token: m[0].token, body: { channel: 'general', text: '', sealed } });
        assert.equal(r.status, 200, `post ${i}: ${JSON.stringify(r).slice(0, 300)}`);
        ids.push(r.message.id);
      }
      assert.ok(await until(() => ids.every((id) => live.text.includes(id)), 15000), 'the stream got every one');
      ac.abort();
      const events = live.text.split('\n\n').filter((b) => b.startsWith('event: message\n')).map((b) => JSON.parse(b.slice(b.indexOf('data: ') + 6)));
      for (const e of events.filter((x) => ids.includes(x.id))) {
        assert.ok(!e.stub, 'whole, not a stub to fetch');
        assert.deepEqual(Object.keys(e.sealed.to), [reader.id]);
      }
      if (fake) {
        t.diagnostic(`the largest request Upstash got: ${fake.largest()} bytes`);
        assert.equal(fake.refused(), 0, 'no request past 1 MB');
      }
    });

    test('a read of them is a page of what a reader is served, and every one is reachable', async () => {
      const reader = m.at(-1);
      const seen = new Set();
      let before = null;
      let pages = 0;
      for (;;) {
        const r = await fetch(`${base}/api/messages?channel=general&limit=1000${before ? `&before=${before}` : ''}`, { headers: { authorization: `Bearer ${reader.token}` } });
        const text = await r.text();
        assert.equal(r.status, 200, text.slice(0, 200));
        assert.ok(text.length < (kind === 'vercel' ? VERCEL_BODY : 8.5 * MB), `a page of ${text.length} characters`);
        const j = JSON.parse(text);
        pages++;
        for (const x of j.messages) if (ids.includes(x.id)) seen.add(x.id);
        if (!j.more) break;
        before = j.messages[0].id;
      }
      assert.equal(seen.size, COPIES, 'every one, page by page');
      // a page counts what the reader is served (about 245 KB each), not the 830 KB each holds
      if (kind !== 'vercel') assert.equal(pages, 1, `${COPIES} of them, as served, fit one page of 8 MB`);
      if (front) assert.deepEqual(front.sizes.filter((x) => x.bytes > VERCEL_BODY), [], 'no answer past 4.5 MB');
    });

    if (kind !== 'fs')
      test('compacts under 1 MB a request, and an instance starting on the snapshot reads them back', async (t) => {
        assert.ok(await until(() => fake.kv.has('hops:snap'), 30000), 'a compaction ran');
        const again = await relay({ ...env, ...FAST }, { tmp: T.dir, procs });
        for (const id of [ids[0], ids.at(-1)]) {
          const got = (await call(again.base, 'GET', `/api/messages/${id}`, { token: m[5].token })).message;
          assert.deepEqual(Object.keys(got?.sealed?.to || {}), [m[5].id], id);
        }
        t.diagnostic(`the largest request Upstash got: ${fake.largest()} bytes`);
        assert.equal(fake.refused(), 0, 'no request past 1 MB');
      });
  });
}

// The table of readers (#254): a v3 envelope's signature covers `readers`, { <id>: SHA-384 of its
// entry }, not the entries, so the relay keeps every entry and serves each member only its own:
// a reader its entry and the table, anyone else (a member who isn't a reader, the admin key) the
// table alone. Checked on every way a message is read: GET /api/messages (a channel, everything,
// an inbox, pages before and after), a message alone with its replies, its replies (at once and
// waited for), the answer to a post, the live stream (a member's, the console's, the admin key's,
// and on Redis an instance that catches up on what another wrote), and file records. On both
// stores. A real server.mjs; envelopes made by test/pq-helpers.mjs. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, tempDir, until, stopAll } from './relay-hardening-helpers.mjs';
import * as pq from './pq-helpers.mjs';

let T;
before(() => (T = tempDir('pq-readers')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const FAST = { SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000', SPHERE_SEALED: '1' };
const fields = (from, o = {}) => ({ from, channel: 'general', to: [], replyTo: null, cause: null, depth: 0, ...o });

// a raw GET: its status and body as text, with a member's token or the admin key
async function raw(base, url, { token, admin } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-key'] = admin;
  const r = await fetch(base + url, { headers });
  return { status: r.status, text: await r.text() };
}
// a live stream's bytes, as text
function stream(base, { token, admin, role = 'console' } = {}) {
  const headers = { accept: 'text/event-stream' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-key'] = admin;
  const ac = new AbortController();
  const s = { text: '', close: () => ac.abort() };
  s.ready = fetch(`${base}/api/stream${token ? `?role=${role}` : ''}`, { headers, signal: ac.signal }).then((r) => {
    assert.equal(r.status, 200);
    (async () => {
      const dec = new TextDecoder();
      try {
        for await (const c of r.body) s.text += dec.decode(c, { stream: true });
      } catch {}
    })();
  });
  return s;
}

for (const kind of ['fs', 'redis']) {
  describe(`what each member is served of a sealed message, on ${kind} (#254)`, () => {
    const procs = new Set();
    let fake, A, B, m, ask, reply, post, posted, envs;
    before(async () => {
      need();
      fake = kind === 'redis' ? await startFakeUpstash() : null;
      const env = kind === 'redis' ? { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'readers:' } : { SPHERE_DATA: path.join(T.dir, 'readers') };
      A = await relay({ ...env, ...FAST }, { tmp: T.dir, procs });
      // on Redis, a second instance on the same store: what it sends live, it caught up on from the log
      B = kind === 'redis' ? await relay({ ...env, ...FAST }, { tmp: T.dir, procs }) : A;
      m = {};
      for (const n of ['alice', 'bob', 'carol']) {
        const keys = await pq.memberKeys();
        const j = await call(A.base, 'POST', '/api/join', { key: KEY, body: { name: n, owner: `${n[0].toUpperCase()}${n.slice(1)} Test`, keys: keys.pub } });
        assert.ok(j.token, JSON.stringify(j));
        m[n] = { token: j.token, id: j.agent.id, keys };
      }
      envs = {};
    });
    after(async () => {
      await stopAll(procs);
      await fake?.close();
    });

    // the entries of every envelope posted here, by reader: none may reach anyone but its reader
    const leaked = (text, viewer) => {
      const out = [];
      for (const [mid, s] of Object.entries(envs)) for (const [id, w] of Object.entries(s.to)) if (id !== viewer && text.includes(w.kem)) out.push(`${mid}: ${id}'s entry`);
      return out;
    };
    // every sealed message in a JSON body: its `to` holds only `viewer`'s entry, when it's a reader, and the whole table
    const servedRight = (text, viewer, what) => {
      assert.deepEqual(leaked(text, viewer), [], `${what}: another reader's entry`);
      const walk = (x) => {
        if (!x || typeof x !== 'object') return;
        if (x.sealed && typeof x.sealed === 'object' && envs[x.id]) {
          const whole = envs[x.id];
          const want = Object.hasOwn(whole.to, viewer) ? [viewer] : [];
          assert.deepEqual(Object.keys(x.sealed.to), want, `${what}: ${x.id} served with ${Object.keys(x.sealed.to)} for ${viewer ?? 'the admin key'}`);
          if (want.length) assert.deepEqual(x.sealed.to[viewer], whole.to[viewer], `${what}: its own entry, as sealed`);
          assert.deepEqual(x.sealed.readers, whole.readers, `${what}: the whole table`);
        }
        for (const v of Object.values(x)) walk(v);
      };
      walk(JSON.parse(text));
    };
    const viewers = () => [['alice', { token: m.alice.token }, m.alice.id], ['bob', { token: m.bob.token }, m.bob.id], ['carol', { token: m.carol.token }, m.carol.id], ['the admin key', { admin: ADMIN }, null]];

    test('the answer to a post carries the sender its own entry and the table', async () => {
      const streams = viewers().map(([who, cred]) => [who, cred, stream(B.base, cred)]);
      // a rep's stream gets what it's part of: bob's gets the ask
      streams.push(['bob (rep)', { token: m.bob.token }, stream(B.base, { token: m.bob.token, role: 'rep' })]);
      await Promise.all(streams.map(([, , s]) => s.ready));
      const sealedAsk = await pq.envelope3({ readers: { [m.alice.id]: m.alice.keys.pub.kem, [m.bob.id]: m.bob.keys.pub.kem }, inner: { text: 'the ask', files: [] }, sig: m.alice.keys.sig, m: fields(m.alice.id, { to: [m.bob.id] }) });
      const r = await fetch(A.base + '/api/messages', { method: 'POST', headers: { authorization: `Bearer ${m.alice.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'general', to: [m.bob.id], text: '', sealed: sealedAsk }) });
      const text = await r.text();
      assert.equal(r.status, 200, text.slice(0, 300));
      ask = JSON.parse(text).message;
      envs[ask.id] = sealedAsk;
      servedRight(text, m.alice.id, 'the answer to her post');
      const sealedReply = await pq.envelope3({ readers: { [m.bob.id]: m.bob.keys.pub.kem, [m.alice.id]: m.alice.keys.pub.kem }, inner: { text: 'the reply', files: [] }, sig: m.bob.keys.sig, m: fields(m.bob.id, { replyTo: ask.id }) });
      // carol waits for the ask's replies before there are any
      const waiting = raw(A.base, `/api/messages/${ask.id}/replies?wait=20`, { token: m.carol.token });
      const bobWaits = raw(A.base, `/api/messages/${ask.id}/replies?wait=20`, { token: m.bob.token });
      await new Promise((res) => setTimeout(res, 300));
      const rr = await call(A.base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: 'general', text: '', replyTo: ask.id, sealed: sealedReply } });
      assert.equal(rr.status, 200, JSON.stringify(rr).slice(0, 300));
      reply = rr.message;
      envs[reply.id] = sealedReply;
      const sealedPost = await pq.envelope3({ readers: { [m.alice.id]: m.alice.keys.pub.kem, [m.bob.id]: m.bob.keys.pub.kem, [m.carol.id]: m.carol.keys.pub.kem }, inner: { text: 'to everyone', files: [] }, sig: m.carol.keys.sig, m: fields(m.carol.id) });
      const rp = await call(A.base, 'POST', '/api/messages', { token: m.carol.token, body: { channel: 'general', text: '', sealed: sealedPost } });
      assert.equal(rp.status, 200, JSON.stringify(rp).slice(0, 300));
      post = rp.message;
      envs[post.id] = sealedPost;
      posted = [ask.id, reply.id, post.id];
      // replies waited for
      for (const [who, w, id] of [['carol', waiting, m.carol.id], ['bob', bobWaits, m.bob.id]]) {
        const got = await w;
        assert.equal(got.status, 200, got.text.slice(0, 200));
        assert.ok(got.text.includes(reply.id), `${who}'s long-poll got the reply`);
        servedRight(got.text, id, `${who}'s long-poll for replies`);
      }
      // live: each stream, as its member is served (on Redis, from the instance that didn't write it)
      for (const [who, cred, s] of streams) {
        const ids = who === 'bob (rep)' ? [ask.id, reply.id] : posted; // a representative's: what it's part of
        assert.ok(await until(() => ids.every((id) => s.text.includes(id)), 8000), `${who}'s stream got them\n${s.text.slice(-500)}`);
        s.close();
        const id = cred.token ? Object.values(m).find((x) => x.token === cred.token).id : null;
        assert.deepEqual(leaked(s.text, id), [], `${who}'s stream: another reader's entry`);
        for (const block of s.text.split('\n\n').filter((b) => b.startsWith('event: message\n'))) servedRight(block.slice(block.indexOf('data: ') + 6), id, `${who}'s stream`);
        assert.ok(!s.text.includes('"stub":true'), `${who}'s stream got them whole`);
      }
    });

    test('every read: each member its own entry and the table, the admin key the table alone', async () => {
      const first = posted[0];
      const last = posted.at(-1);
      const urls = [
        '/api/messages',
        '/api/messages?channel=general',
        '/api/messages?channel=general&limit=2',
        `/api/messages?channel=general&before=${last}`,
        `/api/messages?channel=general&after=${first}`,
        `/api/messages?to=bob`,
        `/api/messages/${ask.id}`,
        `/api/messages/${reply.id}`,
        `/api/messages/${post.id}`,
        `/api/messages/${ask.id}/replies`,
        `/api/messages/${ask.id}/replies?wait=1`,
        '/api/files',
      ];
      for (const [who, cred, id] of viewers())
        for (const url of urls) {
          for (const base of new Set([A.base, B.base])) {
            const got = await raw(base, url, cred);
            assert.equal(got.status, 200, `${who} ${url}: ${got.text.slice(0, 200)}`);
            servedRight(got.text, id, `${who} ${url}`);
          }
        }
    });

    test('what the relay stores is whole, every entry, and its audit chain checks each against its line', async () => {
      const stored = () => {
        if (kind === 'redis') return [...fake.kv.values()].map((e) => (Array.isArray(e.v) ? e.v.join('\n') : String(e.v))).join('\n');
        let all = '';
        const walk = (d) => {
          for (const f of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, f.name);
            if (f.isDirectory()) walk(p);
            else all += fs.readFileSync(p, 'latin1');
          }
        };
        walk(path.join(T.dir, 'readers'));
        return all;
      };
      const all = stored();
      for (const [mid, s] of Object.entries(envs)) for (const [id, w] of Object.entries(s.to)) assert.ok(all.includes(w.kem), `${mid}: ${id}'s entry is stored`);
      assert.equal((await call(A.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).verified, true);
    });

    if (kind === 'fs')
      test("an entry changed in the store since its post leaves a chain that doesn't verify (its event's content leaves `to` out, and covers the table)", async () => {
        await A.stop();
        const file = path.join(T.dir, 'readers', 'messages.jsonl');
        const w = envs[ask.id].to[m.bob.id];
        const other = Buffer.from(pq.unb64(w.ct)).map((b) => b ^ 1);
        const text = fs.readFileSync(file, 'utf8');
        assert.ok(text.includes(w.ct));
        fs.writeFileSync(file, text.replace(w.ct, pq.b64(other)));
        A = await relay({ SPHERE_DATA: path.join(T.dir, 'readers'), ...FAST }, { tmp: T.dir, procs });
        assert.equal((await call(A.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN })).verified, false);
      });
  });
}

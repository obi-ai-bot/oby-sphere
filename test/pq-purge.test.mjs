// The purge at start on the Redis store (#256; test/pq-relay.test.mjs has it on the fs store): a
// message sealed before v3 that the relay still holds, in its log or folded into a snapshot,
// becomes a tombstone when the relay starts, audited once, and no copy of its envelope is left in
// Redis but the snapshot a compaction replaced, which is set to go within 15 minutes (as after any
// deletion: instances still reading it finish first). A real server.mjs on test/fake-upstash.mjs.
// `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startFakeUpstash } from './fake-upstash.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { KEY, ADMIN, SERVER, relay, call, audit, tempDir, until, rechain, contentOf, stopAll, sleep } from './relay-hardening-helpers.mjs';
import { templateOf, growLog, relabelFs, relabelRedis, v2Envelope, inRedis, inFolder, classicalIn } from './pq-purge-helpers.mjs';
import { sealedSphere, stop, KEY as SEALED_KEY } from './sealing-hostile-helpers.mjs';
import * as pq from './pq-helpers.mjs';

let T, fake;
before(async () => {
  T = tempDir('pq-purge');
  fake = await startFakeUpstash();
});
after(async () => {
  await fake?.close();
  T.remove();
});
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');

for (const where of ['the log', 'a snapshot']) {
  describe(`on Redis, a message sealed before v3 in ${where} is purged when the relay starts (#256)`, () => {
    const procs = new Set();
    const prefix = `pqpurge${where === 'the log' ? 'l' : 's'}:`;
    const env = () => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_EVERY: where === 'the log' ? '0' : '4', SPHERE_COMPACT_WAIT_MS: '0' });
    const MARK = pq.b64(Buffer.from(`CLASSICAL-REDIS-${crypto.randomBytes(6).toString('hex')}-`.repeat(3)));
    const mine = () => [...fake.kv.entries()].filter(([k]) => k.startsWith(prefix));
    // the keys of this Sphere that hold the envelope, with when each goes (0: kept)
    const holding = () => mine().filter(([, e]) => JSON.stringify(e.type === 'zset' ? [...e.v] : e.v).includes(MARK)).map(([k, e]) => [k, e.exp || 0]);
    let R, a, b, old, kept;
    before(async () => {
      need();
      R = await relay(env(), { tmp: T.dir, procs });
      const keys = { alice: await pq.memberKeys(), bob: await pq.memberKeys() };
      a = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: keys.alice.pub } });
      b = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test', keys: keys.bob.pub } });
      old = (await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', to: ['bob'], text: 'placeholder' } })).message.id;
      kept = (await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'PLAIN-KEPT a plain message stays' } })).message.id;
      if (where === 'a snapshot') {
        for (let i = 0; i < 8; i++) await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: `more ${i}` } });
        await until(async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN }), mine().some(([k, e]) => k.startsWith(`${prefix}snap:`) && JSON.stringify(e.v).includes(old))), 8000);
        assert.ok(mine().some(([k, e]) => k.startsWith(`${prefix}snap:`) && JSON.stringify(e.v).includes(old)), 'the message is folded into a snapshot');
      }
      await R.stop();
      // what a relay from before the cut would have kept: the message sealed in v2, wherever it is
      const v2 = { v: 2, epk: pq.b64(crypto.randomBytes(32)), iv: pq.b64(crypto.randomBytes(12)), ct: MARK, tag: pq.b64(crypto.randomBytes(16)), to: { [b.agent.id]: { iv: pq.b64(crypto.randomBytes(12)), ct: pq.b64(crypto.randomBytes(32)), tag: pq.b64(crypto.randomBytes(16)) } }, sig: pq.b64(crypto.randomBytes(64)), nonce: pq.b64(crypto.randomBytes(16)), sent: new Date().toISOString(), commit: pq.b64(crypto.randomBytes(32)), sig2: pq.b64(crypto.randomBytes(64)) };
      let planted = null;
      const seal = (o) => {
        if (!o || typeof o !== 'object') return false;
        if (o.id === old && 'text' in o) return Object.assign(o, { text: '', sealed: v2 }), (planted = o), true;
        return Object.values(o).some(seal);
      };
      for (const [, e] of mine()) {
        if (e.type !== 'list') continue;
        e.v = e.v.map((s) => {
          try {
            const o = JSON.parse(s);
            return seal(o) ? JSON.stringify(o) : s;
          } catch {
            return s;
          }
        });
      }
      assert.ok(holding().length, 'the v2 envelope is in Redis');
      // and its own event says so, as a relay from before the cut recorded it, chained again with
      // the admin key wherever the events are (the log, and a snapshot's [position, operation])
      const lists = mine().filter(([, e]) => e.type === 'list');
      const opOf = (str) => {
        try {
          const o = JSON.parse(str);
          const op = Array.isArray(o) ? o[1] : o;
          return op?.t === 'audit' ? { o, op } : null;
        } catch {
          return null;
        }
      };
      const bySeq = new Map();
      for (const [, e] of lists) for (const str of e.v) if (opOf(str)) bySeq.set(opOf(str).op.e.seq, opOf(str).op.e);
      const fixed = new Map(rechain([...bySeq.values()].sort((x, y) => x.seq - y.seq), old, contentOf(planted)).map((e) => [e.seq, e]));
      for (const [, e] of lists)
        e.v = e.v.map((str) => {
          const a = opOf(str);
          if (!a) return str;
          a.op.e = fixed.get(a.op.e.seq);
          return JSON.stringify(a.o);
        });
      R = await relay(env(), { tmp: T.dir, procs });
    });
    after(() => stopAll(procs));

    test('it is a tombstone, the purge is audited once, and no copy is left but in a snapshot that goes within 15 minutes', async () => {
      const msgs = (await call(R.base, 'GET', '/api/messages?channel=general', { token: b.token })).messages;
      const was = msgs.find((x) => x.id === old);
      assert.ok(!was || !was.sealed, `a tombstone: ${JSON.stringify(was)?.slice(0, 200)}`);
      assert.equal(msgs.find((x) => x.id === kept)?.text, 'PLAIN-KEPT a plain message stays', 'other messages stay');
      const purges = (await audit(R.base)).filter((e) => e.type === 'purge');
      assert.equal(purges.length, 1, 'one purge, audited');
      assert.match(purges[0].detail, /\b1\b/);
      assert.equal((await call(R.base, 'GET', '/api/audit', { admin: ADMIN })).verified, true);
      const soon = Date.now() + 900e3 + 5000;
      await until(async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN }), holding().every(([, exp]) => exp && exp <= soon)), 8000);
      assert.deepEqual(holding().filter(([, exp]) => !exp || exp > soon), [], 'keys that keep the v2 envelope');
      if (where === 'the log') assert.deepEqual(holding(), [], 'nothing was folded, so nothing is left');
    });

    test('a second start finds nothing to purge, and audits nothing', async () => {
      await R.stop();
      R = await relay(env(), { tmp: T.dir, procs });
      assert.equal((await audit(R.base)).filter((e) => e.type === 'purge').length, 1);
    });
  });
}

// A message relabelled as sealed before v3 in the store, by someone without the admin key (its own
// event still says what was posted): the purge still takes its envelope, as it takes any classical
// one, but its delete event carries the message as stored, as a member's own deletion's does, so the
// chain doesn't verify, as it doesn't for any message changed in the store. Nothing gets a message
// deleted with a chain that hides it. The fs store.
describe('a message relabelled as v2 in the store, its audit record left as it was, is purged with a chain that says so (#256)', () => {
  const procs = new Set();
  const data = () => path.join(T.dir, 'tamper');
  const MARK = pq.b64(Buffer.from(`RELABELLED-${crypto.randomBytes(6).toString('hex')}-`.repeat(3)));
  let R, a, old, kept;
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: data(), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    const keys = await pq.memberKeys();
    a = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: keys.pub } });
    old = (await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'TAMPERED words alice posted' } })).message.id;
    kept = (await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text: 'PLAIN-KEPT a plain message stays' } })).message.id;
    assert.equal((await call(R.base, 'GET', '/api/audit', { admin: ADMIN })).verified, true, 'the chain verifies before');
    await R.stop();
    const file = path.join(data(), 'messages.jsonl');
    const v2 = { v: 2, epk: pq.b64(crypto.randomBytes(32)), iv: pq.b64(crypto.randomBytes(12)), ct: MARK, tag: pq.b64(crypto.randomBytes(16)), to: { [a.agent.id]: { iv: pq.b64(crypto.randomBytes(12)), ct: pq.b64(crypto.randomBytes(32)), tag: pq.b64(crypto.randomBytes(16)) } }, sig: pq.b64(crypto.randomBytes(64)), nonce: pq.b64(crypto.randomBytes(16)), sent: new Date().toISOString(), commit: pq.b64(crypto.randomBytes(32)), sig2: pq.b64(crypto.randomBytes(64)) };
    const lines = fs.readFileSync(file, 'utf8').split('\n').map((l) => {
      if (!l.trim()) return l;
      const o = JSON.parse(l);
      return o.id === old ? JSON.stringify(Object.assign(o, { text: '', sealed: v2 })) : l;
    });
    fs.writeFileSync(file, lines.join('\n'));
    R = await relay({ SPHERE_DATA: data(), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
  });
  after(() => stopAll(procs));

  test('its envelope goes, and the chain no longer verifies', async () => {
    const msgs = (await call(R.base, 'GET', '/api/messages?channel=general', { token: a.token })).messages;
    const was = msgs.find((x) => x.id === old);
    assert.ok(!was || !was.sealed, `a tombstone: ${JSON.stringify(was)?.slice(0, 200)}`);
    assert.equal(msgs.find((x) => x.id === kept)?.text, 'PLAIN-KEPT a plain message stays');
    assert.ok(!fs.readFileSync(path.join(data(), 'messages.jsonl'), 'latin1').includes(MARK), 'no byte of the envelope is left in the log');
    const events = await audit(R.base);
    const own = events.find((e) => e.ref === old && e.type === 'post');
    const del = events.find((e) => e.ref === old && e.type === 'delete');
    assert.ok(own && del, 'its post and its delete are in the log');
    assert.notEqual(del.content, own.content, 'the delete event says what the store held, not what was posted');
    assert.equal((await call(R.base, 'GET', '/api/audit', { admin: ADMIN })).verified, false, 'the chain reports the change');
  });
});

// ---- what the cases below share

// every audit event, page by page (GET /api/audit gives 1,000 at most)
async function auditAll(base) {
  const out = [];
  for (let after = 0; ; ) {
    const page = await call(base, 'GET', `/api/audit?after=${after}&limit=1000`, { admin: ADMIN });
    out.push(...page.events);
    if (page.events.length < 1000) return { events: out, verified: page.verified, head: page.head };
    after = page.events.at(-1).seq;
  }
}
// every message of a channel `token` reads, page by page
async function allMessages(base, token, channel = 'general') {
  const out = [];
  for (let before = ''; ; ) {
    const page = (await call(base, 'GET', `/api/messages?channel=${channel}&limit=1000${before ? `&before=${before}` : ''}`, { token })).messages || [];
    out.unshift(...page);
    if (!page.length) return out;
    before = page[0].id;
  }
}
// until every instance shows the same audit head, twice in a row (test/compaction.test.mjs)
async function settled(...bases) {
  let last = null;
  return until(async () => {
    const heads = await Promise.all(bases.map(async (b) => JSON.stringify((await call(b, 'GET', '/api/audit?limit=1', { admin: ADMIN })).head)));
    const was = last;
    last = heads.every((h) => h === heads[0]) ? heads[0] : null;
    return last !== null && last === was;
  });
}
// a write of the purge to Redis: a commit deleting messages it purges
const purgeWrite = (cmd) => Array.isArray(cmd) && cmd[0] === 'EVAL' && String(cmd[1]).startsWith('-- obysphere:rewrite') && cmd.some((a) => typeof a === 'string' && a.includes('"purge":true'));
const purgedCount = (e) => Number(/^(\d[\d,]*) message/.exec(e.detail)?.[1].replace(/,/g, ''));

// #256: on Vercel several instances start at once on one store, and each runs the purge. Each commit
// is built on the log as it stands, so none deletes a message twice; but each instance counted only
// the batches it wrote, and audited them, so two that shared the work wrote two `purge` events, each
// with part of the count. 450 messages, three commits of 200. Each instance has an address of its own
// on one database (two fakes, one kv), so the test holds their purge commits in turn: B's first lands
// while A's waits (built before it, it fails, and A builds again), then B's second waits for A's.
const flag = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};
const within = (p, ms) => {
  let t;
  return Promise.race([p, new Promise((r) => (t = setTimeout(r, ms)))]).finally(() => clearTimeout(t));
};
describe('two relays starting at once on one Redis store purge each message once, and audit one purge with the whole count (#256)', () => {
  const procs = new Set();
  const prefix = 'pqtwo:';
  const N = 450;
  const turns = { on: false, a: 0, b: 0, bLanded: flag(), aSecond: flag() };
  let upA, upB, A, B, a, b, old;
  const env = (up) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: up.url, UPSTASH_REDIS_REST_TOKEN: up.token, SPHERE_REDIS_PREFIX: prefix, SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_EVERY: '0' });
  before(async () => {
    need();
    upA = await startFakeUpstash({
      latencyMs: 2,
      hold: async (cmd) => {
        if (!turns.on || !purgeWrite(cmd)) return;
        if (++turns.a === 1) await within(turns.bLanded.p, 15000);
        else if (turns.a === 2) turns.aSecond.open();
      },
    });
    upB = await startFakeUpstash({
      latencyMs: 2,
      kv: upA.kv,
      hold: async (cmd) => {
        if (!turns.on || !purgeWrite(cmd)) return;
        if (++turns.b === 1) setTimeout(turns.bLanded.open, 20);
        else if (turns.b === 2) {
          await within(turns.aSecond.p, 15000);
          await sleep(20); // A's lands first
        }
      },
    });
    const R = await relay(env(upA), { tmp: T.dir, procs });
    a = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
    b = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test', keys: (await pq.memberKeys()).pub } });
    const id = (await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', to: ['bob'], text: 'a question for bob' } })).message.id;
    await R.stop();
    old = growLog(upA, prefix, 'log', { n: N, template: templateOf(upA, prefix, id), readers: [a.agent.id, b.agent.id] }).old;
    turns.on = true;
    [A, B] = await Promise.all([relay(env(upA), { tmp: T.dir, procs }), relay(env(upB), { tmp: T.dir, procs })]);
  });
  after(async () => {
    await stopAll(procs);
    await upA?.close();
    await upB?.close();
  });

  test('both start, no message is deleted twice, and one purge event says 450', { timeout: 60000 }, async () => {
    for (const R of [A, B]) assert.match(R.errs(), /purged \d+ messages? sealed before v3/, 'both instances purged some of them');
    for (const R of [A, B]) assert.equal((await call(R.base, 'GET', '/api/info', { token: b.token })).me?.name, 'bob', 'both instances serve');
    assert.ok(await settled(A.base, B.base), 'both hold the same log');
    for (const R of [A, B]) {
      const { events, verified } = await auditAll(R.base);
      assert.equal(verified, true, 'the chain verifies');
      const purges = events.filter((e) => e.type === 'purge');
      assert.deepEqual(purges.map(purgedCount), [N], `one purge event, with the whole count: ${purges.map((e) => e.detail).join(' | ')}`);
      const deletes = new Map();
      for (const e of events) if (e.type === 'delete') deletes.set(e.ref, (deletes.get(e.ref) || 0) + 1);
      assert.deepEqual(old.filter((id) => deletes.get(id) !== 1), [], 'each purged message has one delete event');
      const msgs = await allMessages(R.base, b.token);
      assert.deepEqual(msgs.filter((m) => old.includes(m.id) && m.sealed).map((m) => m.id), [], 'every one is a tombstone');
    }
  });
});

// #256: a purged message's files go as a deletion's do: their bytes leave the store, and what they
// took comes back to their member's share (maxAgentBytes) and to the Sphere's (maxSphereBytes). Alice
// holds two files of 400 KB, of a share of 1 MB, and the Sphere's quota leaves 300 KB: neither she
// nor Bob may upload 400 KB more. Her first message is sealed before v3; once it's purged, she may.
for (const kind of ['fs', 'redis']) {
  describe(`${kind}: a purged message's files are deleted, and their bytes freed from its member's quota and the Sphere's (#256)`, () => {
    const procs = new Set();
    const KB = 1024;
    const prefix = 'pqfiles:';
    const dir = () => path.join(T.dir, `files-${kind}`);
    let R, a, b, M1, fA, fB, held;
    const env = () => (kind === 'fs' ? { SPHERE_DATA: dir(), SPHERE_WRITES_PER_MIN: '100000' } : { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_EVERY: '0' });
    const stored = (id) => (kind === 'fs' ? fs.existsSync(path.join(dir(), 'files', id)) : fake.kv.has(prefix + 'file:' + id));
    const upload = (tok) => fetch(R.base + '/api/files', { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'x-file-name': 'more.bin', 'content-type': 'application/octet-stream' }, body: crypto.randomBytes(400 * KB) });
    const post = async (text) => {
      const r = await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', text, files: [{ name: 'notes.bin', mime: 'application/octet-stream', data: crypto.randomBytes(400 * KB).toString('base64') }] } });
      assert.equal(r.status, 200, JSON.stringify(r).slice(0, 300));
      return r.message;
    };
    before(async () => {
      need();
      R = await relay(env(), { tmp: T.dir, procs });
      a = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
      b = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test', keys: (await pq.memberKeys()).pub } });
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxAgentBytes: 1024 * KB } })).status, 200);
      M1 = await post('the first: sealed before v3, once relabelled');
      fA = M1.files[0].id;
      fB = (await post('the second stays')).files[0].id;
      const s0 = (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxSphereBytes: s0 + 300 * KB } })).status, 200);
      held = { alice: (await upload(a.token)).status, bob: (await upload(b.token)).status };
      await R.stop();
      const seal = (m) => (m.id === M1.id ? v2Envelope([a.agent.id, b.agent.id]) : null);
      assert.deepEqual(kind === 'fs' ? relabelFs(dir(), seal) : relabelRedis(fake, prefix, seal), [M1.id]);
      R = await relay(env(), { tmp: T.dir, procs });
    });
    after(() => stopAll(procs));

    test('before the purge, neither Alice (her share) nor Bob (the Sphere\'s) could store 400 KB more', () => {
      assert.deepEqual(held, { alice: 413, bob: 507 });
    });

    test("its file's bytes are gone from the store, the other message's stay, and its delete event counts the file", async () => {
      assert.equal(stored(fA), false, "the purged message's file");
      assert.equal(stored(fB), true, "the other message's file");
      assert.equal((await fetch(`${R.base}/api/files/${fA}`, { headers: { authorization: `Bearer ${a.token}` } })).status, 404);
      const events = await audit(R.base);
      assert.match(events.find((e) => e.type === 'delete' && e.ref === M1.id)?.detail || '', /^purged: a message sealed before v3 · #general · 1 file$/);
    });

    test('what it took is free again, in her share and in the Sphere\'s: she stores 400 KB', async () => {
      const r = await upload(a.token);
      assert.equal(r.status, 200, await r.text());
    });
  });
}

// #256: nothing classical is left once the purge is done: not in the relay's store (every file of
// the data folder; every key of the Sphere in Redis, its log and tail and the snapshot the purge's
// compaction writes, but the snapshot it replaced, set to go within 15 minutes), nor in what any
// read gives (GET /api/messages, each message, the audit log). Each looked through for what only a
// v1 or v2 envelope holds ("epk", "sig2", a sealed object of version 1 or 2) and for its body.
for (const kind of ['fs', 'redis']) {
  describe(`${kind}: after the purge, nothing classical is left in the store, in compaction's output, or in any read (#256)`, () => {
    const procs = new Set();
    const prefix = 'pqleft:';
    const dir = () => path.join(T.dir, `left-${kind}`);
    const MARK = pq.b64(Buffer.from(`LEFT-${kind}-${crypto.randomBytes(6).toString('hex')}-`.repeat(3)));
    const found = (s) => classicalIn(s) || s.includes(MARK);
    let R, m, old;
    const env = () => (kind === 'fs' ? { SPHERE_DATA: dir(), SPHERE_WRITES_PER_MIN: '100000' } : { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_EVERY: '6', SPHERE_COMPACT_WAIT_MS: '0' });
    before(async () => {
      need();
      R = await relay(env(), { tmp: T.dir, procs });
      m = {};
      for (const n of ['alice', 'bob', 'carol']) m[n] = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: n, owner: `${n[0].toUpperCase()}${n.slice(1)} Test`, keys: (await pq.memberKeys()).pub } });
      const say = async (who, body) => (await call(R.base, 'POST', '/api/messages', { token: m[who].token, body: { channel: 'general', ...body } })).message;
      // an ask, its reply, a post with a file, and one in a direct conversation: each sealed before v3
      const ask = await say('alice', { to: ['bob'], text: 'an ask' });
      const reply = await say('bob', { replyTo: ask.id, text: 'its reply' });
      const withFile = await say('carol', { text: 'a post', files: [{ name: 'a.txt', mime: 'text/plain', data: Buffer.from('file words').toString('base64') }] });
      const dm = (await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: 'dm', to: ['carol'], text: 'just to carol' } })).message;
      old = [ask, reply, withFile, dm].filter(Boolean).map((x) => x.id);
      for (let i = 0; i < 8; i++) await say('carol', { text: `plain ${i}` });
      if (kind === 'redis') assert.ok(await until(() => fake.kv.has(prefix + 'snap'), 8000), 'some are folded into a snapshot');
      await R.stop();
      const readers = Object.values(m).map((x) => x.agent.id);
      const ids = new Set(old);
      const seal = (x) => (ids.has(x.id) ? v2Envelope(readers, MARK) : null);
      assert.deepEqual((kind === 'fs' ? relabelFs(dir(), seal) : relabelRedis(fake, prefix, seal)).sort(), [...old].sort());
      R = await relay(env(), { tmp: T.dir, procs });
    });
    after(() => stopAll(procs));

    test('the store holds no byte of a classical envelope', { timeout: 30000 }, async () => {
      const soon = () => Date.now() + 900e3 + 5000;
      const left = () => (kind === 'fs' ? inFolder(dir(), found) : inRedis(fake, prefix, found).filter(([, exp]) => !exp || exp > soon()).map(([k]) => k));
      await until(async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN }), left().length === 0), 15000);
      assert.deepEqual(left(), [], 'what still holds one');
      if (kind === 'redis') {
        const ptr = JSON.parse(fake.kv.get(prefix + 'snap').v);
        const snap = fake.kv.get(prefix + 'snap:' + ptr.id).v;
        assert.ok(snap.some((s) => old.some((id) => s.includes(id))), 'the snapshot the purge brought forward holds their tombstones');
        assert.ok(!snap.some(found), 'and nothing classical');
      }
    });

    test('no read gives one: the messages, each of them, and the audit log', async () => {
      for (const n of Object.keys(m)) {
        for (const ch of ['general', 'dm']) {
          const r = await call(R.base, 'GET', `/api/messages?channel=${ch}&limit=1000`, { token: m[n].token });
          assert.ok(!found(JSON.stringify(r)), `${n} reads #${ch}`);
        }
        for (const id of old) assert.ok(!found(JSON.stringify(await call(R.base, 'GET', `/api/messages/${id}`, { token: m[n].token }))), `${n} reads ${id}`);
      }
      const { events, verified } = await auditAll(R.base);
      assert.equal(verified, true);
      assert.ok(!found(JSON.stringify(events)), 'the audit log');
      assert.equal(events.filter((e) => e.type === 'purge').map(purgedCount)[0], old.length);
    });
  });
}

// #256: the same, seen from members' Obys. A sealed Sphere with real representatives: alice seals two
// messages, bob's Oby reads and searches them (its seen/ records them); the relay then holds alice's
// first as a relay from before the cut kept it, and its next start purges it. After that, nothing
// classical is in what bob's Oby reads, searches or exports from the audit log, or in either
// profile's folder (seen/ included), and the purged words are found nowhere; the other message is.
describe("after the purge, nothing classical is in what members' Obys read, search or export, or in their profiles (#256)", () => {
  const ADMIN_SEALED = 'admin-key-sealing-hostile-012345678'; // test/sealing-hostile-helpers.mjs
  const MARK = pq.b64(Buffer.from(`REPS-${crypto.randomBytes(6).toString('hex')}-`.repeat(3)));
  const found = (s) => classicalIn(s) || s.includes(MARK);
  let s, old;
  before(async () => {
    need();
    s = await sealedSphere('pq-purge-reps', { members: ['alice', 'bob'] });
    for (const w of ['PURGEDWORDS alice sealed before the cut', 'KEPTWORDS alice sealed after it']) {
      const r = await s.rep(['post', w, '--profile', 'alice']);
      assert.equal(r.code, 0, r.out);
    }
    const mine = (await s.call('GET', '/api/messages?channel=general', { tok: s.profile('bob').token })).messages.filter((x) => x.from === s.ids.alice && x.sealed);
    old = mine[0].id;
    assert.match((await s.rep(['read', '--profile', 'bob'])).out, /PURGEDWORDS/, "bob's Oby read it");
    assert.match((await s.rep(['search', 'PURGEDWORDS', '--profile', 'bob'])).out, /1 message matches/, 'and found it');
    // the relay again on its folder, holding alice's first message as a relay from before the cut kept it
    const data = path.join(s.tmp, 'relay');
    await stop(s.procs[0]);
    assert.deepEqual(relabelFs(data, (x) => (x.id === old ? v2Envelope([s.ids.alice, s.ids.bob], MARK) : null), ADMIN_SEALED), [old]);
    const port = new URL(s.base).port;
    const p = spawn(process.execPath, [SERVER, '--port', port, '--host', '127.0.0.1', '--data', data], { env: { ...process.env, HOME: s.homeDir, SPHERE_KEY: SEALED_KEY, SPHERE_ADMIN_KEY: ADMIN_SEALED, SPHERE_STORE: 'fs', SPHERE_SEALED: '1' }, stdio: 'ignore' });
    s.procs.push(p);
    assert.ok(await until(() => fetch(s.base + '/healthz').then((r) => r.ok, () => false), 15000), 'the relay started again');
  });
  after(async () => {
    await s?.close();
  });

  test("bob's Oby reads, searches and exports nothing classical, and nothing of the purged message's words", { timeout: 120000 }, async () => {
    const read = await s.rep(['read', '--profile', 'bob']);
    assert.equal(read.code, 0, read.out);
    assert.match(read.out, /KEPTWORDS/, 'the other message reads as before');
    assert.ok(!read.out.includes('PURGEDWORDS') && !found(read.out), read.out);
    assert.match((await s.rep(['search', 'PURGEDWORDS', '--profile', 'bob'])).out, /No message matches/);
    assert.match((await s.rep(['search', 'KEPTWORDS', '--profile', 'bob'])).out, /1 message matches/);
    const file = path.join(s.tmp, 'audit-export.jsonl');
    const ex = await s.rep(['admin', 'audit', 'export', '--out', file, '--profile', 'bob']);
    assert.equal(ex.code, 0, ex.out);
    const exported = fs.readFileSync(file, 'utf8');
    assert.match(exported, /"type":"purge"/, 'the export holds the purge');
    assert.ok(!found(exported), 'and nothing classical');
  });

  test("the relay's folder and both profiles' folders hold nothing classical, seen/ included", { timeout: 30000 }, async () => {
    await until(() => inFolder(path.join(s.tmp, 'relay'), found).length === 0, 10000);
    assert.deepEqual(inFolder(path.join(s.tmp, 'relay'), found), []);
    for (const n of ['alice', 'bob']) {
      assert.ok(fs.existsSync(path.join(s.home, n, 'seen')), `${n}'s seen/`);
      assert.deepEqual(inFolder(path.join(s.home, n), (x) => found(x) || x.includes('PURGEDWORDS')), [], `${n}'s profile`);
    }
  });
});

// #256: an unsealed Sphere's messages are plain text, kept as they are: the purge has nothing to take
// there, and post-quantum sealing protects nothing in it, as the docs say
describe('an unsealed Sphere has nothing to purge, and the docs say post-quantum sealing does nothing for it (#256)', () => {
  const procs = new Set();
  const dir = () => path.join(T.dir, 'unsealed');
  let R, a, ids;
  before(async () => {
    R = await relay({ SPHERE_DATA: dir(), SPHERE_SEALED: '0', SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    a = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
    await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test' } });
    ids = [];
    for (const body of [{ text: 'UNSEALED a post' }, { to: ['bob'], text: 'UNSEALED an ask' }, { text: 'UNSEALED with a file', files: [{ name: 'a.txt', mime: 'text/plain', data: Buffer.from('plain file').toString('base64') }] }]) ids.push((await call(R.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', ...body } })).message.id);
    await R.stop();
    R = await relay({ SPHERE_DATA: dir(), SPHERE_SEALED: '0', SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
  });
  after(() => stopAll(procs));

  test('a start purges nothing and audits nothing: its plain messages and files stay as they were', async () => {
    const events = await audit(R.base);
    assert.deepEqual(events.filter((e) => e.type === 'purge' || e.type === 'delete'), []);
    const msgs = (await call(R.base, 'GET', '/api/messages?channel=general', { token: a.token })).messages;
    assert.deepEqual(ids.map((id) => msgs.find((x) => x.id === id)?.text), ['UNSEALED a post', 'UNSEALED an ask', 'UNSEALED with a file']);
    assert.equal(fs.readdirSync(path.join(dir(), 'files')).length, 1, 'its file');
  });

  // #256, step 3: backups taken before the purge hold the old envelopes; say so, and how to replace them
  test('SECURITY.md says backups made before the purge still hold the old envelopes, and how to replace one', () => {
    const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
    const text = fs.readFileSync(path.join(root, 'SECURITY.md'), 'utf8').replace(/\s+/g, ' ');
    const said = text.slice(text.indexOf('**Backups made before the purge still hold them**'));
    assert.ok(said.length > 50, 'it says backups made before the purge hold them');
    assert.ok(/^[^\n]{0,600}?make a new one once the `purge` event is in the audit log, then delete the older ones/.test(said), 'and how to replace one');
  });

  test('SECURITY.md and docs/POST-QUANTUM.md say post-quantum sealing does nothing for a Sphere with sealing off, and the purge has nothing to take there', () => {
    const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
    for (const f of ['SECURITY.md', 'docs/POST-QUANTUM.md']) {
      const text = fs.readFileSync(path.join(root, f), 'utf8').replace(/\s+/g, ' ');
      assert.ok(/[Ww]ith sealing off[^.]*, post-quantum sealing does nothing/.test(text), `${f}: post-quantum sealing does nothing with sealing off`);
      assert.ok(/[Ww]ith sealing off[^.]*nothing to purge|nothing to purge[^.]*sealing off/.test(text), `${f}: nothing to purge`);
    }
  });
});

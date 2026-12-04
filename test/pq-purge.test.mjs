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
import { KEY, ADMIN, relay, call, audit, tempDir, until, rechain, contentOf } from './relay-hardening-helpers.mjs';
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
    after(() => [...procs].forEach((p) => p.kill()));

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
  after(() => [...procs].forEach((p) => p.kill()));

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

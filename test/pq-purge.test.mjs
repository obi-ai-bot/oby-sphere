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
import { KEY, ADMIN, relay, call, audit, tempDir, until } from './relay-hardening-helpers.mjs';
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
      const seal = (o) => {
        if (!o || typeof o !== 'object') return false;
        if (o.id === old && 'text' in o) return Object.assign(o, { text: '', sealed: v2 }), true;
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

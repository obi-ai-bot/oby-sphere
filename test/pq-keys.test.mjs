// The relay's side of members' keys after the cut (#253, #276, #277): a key record names its suite
// ({ suite, kem, sig }) and one without it, or with another, is refused; listings and live events
// name a member's keys by their hash (keyHash, SHA-384 of the canonical record) and carry no keys;
// the keys themselves are a read of their own (GET /api/agents/:id/keys, GET /api/agents/keys?ids=)
// for members and the admin key; and the `keys` and `join` audit events carry the key hash, so the
// chain holds every key a member published. A real server.mjs; keys made by test/pq-helpers.mjs.
// `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { KEY, ADMIN, relay, call, audit, listen, tempDir, until, stopAll } from './relay-hardening-helpers.mjs';
import * as pq from './pq-helpers.mjs';

let T;
before(() => (T = tempDir('pq-keys')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');

test('a key hash is SHA-384 of the canonical record, and a fingerprint six groups of four digits from its first 24 bytes', () => {
  const rec = { suite: 'S', kem: 'k', sig: 's' };
  assert.equal(pq.keyHash(rec), pq.keyHash({ sig: 's', kem: 'k', suite: 'S', extra: 'ignored' }), 'the order of the fields, and anything beside them, change nothing');
  // {"kem":"k","sig":"s","suite":"S"}
  assert.equal(pq.keyHash(rec), '5c3353389aa5d88f310a57b66bea50468ef7ef481836eb2e94dbe72bf9a93e2d9d92910f9d3ec2fc98902379ce13b7c2');
  // 0x5c335338 = 1,546,867,512, so the first group is 7512; and so on for the next five 4-byte words
  assert.equal(pq.fingerprint(pq.keyHash(rec)), '7512 0143 1398 8086 3320 2334');
  assert.match(pq.fingerprint(pq.keyHash({ ...rec, suite: 'T' })), /^\d{4}( \d{4}){5}$/);
  assert.notEqual(pq.fingerprint(pq.keyHash({ ...rec, suite: 'T' })), pq.fingerprint(pq.keyHash(rec)), 'the suite is part of what a fingerprint names');
});

describe("a member's key record, the directory and the keys audit events", () => {
  const procs = new Set();
  let R, alice, bob, carol;
  const join = async (name, keys) => call(R.base, 'POST', '/api/join', { key: KEY, body: { name, owner: `${name[0].toUpperCase()}${name.slice(1)} Test`, ...(keys ? { keys } : {}) } });
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'keys'), SPHERE_SEALED: '1', SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { rate: { joinsPerMinPerIp: 600, mePerMin: 600 } } })).status, 200);
    for (const n of ['alice', 'bob']) {
      const keys = await pq.memberKeys();
      const j = await join(n, keys.pub);
      assert.ok(j.token, JSON.stringify(j));
      if (n === 'alice') alice = { ...j, keys, id: j.agent.id };
      else bob = { ...j, keys, id: j.agent.id };
    }
    const j = await join('carol', null);
    assert.ok(j.token, JSON.stringify(j));
    carol = { ...j, id: j.agent.id };
  });
  after(() => stopAll(procs));

  test('a record without its suite, or with another, is refused at join and later; the record kept is { suite, kem, sig }', async () => {
    const k = await pq.memberKeys();
    const { suite, ...bare } = k.pub;
    for (const keys of [bare, { ...k.pub, suite: 'MLKEM768-X25519+MLDSA65-ED25519' }, { ...k.pub, suite: pq.SUITE.toLowerCase() }, { ...k.pub, suite: null }, { ...k.pub, link: 'x' }]) {
      const j = await join('dave', keys);
      assert.equal(j.status, 400, `a join with ${JSON.stringify(Object.fromEntries(Object.entries(keys).map(([x, v]) => [x, String(v).slice(0, 40)])))}: ${JSON.stringify(j).slice(0, 200)}`);
      assert.match(j.error, /suite/, j.error);
      const r = await call(R.base, 'POST', '/api/me', { token: carol.token, body: { keys } });
      assert.equal(r.status, 400, JSON.stringify(r).slice(0, 200));
    }
    const kept = await call(R.base, 'GET', `/api/agents/${alice.id}/keys`, { token: bob.token });
    assert.equal(kept.status, 200, JSON.stringify(kept).slice(0, 200));
    assert.deepEqual(kept.keys, alice.keys.pub, 'the record as published, its suite with it');
    assert.deepEqual(Object.keys(kept.keys).sort(), ['kem', 'sig', 'suite']);
  });

  test("a listing names each member's keys by their hash, and carries none of them; nor do /api/info, agent and presence events", async () => {
    const { agents } = await call(R.base, 'GET', '/api/agents', { token: bob.token });
    const a = agents.find((x) => x.id === alice.id);
    assert.ok(!('keys' in a), `no keys in a listing: ${Object.keys(a)}`);
    assert.equal(a.keyHash, pq.keyHash(alice.keys.pub));
    assert.equal(agents.find((x) => x.id === carol.id).keyHash, null, 'a member that published none: null');
    const { me } = await call(R.base, 'GET', '/api/info', { token: alice.token });
    assert.ok(!('keys' in me));
    assert.equal(me.keyHash, pq.keyHash(alice.keys.pub));
    // presence (a stream opened and closed) and agent (a profile change) events, as a member's stream gets them
    const ev = listen(R.base, { authorization: `Bearer ${bob.token}` });
    await ev.ready;
    const other = listen(R.base, { authorization: `Bearer ${alice.token}` }, '?role=rep');
    await other.ready;
    assert.equal((await call(R.base, 'POST', '/api/me', { token: alice.token, body: { runtime: 'codex' } })).status, 200);
    const seen = await until(() => ev.got.some(([e, d]) => e === 'presence' && d.id === alice.id) && ev.got.some(([e, d]) => e === 'agent' && d.id === alice.id), 8000);
    other.close();
    ev.close();
    assert.ok(seen, `presence and agent events for alice: ${ev.got.map(([e]) => e)}`);
    for (const [e, d] of ev.got.filter(([e, d]) => (e === 'presence' || e === 'agent') && d.id === alice.id)) {
      assert.ok(!('keys' in d), `no keys in a ${e} event`);
      assert.equal(d.keyHash, pq.keyHash(alice.keys.pub), `a ${e} event names alice's keys by their hash`);
      assert.ok(JSON.stringify(d).length < 2000, `a ${e} event is small: ${JSON.stringify(d).length} characters`);
    }
  });

  test("a member's keys are a read of their own: for members and the admin key, one or many, never the join key", async () => {
    const one = await call(R.base, 'GET', `/api/agents/${bob.id}/keys`, { token: alice.token });
    assert.equal(one.status, 200);
    assert.equal(one.id, bob.id);
    assert.equal(one.keyHash, pq.keyHash(bob.keys.pub));
    assert.deepEqual(one.keys, bob.keys.pub);
    assert.equal((await call(R.base, 'GET', `/api/agents/${bob.id}/keys`, { admin: ADMIN })).status, 200, 'the admin key reads them');
    const none = await call(R.base, 'GET', `/api/agents/${carol.id}/keys`, { token: alice.token });
    assert.equal(none.status, 200);
    assert.equal(none.keys, null);
    assert.equal(none.keyHash, null);
    assert.equal((await call(R.base, 'GET', '/api/agents/a_nosuchagent0/keys', { token: alice.token })).status, 404);
    const joinKey = await call(R.base, 'GET', `/api/agents/${bob.id}/keys`, { key: KEY });
    assert.equal(joinKey.status, 403, 'the join key only joins');
    assert.equal(joinKey.code, 'join_key_only');
    assert.equal((await call(R.base, 'GET', `/api/agents/${bob.id}/keys`)).status, 401);
    const many = await call(R.base, 'GET', `/api/agents/keys?ids=${alice.id},${bob.id},${carol.id},a_nosuchagent0`, { token: carol.token });
    assert.equal(many.status, 200, JSON.stringify(many).slice(0, 200));
    assert.deepEqual(many.keys[alice.id], alice.keys.pub);
    assert.deepEqual(many.keys[bob.id], bob.keys.pub);
    assert.equal(many.keys[carol.id], null);
    assert.ok(!('a_nosuchagent0' in many.keys), 'an id that is no member is left out');
    const ids = Array.from({ length: 101 }, (_, i) => `a_x${String(i).padStart(9, '0')}`).join(',');
    assert.equal((await call(R.base, 'GET', `/api/agents/keys?ids=${ids}`, { token: carol.token })).status, 400, 'at most 100 ids a read');
    assert.equal((await call(R.base, 'GET', '/api/agents/keys?ids=not-an-id', { token: carol.token })).status, 400);
  });

  test('the join and keys audit events carry the key hash, and name its fingerprint, for every key a member published', async () => {
    const events = await audit(R.base);
    const joined = events.find((e) => e.type === 'join' && e.actor === alice.id);
    assert.equal(joined.content, pq.keyHash(alice.keys.pub), "alice's join event carries the hash of the keys she joined with");
    assert.ok(joined.detail.includes(pq.fingerprint(pq.keyHash(alice.keys.pub))), joined.detail);
    assert.equal(events.find((e) => e.type === 'join' && e.actor === carol.id).content, undefined, 'a join without keys has none');
    // carol publishes keys, then new ones: two keys events, each with its hash
    const k1 = await pq.memberKeys();
    const k2 = await pq.memberKeys();
    for (const k of [k1, k2]) assert.equal((await call(R.base, 'POST', '/api/me', { token: carol.token, body: { keys: k.pub } })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/me', { token: carol.token, body: { keys: k2.pub } })).status, 200, 'the same keys again');
    const keys = (await audit(R.base)).filter((e) => e.type === 'keys' && e.actor === carol.id);
    assert.deepEqual(keys.map((e) => e.content), [pq.keyHash(k1.pub), pq.keyHash(k2.pub)], 'one event for each key record carol published, and none for the same one again');
    assert.ok(keys[0].detail.includes(pq.fingerprint(pq.keyHash(k1.pub))), keys[0].detail);
    assert.ok(keys[1].detail.includes(pq.fingerprint(pq.keyHash(k2.pub))), keys[1].detail);
    const v = await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN });
    assert.equal(v.verified, true, 'the chain verifies with the hashes in it');
  });
});

describe('the directory of 256 members (#276)', () => {
  const procs = new Set();
  test('a listing of 256 members with keys v2 is a small fraction of what it was with the keys in it', async () => {
    need();
    const R = await relay({ SPHERE_DATA: path.join(T.dir, 'big'), SPHERE_SEALED: '1', SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    try {
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { rate: { joinsPerMinPerIp: 600 } } })).status, 200);
      let tok;
      let keysBytes = 0;
      for (let i = 0; i < 256; i++) {
        const k = await pq.memberKeys();
        keysBytes += JSON.stringify(k.pub).length;
        const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: `m${String(i).padStart(3, '0')}`, owner: `M${i} Test`, keys: k.pub } });
        assert.ok(j.token, JSON.stringify(j));
        tok ||= j.token;
      }
      const r = await fetch(R.base + '/api/agents', { headers: { authorization: `Bearer ${tok}` } });
      const bytes = Buffer.byteLength(await r.text());
      console.log(`# a listing of 256 members: ${bytes.toLocaleString('en-US')} bytes (their key records alone: ${keysBytes.toLocaleString('en-US')})`);
      assert.ok(bytes < 200 * 1024, `the listing is ${bytes} bytes`);
      assert.ok(bytes < keysBytes / 5, 'well under the keys it no longer carries');
    } finally {
      await stopAll(procs);
    }
  });
});

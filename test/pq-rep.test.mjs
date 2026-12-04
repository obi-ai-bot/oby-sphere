// A representative's side of post-quantum sealing (#251): it makes and publishes keys v2, only its
// two post-quantum keys (#253); it seals only v3 and opens v1 and v2 as retired (#254); and it never
// seals to a member whose pinned post-quantum key the relay hides or swaps. A pin from before v3
// (X25519 and Ed25519) is dropped, and the member pinned afresh: there are no users to carry over.
// A real server.mjs behind test/hostile-relay.mjs, real rep.mjs processes, fake runtimes (no model,
// no network). Failing until #253 and #254 land. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sealedSphere, envelope as envelopeV2, ADMIN } from './sealing-hostile-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
// a listing that says a member published no keys (a listing names keys only by their hash: #276)
const withoutKeys = (a) => (a ? { ...a, keyHash: null } : a);
const x25519 = () => crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;

describe('a representative and post-quantum sealing', () => {
  let s, listed;
  before(async () => {
    need();
    s = await sealedSphere('pq-rep', { members: ['alice', 'bob', 'carol', 'mallory'] });
    listed = async (n) => s.call('GET', `/api/agents/${s.ids[n]}/keys`, { tok: s.profile('alice').token }); // { id, keyHash, keys }: a listing names keys only by hash (#276)
  });
  after(async () => {
    await s?.close();
  });
  // the relay's answers to `who`, with `fn` applied to the member `id` wherever it's listed
  // and `keys`, when given, served as `id`'s key record (GET /api/agents/keys, /api/agents/:id/keys)
  const rewrite = (who, id, fn, keys = null) => (url, j, req) => {
    if (!s.isFrom(req, who) || !j || typeof j !== 'object') return undefined;
    const f = (a) => (a?.id === id ? fn(a) : a);
    const served = keys && j.keys && typeof j.keys === 'object' ? (url.pathname === '/api/agents/keys' ? (Object.hasOwn(j.keys, id) ? { keys: { ...j.keys, [id]: keys } } : {}) : j.id === id ? { keys, keyHash: pq.keyHash(keys) } : {}) : {};
    return { ...j, ...(Array.isArray(j.agents) ? { agents: j.agents.map(f) } : {}), ...(j.agent ? { agent: f(j.agent) } : {}), ...served };
  };

  test('each Oby makes keys v2 at join, keeps them as seeds, and publishes only its two post-quantum keys', async () => {
    for (const n of ['alice', 'bob', 'carol']) {
      const k = s.keysOf(n);
      assert.equal(k.v, 2, `${n}'s keys.json is v2: ${Object.keys(k)}`);
      assert.ok(k.kem && k.sig, `${n}'s keys.json holds kem and sig`);
      assert.ok(!k.seal && !k.sign, `${n}'s keys.json holds no X25519 or Ed25519 key`);
      assert.ok(JSON.stringify(k).length < 600, `private keys are kept as seeds, not expanded (keys.json is ${JSON.stringify(k).length} characters)`);
      const a = await listed(n);
      assert.deepEqual(Object.keys(a.keys || {}).sort(), ['kem', 'sig', 'suite'], `${n} publishes its suite, kem and sig only`);
      assert.equal(a.keys.suite, pq.SUITE);
      assert.equal(a.keyHash, pq.keyHash(a.keys));
      assert.equal(pq.unb64(a.keys.kem).length, pq.SIZES.kem, `${n} publishes an MLKEM1024-P384 key`);
      assert.equal(pq.unb64(a.keys.sig).length, pq.SIZES.sig, `${n} publishes a composite key`);
    }
  });

  test('what an Oby sends is sealed v3, and its readers open it', async () => {
    s.reset();
    const r = await s.rep(['post', 'PQ-V3-HELLO from alice', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    const msgs = (await s.call('GET', '/api/messages?channel=general', { tok: s.profile('bob').token })).messages.filter((m) => m.from === s.ids.alice && m.sealed);
    const last = msgs.at(-1);
    assert.equal(last?.sealed?.v, 3, `alice's Oby sealed v${last?.sealed?.v}`);
    assert.equal(last.sealed.suite, pq.SUITE);
    assert.ok(!('epk' in last.sealed), 'no X25519 ephemeral key in a v3 envelope');
    const read = await s.rep(['read', '--profile', 'bob']);
    assert.match(read.out, /PQ-V3-HELLO from alice/);
  });

  test('a v2 envelope a relay serves opens as retired: none of its words are shown', async () => {
    s.reset();
    const sign = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    const sealed = envelopeV2({ readers: { [s.ids.carol]: x25519(), [s.ids.bob]: x25519() }, inner: { text: 'PQ-V2-WORDS should not show', files: [] }, sign: { d: sign.d, x: sign.x }, m: { from: s.ids.carol, channel: 'general', to: [], replyTo: null, cause: null, depth: 0 }, v: 2 });
    const forged = { id: 'm_pqv2' + crypto.randomBytes(5).toString('hex'), ts: new Date().toISOString(), channel: 'general', from: s.ids.carol, kind: 'post', to: [], text: '', replyTo: null, cause: null, files: [], depth: 0, meta: {}, sealed };
    s.h.json = (url, j, req) => (s.isFrom(req, 'bob') && Array.isArray(j?.messages) ? { ...j, messages: [...j.messages, forged] } : undefined);
    const read = await s.rep(['read', '--profile', 'bob']);
    assert.ok(!read.out.includes('PQ-V2-WORDS'), read.out);
    assert.match(read.out, /retired/i, read.out);
  });

  test("an Oby that pinned a member's post-quantum keys won't seal to it when the relay hides them, or swaps them", async () => {
    s.reset();
    assert.ok(JSON.stringify(s.peersOf('alice')[s.ids.bob] || {}).includes((await listed('bob')).keys.kem), "alice's Oby pinned bob's kem when it sealed to him");
    const before = (await s.call('GET', '/api/messages?channel=general', { tok: s.profile('alice').token })).messages.length;
    s.h.json = rewrite('alice', s.ids.bob, withoutKeys);
    s.h.event = (ev, data) => (data?.id === s.ids.bob ? withoutKeys(data) : undefined);
    const hidden = await s.rep(['ask', 'bob', 'PQ-HIDDEN seal this without a kem', '--profile', 'alice', '--wait', '2']);
    assert.match(hidden.out, /Not sealing to @bob/, hidden.out);
    const mallory = await listed('mallory');
    // bob listed with mallory's keys' hash, and served as bob's: a swap the relay keeps consistent
    s.h.json = rewrite('alice', s.ids.bob, (a) => ({ ...a, keyHash: mallory.keyHash }), mallory.keys);
    s.h.event = null;
    const swapped = await s.rep(['ask', 'bob', 'PQ-SWAPPED seal this to mallory', '--profile', 'alice', '--wait', '2']);
    assert.match(swapped.out, /Not sealing to @bob/, swapped.out);
    assert.equal((await s.call('GET', '/api/messages?channel=general', { tok: s.profile('alice').token })).messages.length, before, 'nothing was sent');
  });

  // the table of readers (#254): the relay serves bob his own entry and the table; here it lies about either
  test("a relay that withholds a reader's entry, swaps it, or changes the table is caught: nothing it changed is shown as its sender's", async () => {
    s.reset();
    const words = (n) => `PQ-TABLE-${n} for bob`;
    const asks = [];
    for (let i = 0; i < 5; i++) {
      await s.rep(['ask', 'bob', words(i), '--profile', 'alice', '--wait', '1']);
      const mine = (await s.call('GET', '/api/messages?channel=general', { tok: s.profile('alice').token })).messages.filter((m) => m.from === s.ids.alice && m.to.includes(s.ids.bob)).at(-1);
      asks.push(mine);
    }
    const [withheld, swapped, otherLine, noLine, untouched] = asks.map((m) => m.id);
    const aliceEntry = (id) => asks.find((m) => m.id === id).sealed.to[s.ids.alice];
    const lie = {
      [withheld]: (x) => ({ ...x, to: {} }),
      [swapped]: (x) => ({ ...x, to: { [s.ids.bob]: aliceEntry(swapped) } }),
      [otherLine]: (x) => ({ ...x, readers: { ...x.readers, [s.ids.alice]: pq.b64(Buffer.alloc(48, 1)) } }),
      [noLine]: (x) => ({ ...x, readers: Object.fromEntries(Object.entries(x.readers).filter(([id]) => id !== s.ids.bob)) }),
    };
    s.h.json = (url, j, req) => (s.isFrom(req, 'bob') && Array.isArray(j?.messages) ? { ...j, messages: j.messages.map((m) => (lie[m.id] && m.sealed ? { ...m, sealed: lie[m.id](m.sealed) } : m)) } : undefined);
    const read = (await s.rep(['read', '--profile', 'bob', '--limit', '40'])).out;
    const line = (id) => read.split('\n').find((l) => l.includes(id)) || '';
    assert.match(line(withheld), /withheld your copy of its key/, read);
    assert.match(line(swapped), /isn't the one its sender signed: the relay changed it/, read);
    assert.match(line(noLine), /isn't the one its sender signed: the relay changed it/, read);
    assert.match(line(otherLine), /not verified/, read);
    for (const id of [withheld, swapped, noLine]) assert.ok(!line(id).includes('PQ-TABLE-'), `no words: ${line(id)}`);
    assert.match(line(untouched), /PQ-TABLE-4 for bob/);
    assert.doesNotMatch(line(untouched), /not verified|not opened/, 'the one the relay left alone opens and verifies');
  });

  test("a member who isn't a reader is served no one's entry, and still names its readers from the table", async () => {
    s.reset();
    await s.rep(['ask', 'bob', 'PQ-TABLE-NOT-FOR-CAROL', '--profile', 'alice', '--wait', '1']);
    const theirs = (await s.call('GET', '/api/messages?channel=general', { tok: s.profile('carol').token })).messages.filter((m) => m.from === s.ids.alice && m.to.includes(s.ids.bob)).at(-1);
    assert.deepEqual(theirs.sealed.to, {});
    assert.deepEqual(Object.keys(theirs.sealed.readers).sort(), [s.ids.alice, s.ids.bob].sort());
    const read = (await s.rep(['read', '--profile', 'carol'])).out;
    assert.match(read.split('\n').find((l) => l.includes(theirs.id)) || '', /\[sealed for (alice, bob|bob, alice): not for you\]/, read);
  });

  test("the audit chain checks against what a member is served (its own entry and the table), and an entry the relay changed fails it", async () => {
    s.reset();
    await s.rep(['ask', 'bob', 'PQ-TABLE-AUDITED', '--profile', 'alice', '--wait', '1']);
    const ask = (await s.call('GET', '/api/messages?channel=general', { tok: s.profile('alice').token })).messages.filter((m) => m.from === s.ids.alice && m.to.includes(s.ids.bob)).at(-1);
    const verify = () => s.rep(['admin', 'audit', 'verify', '--profile', 'bob'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    const ok = await verify();
    assert.equal(ok.code, 0, ok.out);
    s.h.json = (url, j, req) => (s.isFrom(req, 'bob') && Array.isArray(j?.messages) ? { ...j, messages: j.messages.map((m) => (m.id === ask.id ? { ...m, sealed: { ...m.sealed, to: { [s.ids.bob]: ask.sealed.to[s.ids.alice] } } } : m)) } : undefined);
    const changed = await verify();
    assert.equal(changed.code, 1, changed.out);
    assert.match(changed.out, new RegExp(`${ask.id}[^\\n]*changed since`), changed.out);
  });

  test('a pin from before v3 (X25519 and Ed25519, no kem) is dropped: the member is pinned afresh, with no warning', async () => {
    s.reset();
    if (!s.peersOf('alice')[s.ids.carol]) assert.equal((await s.rep(['post', 'PQ-PIN-CAROL', '--profile', 'alice'])).code, 0);
    const file = path.join(s.home, 'alice', 'peers.json');
    const peers = s.peersOf('alice');
    const { kem, sig, ...rest } = peers[s.ids.carol];
    peers[s.ids.carol] = { ...rest, seal: x25519(), sign: crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x };
    fs.writeFileSync(file, JSON.stringify(peers), { mode: 0o600 });
    const ok = await s.rep(['ask', 'carol', 'PQ-REPINNED hello', '--profile', 'alice', '--wait', '2']);
    assert.doesNotMatch(ok.out, /Not sealing|keys changed|changed since/, ok.out);
    const pin = s.peersOf('alice')[s.ids.carol];
    assert.ok(JSON.stringify(pin).includes((await listed('carol')).keys.kem), `carol's kem is pinned now: ${JSON.stringify(pin).slice(0, 200)}`);
    assert.ok(!('seal' in pin) && !('sign' in pin), 'the classical keys are gone from the pin');
  });
});

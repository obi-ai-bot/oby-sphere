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
import { sealedSphere, envelope as envelopeV2 } from './sealing-hostile-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const withoutKem = (a) => (a?.keys ? { ...a, keys: Object.fromEntries(Object.entries(a.keys).filter(([k]) => k !== 'kem')) } : a);
const x25519 = () => crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;

describe('a representative and post-quantum sealing', () => {
  let s, listed;
  before(async () => {
    need();
    s = await sealedSphere('pq-rep', { members: ['alice', 'bob', 'carol', 'mallory'] });
    listed = async (n) => (await s.call('GET', '/api/agents', { tok: s.profile('alice').token })).agents.find((a) => a.id === s.ids[n]);
  });
  after(async () => {
    await s?.close();
  });
  // the relay's answers to `who`, with `fn` applied to the member `id` wherever it's listed
  const rewrite = (who, id, fn) => (url, j, req) => {
    if (!s.isFrom(req, who) || !j || typeof j !== 'object') return undefined;
    const f = (a) => (a?.id === id ? fn(a) : a);
    return { ...j, ...(Array.isArray(j.agents) ? { agents: j.agents.map(f) } : {}), ...(j.agent ? { agent: f(j.agent) } : {}) };
  };

  test('each Oby makes keys v2 at join, keeps them as seeds, and publishes only its two post-quantum keys', async () => {
    for (const n of ['alice', 'bob', 'carol']) {
      const k = s.keysOf(n);
      assert.equal(k.v, 2, `${n}'s keys.json is v2: ${Object.keys(k)}`);
      assert.ok(k.kem && k.sig, `${n}'s keys.json holds kem and sig`);
      assert.ok(!k.seal && !k.sign, `${n}'s keys.json holds no X25519 or Ed25519 key`);
      assert.ok(JSON.stringify(k).length < 600, `private keys are kept as seeds, not expanded (keys.json is ${JSON.stringify(k).length} characters)`);
      const a = await listed(n);
      assert.deepEqual(Object.keys(a.keys || {}).sort(), ['kem', 'sig'], `${n} publishes kem and sig only`);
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
    s.h.json = rewrite('alice', s.ids.bob, withoutKem);
    s.h.event = (ev, data) => (data?.id === s.ids.bob ? withoutKem(data) : undefined);
    const hidden = await s.rep(['ask', 'bob', 'PQ-HIDDEN seal this without a kem', '--profile', 'alice', '--wait', '2']);
    assert.match(hidden.out, /Not sealing to @bob/, hidden.out);
    const mallory = await listed('mallory');
    s.h.json = rewrite('alice', s.ids.bob, (a) => ({ ...a, keys: { ...a.keys, kem: mallory.keys.kem } }));
    s.h.event = null;
    const swapped = await s.rep(['ask', 'bob', 'PQ-SWAPPED seal this to mallory', '--profile', 'alice', '--wait', '2']);
    assert.match(swapped.out, /Not sealing to @bob/, swapped.out);
    assert.equal((await s.call('GET', '/api/messages?channel=general', { tok: s.profile('alice').token })).messages.length, before, 'nothing was sent');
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

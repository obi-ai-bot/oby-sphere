// A representative's side of post-quantum sealing (#251): it makes and publishes keys v2 (#253),
// seals only v3 and opens v2 as retired (#254), and never falls back to X25519 for a member it
// pinned with a post-quantum key, whatever the relay lists: a relay that hides a member's kem, swaps
// it, or offers one whose link the pinned Ed25519 key didn't sign is refused. A real server.mjs
// behind test/hostile-relay.mjs, real rep.mjs processes, fake runtimes (no model, no network).
// Failing until #253 and #254 land. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sealedSphere, envelope as envelopeV2 } from './sealing-hostile-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const PQ_FIELDS = new Set(['kem', 'sig', 'link']);
const withoutPQ = (a) => (a?.keys ? { ...a, keys: Object.fromEntries(Object.entries(a.keys).filter(([k]) => !PQ_FIELDS.has(k))) } : a);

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

  test('each Oby makes keys v2 at join, keeps them as seeds, and publishes them with a link both its Ed25519 key and its composite key signed', async () => {
    for (const n of ['alice', 'bob', 'carol']) {
      const k = s.keysOf(n);
      assert.equal(k.v, 2, `${n}'s keys.json is v2: ${Object.keys(k)}`);
      assert.ok(k.kem && k.sig, `${n}'s keys.json holds kem and sig`);
      assert.ok(JSON.stringify(k).length < 1500, `private keys are kept as seeds, not expanded (keys.json is ${JSON.stringify(k).length} characters)`);
      const a = await listed(n);
      assert.equal(pq.unb64(a.keys?.kem).length, pq.SIZES.kem, `${n} publishes an MLKEM1024-P384 key`);
      assert.equal(pq.unb64(a.keys?.sig).length, pq.SIZES.sig, `${n} publishes a composite key`);
      const d = pq.linkDigest(a.keys);
      const ed = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: a.keys.sign }, format: 'jwk' });
      assert.equal(crypto.verify(null, d, ed, pq.unb64(a.keys.link?.ed)), true, `${n}'s link, Ed25519 half`);
      assert.equal(pq.compositeVerify(pq.unb64(a.keys.sig), d, pq.unb64(a.keys.link?.pq), Buffer.from('obysphere/keys/v2')), true, `${n}'s link, composite half`);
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

  test("a v2 envelope, properly signed by its sender, opens as retired: none of its words are shown", async () => {
    s.reset();
    const k = s.keysOf('carol');
    const agents = (await s.call('GET', '/api/agents', { tok: s.profile('bob').token })).agents;
    const sealed = envelopeV2({ readers: { [s.ids.carol]: k.seal.x, [s.ids.bob]: agents.find((a) => a.id === s.ids.bob).keys.seal }, inner: { text: 'PQ-V2-WORDS should not show', files: [] }, sign: k.sign, m: { from: s.ids.carol, channel: 'general', to: [], replyTo: null, cause: null, depth: 0 }, v: 2 });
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
    s.h.json = (url, j, req) => {
      if (!s.isFrom(req, 'alice') || !j || typeof j !== 'object') return undefined;
      return { ...j, ...(Array.isArray(j.agents) ? { agents: j.agents.map((a) => (a.id === s.ids.bob ? withoutPQ(a) : a)) } : {}), ...(j.agent?.id === s.ids.bob ? { agent: withoutPQ(j.agent) } : {}) };
    };
    s.h.event = (ev, data) => (data?.id === s.ids.bob ? withoutPQ(data) : undefined);
    const hidden = await s.rep(['ask', 'bob', 'PQ-HIDDEN seal this classically', '--profile', 'alice', '--wait', '2']);
    assert.match(hidden.out, /Not sealing to @bob/, hidden.out);
    const mallory = await listed('mallory');
    s.h.json = (url, j, req) => {
      if (!s.isFrom(req, 'alice') || !j || typeof j !== 'object') return undefined;
      const swap = (a) => (a?.id === s.ids.bob ? { ...a, keys: { ...a.keys, kem: mallory.keys.kem } } : a);
      return { ...j, ...(Array.isArray(j.agents) ? { agents: j.agents.map(swap) } : {}), ...(j.agent ? { agent: swap(j.agent) } : {}) };
    };
    s.h.event = null;
    const swapped = await s.rep(['ask', 'bob', 'PQ-SWAPPED seal this to mallory', '--profile', 'alice', '--wait', '2']);
    assert.match(swapped.out, /Not sealing to @bob/, swapped.out);
    assert.equal((await s.call('GET', '/api/messages?channel=general', { tok: s.profile('alice').token })).messages.length, before, 'nothing was sent');
  });

  test("an Oby that pinned a member before the cut (X25519 and Ed25519 only) extends its pin when the link verifies under the pinned Ed25519 key, and refuses a kem the link doesn't cover", async () => {
    s.reset();
    // carol's entry in alice's pins, as alice's Oby kept it before the cut
    const file = path.join(s.home, 'alice', 'peers.json');
    const strip = () => {
      const peers = s.peersOf('alice');
      const pin = peers[s.ids.carol];
      assert.ok(pin, "alice's Oby pinned carol");
      peers[s.ids.carol] = Object.fromEntries(Object.entries(pin).filter(([k, v]) => !PQ_FIELDS.has(k) && !(typeof v === 'string' && v.length > 1000)));
      fs.writeFileSync(file, JSON.stringify(peers), { mode: 0o600 });
    };
    if (!s.peersOf('alice')[s.ids.carol]) await s.rep(['post', 'PQ-PIN-CAROL', '--profile', 'alice']);
    strip();
    // a relay that lists carol with mallory's kem under carol's link: refused, the pin stays as it was
    const mallory = await listed('mallory');
    s.h.json = (url, j, req) => {
      if (!s.isFrom(req, 'alice') || !j || typeof j !== 'object') return undefined;
      const swap = (a) => (a?.id === s.ids.carol ? { ...a, keys: { ...a.keys, kem: mallory.keys.kem } } : a);
      return { ...j, ...(Array.isArray(j.agents) ? { agents: j.agents.map(swap) } : {}), ...(j.agent ? { agent: swap(j.agent) } : {}) };
    };
    const forged = await s.rep(['ask', 'carol', 'PQ-UNLINKED', '--profile', 'alice', '--wait', '2']);
    assert.match(forged.out, /Not sealing to @carol/, forged.out);
    assert.ok(!JSON.stringify(s.peersOf('alice')[s.ids.carol]).includes(mallory.keys.kem), "mallory's kem never entered carol's pin");
    // the honest relay: the link verifies under the Ed25519 key alice pinned, so the pin is extended, with no warning
    s.reset();
    const ok = await s.rep(['ask', 'carol', 'PQ-LINKED hello', '--profile', 'alice', '--wait', '2']);
    assert.doesNotMatch(ok.out, /Not sealing|keys changed|changed since/, ok.out);
    assert.ok(JSON.stringify(s.peersOf('alice')[s.ids.carol]).includes((await listed('carol')).keys.kem), "carol's kem is in alice's pin now");
  });
});

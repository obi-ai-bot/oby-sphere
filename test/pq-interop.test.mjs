// rep.mjs's post-quantum sealing against the reference in test/pq-helpers.mjs, which
// test/pq-vectors.test.mjs checks against the published vectors (#253, #254, part of #251): the
// same keys from the same seeds (the draft's MLKEM1024-P384 vector among them), what rep.mjs seals
// the reference opens and verifies, what the reference seals rep.mjs opens and verifies, and a
// keys.json v1 is replaced by keys v2 once, at the next start, keeping nothing classical.
// A real server.mjs behind test/hostile-relay.mjs, real rep.mjs processes, fake runtimes. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sealedSphere } from './sealing-hostile-helpers.mjs';
import * as pq from './pq-helpers.mjs';
import V from './fixtures/pq-vectors.mjs';

const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const fields = (m) => ({ from: m.from, channel: m.channel, to: m.to, replyTo: m.replyTo, cause: m.cause, depth: m.depth });

describe("rep.mjs's sealing and the reference agree", () => {
  let s, listed, keysFile, writeKeys;
  before(async () => {
    need();
    s = await sealedSphere('pq-interop', { members: ['alice', 'bob', 'carol', 'dave', 'erin'] });
    listed = async (n) => s.call('GET', `/api/agents/${s.ids[n]}/keys`, { tok: s.profile('alice').token }); // { id, keyHash, keys }: a listing names keys only by hash (#276)
    keysFile = (n) => path.join(s.home, n, 'keys.json');
    writeKeys = (n, k) => fs.writeFileSync(keysFile(n), JSON.stringify(k), { mode: 0o600 });
  });
  after(async () => {
    await s?.close();
  });

  test("keys v2 from the vector's seed publish the vector's MLKEM1024-P384 key, and the composite key the reference derives", async () => {
    const k = s.keysOf('dave');
    writeKeys('dave', { ...k, kem: { seed: Buffer.from(V.kem.seed, 'hex').toString('base64url') } });
    assert.equal((await s.rep(['post', 'PQ-INTEROP-VECTOR', '--profile', 'dave'])).code, 0);
    const d = await listed('dave');
    assert.equal(pq.unb64(d.keys.kem).toString('hex'), V.kem.encapsulation_key, "dave's Oby derives the draft's key from its seed");
    const ref = await pq.sigKeys(pq.unb64(k.sig.seed), pq.unb64(k.sig.ec));
    assert.equal(d.keys.sig, pq.b64(ref.pub), 'the composite key from the same ML-DSA-87 seed and P-384 scalar');
  });

  test('what rep.mjs seals, the reference opens, and its composite signature verifies there', async () => {
    s.reset();
    assert.equal((await s.rep(['post', 'PQ-INTEROP-FROM-REP', '--profile', 'alice'])).code, 0);
    const m = (await s.call('GET', '/api/messages?channel=general', { tok: s.profile('bob').token })).messages.filter((x) => x.from === s.ids.alice && x.sealed).at(-1);
    assert.equal(m?.sealed?.v, 3);
    const bob = await pq.kemKeys(pq.unb64(s.keysOf('bob').kem.seed));
    const inner = await pq.open3(bob, (await listed('bob')).keys.kem, { ...fields(m), reader: s.ids.bob }, m.sealed);
    assert.equal(inner.text, 'PQ-INTEROP-FROM-REP');
    const alice = await listed('alice');
    assert.equal(pq.compositeVerify(pq.unb64(alice.keys.sig), pq.sigDigest3(fields(m), m.sealed), pq.unb64(m.sealed.sig), pq.SIG_CTX), true);
    assert.equal(pq.compositeVerify(pq.unb64(alice.keys.sig), pq.sigDigest3({ ...fields(m), channel: 'elsewhere' }, m.sealed), pq.unb64(m.sealed.sig), pq.SIG_CTX), false, 'the header is signed');
  });

  test('what the reference seals, rep.mjs opens and verifies', async () => {
    s.reset();
    const k = s.keysOf('carol');
    const sig = await pq.sigKeys(pq.unb64(k.sig.seed), pq.unb64(k.sig.ec));
    const readers = { [s.ids.carol]: (await listed('carol')).keys.kem, [s.ids.bob]: (await listed('bob')).keys.kem };
    const sealed = await pq.envelope3({ readers, inner: { text: 'PQ-INTEROP-FROM-REFERENCE', files: [] }, sig, m: { from: s.ids.carol, channel: 'general', to: [], replyTo: null, cause: null, depth: 0 } });
    const r = await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', sealed } });
    assert.equal(r.status, 200, JSON.stringify(r).slice(0, 300));
    const read = await s.rep(['read', '--profile', 'bob']);
    assert.match(read.out, /PQ-INTEROP-FROM-REFERENCE/, read.out);
    assert.doesNotMatch(read.out.split('\n').find((l) => l.includes('PQ-INTEROP-FROM-REFERENCE')), /not verified/, read.out);
  });

  test('a keys.json v1 (X25519, Ed25519) gets keys v2 at the next start, keeps nothing classical, and the new keys are published', async () => {
    const x = crypto.generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
    const e = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    writeKeys('erin', { v: 1, seal: { d: x.d, x: x.x }, sign: { d: e.d, x: e.x }, createdAt: new Date().toISOString() });
    assert.equal((await s.rep(['post', 'PQ-INTEROP-V1-KEYS', '--profile', 'erin'])).code, 0);
    const k = s.keysOf('erin');
    const raw = fs.readFileSync(keysFile('erin'), 'utf8');
    assert.equal(k.v, 2);
    assert.ok(!k.seal && !k.sign, `no classical key is kept: ${Object.keys(k)}`);
    for (const secret of [x.d, e.d]) assert.ok(!raw.includes(secret), 'the old private keys are gone from keys.json');
    assert.equal(fs.statSync(keysFile('erin')).mode & 0o777, 0o600);
    const kem = await pq.kemKeys(pq.unb64(k.kem.seed));
    assert.equal((await listed('erin')).keys.kem, pq.b64(kem.pub), 'the new keys are what the Sphere lists');
    assert.equal((await s.rep(['post', 'PQ-INTEROP-V1-KEYS again', '--profile', 'erin'])).code, 0);
    assert.deepEqual(s.keysOf('erin'), k, 'replaced once: a later start keeps them');
  });
});

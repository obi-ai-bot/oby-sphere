// The post-quantum reference in test/pq-helpers.mjs, which the other pq-* tests seal and sign with,
// checked against the published test vectors and against Node's own implementation (#254, part of
// #251). If this passes, what the pq-* tests make is what docs/POST-QUANTUM.md specifies:
//   MLKEM1024-P384  draft-irtf-cfrg-concrete-hybrid-kems, Appendix B.3 (key, decapsulation, the
//                   P-384 half of encapsulation), both ways with Node's WebCrypto MLKEM1024-P384
//   composite       RFC 10073, Appendix E, id-MLDSA87-ECDSA-P384-SHA512 (and each half alone fails)
// `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as pq from './pq-helpers.mjs';
import V from './fixtures/pq-vectors.mjs';

const hex = (h) => Buffer.from(h, 'hex');
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const { subtle } = crypto.webcrypto;

test('MLKEM1024-P384: the key from the vector seed, and its decapsulation of the vector ciphertext', async () => {
  need();
  const k = await pq.kemKeys(hex(V.kem.seed));
  assert.equal(k.pub.toString('hex'), V.kem.encapsulation_key);
  assert.equal((await pq.kemDecaps(k, hex(V.kem.ciphertext))).toString('hex'), V.kem.shared_secret);
  // the P-384 half of encapsulation, from the vector's randomness (ML-KEM's half needs its internal
  // randomness, which Node doesn't take)
  const e = crypto.createECDH('secp384r1');
  e.setPrivateKey(hex(V.kem.randomness).subarray(32, 80));
  assert.equal(e.getPublicKey().toString('hex'), V.kem.ciphertext.slice(1568 * 2));
});

// Where Node's own MLKEM1024-P384 (WebCrypto, experimental: it "might change at any time") and the
// reference part ways, in words; none when they agree both ways. `webcrypto` stands in for Node's.
async function nodeHybridDiffers(webcrypto = subtle) {
  const out = [];
  try {
    for (let i = 0; i < 3 && !out.length; i++) {
      const seed = crypto.randomBytes(32);
      const theirs = await webcrypto.importKey('raw-seed', seed, { name: 'MLKEM1024-P384' }, true, ['decapsulateBits']);
      const ours = await pq.kemKeys(seed);
      if (Buffer.from((await webcrypto.exportKey('jwk', theirs)).pub, 'base64url').toString('hex') !== ours.pub.toString('hex')) out.push('the key from a seed');
      const pub = await webcrypto.importKey('raw-public', ours.pub, { name: 'MLKEM1024-P384' }, true, ['encapsulateBits']);
      const { sharedKey, ciphertext } = await webcrypto.encapsulateBits({ name: 'MLKEM1024-P384' }, pub);
      if (!(await pq.kemDecaps(ours, Buffer.from(ciphertext))).equals(Buffer.from(sharedKey))) out.push('its encapsulation, decapsulated by the reference');
      const { ss, ct } = await pq.kemEncaps(ours.pub);
      if (!Buffer.from(await webcrypto.decapsulateBits({ name: 'MLKEM1024-P384' }, theirs, ct)).equals(ss)) out.push("the reference's encapsulation, decapsulated by Node");
    }
  } catch (e) {
    out.push(`it failed: ${e.message}`);
  }
  return out;
}

// The draft's vector, above, is the test that must pass. Node's experimental hybrid is a second
// opinion: when its output changes, this says so and skips, and the vector still decides.
test("MLKEM1024-P384: the same keys and secrets as Node's experimental WebCrypto, both ways (reported and skipped when Node's changes)", async (t) => {
  need();
  assert.equal((await pq.kemKeys(hex(V.kem.seed))).pub.toString('hex'), V.kem.encapsulation_key, 'the reference agrees with the vector');
  const differs = await nodeHybridDiffers();
  if (differs.length) {
    t.diagnostic(`Node ${process.version}'s experimental MLKEM1024-P384 no longer agrees with the reference on ${differs.join('; ')}: the draft's vector decides (above)`);
    return t.skip(`Node ${process.version}'s experimental MLKEM1024-P384 changed`);
  }
});

// A stand-in for Node's WebCrypto MLKEM1024-P384, backed by the reference, so the cross-check's own
// test never depends on what this Node's experimental hybrid does. `shift`: every key it exports is a
// bit off; `fail`: it doesn't know the algorithm
function standIn({ shift = false, fail = null } = {}) {
  return {
    async importKey(format, data) {
      if (fail) throw new Error(fail);
      return format === 'raw-seed' ? { keys: await pq.kemKeys(Buffer.from(data)) } : { pub: Buffer.from(data) };
    },
    async exportKey(format, key) {
      const pub = Buffer.from(key.keys.pub);
      if (shift) pub[0] ^= 1;
      return { pub: pub.toString('base64url') };
    },
    async encapsulateBits(alg, key) {
      const { ss, ct } = await pq.kemEncaps(key.pub);
      return { sharedKey: ss, ciphertext: ct };
    },
    decapsulateBits: (alg, key, ct) => pq.kemDecaps(key.keys, Buffer.from(ct)),
  };
}

test("the cross-check against Node's hybrid sees a change in its output, and agrees with one that hasn't changed", async () => {
  need();
  assert.deepEqual(await nodeHybridDiffers(standIn()), []);
  assert.deepEqual(await nodeHybridDiffers(standIn({ shift: true })), ['the key from a seed']);
  assert.match((await nodeHybridDiffers(standIn({ fail: 'Unrecognized algorithm name' })))[0], /failed: Unrecognized algorithm name/);
});

test('id-MLDSA87-ECDSA-P384-SHA512: the RFC 10073 vector verifies, and with either half broken it does not', () => {
  need();
  const pk = Buffer.from(V.sig.pk, 'base64');
  const m = Buffer.from(V.sig.m, 'base64');
  const s = Buffer.from(V.sig.s, 'base64');
  assert.equal(pq.compositeVerify(pk, m, s), true);
  const ml = Buffer.from(s);
  ml[10] ^= 1;
  assert.equal(pq.compositeVerify(pk, m, ml), false, 'the ML-DSA half alone broken');
  const ec = Buffer.from(s);
  ec[ec.length - 3] ^= 1;
  assert.equal(pq.compositeVerify(pk, m, ec), false, 'the ECDSA half alone broken');
  assert.equal(pq.compositeVerify(pk, m, s.subarray(0, pq.SIZES.mldsaSig)), false, 'the ML-DSA half with no ECDSA half (stripped)');
});

test('a composite signature binds its context: an envelope signature is no other kind of signature', async () => {
  need();
  const k = await pq.sigKeys();
  const s = pq.compositeSign(k, Buffer.from('digest'), pq.SIG_CTX);
  assert.equal(pq.compositeVerify(k.pub, Buffer.from('digest'), s, pq.SIG_CTX), true);
  assert.equal(pq.compositeVerify(k.pub, Buffer.from('digest'), s, Buffer.from('obysphere/other/v1')), false);
});

test("envelope v3 hashes with SHA-384: the key-encryption key (HKDF-SHA384) and the 48-byte commitment match the vector", () => {
  need();
  const kek = pq.kek(hex(V.kem.shared_secret), hex(V.kem.encapsulation_key), hex(V.kem.ciphertext));
  assert.equal(kek.toString('hex'), V.envelope.kek);
  const commit = pq.cekCommit(hex(V.envelope.cek));
  assert.equal(commit.length, 48);
  assert.equal(commit.toString('hex'), V.envelope.commit);
});

test("a v3 envelope's signed digest is SHA-384", async () => {
  need();
  const a = await pq.memberKeys();
  const m = { from: 'a_alice', channel: 'general', to: [], replyTo: null, cause: null, depth: 0 };
  const s = await pq.envelope3({ readers: { a_alice: a.pub.kem }, inner: { text: 'digest', files: [] }, sig: a.sig, m });
  assert.equal(pq.sigDigest3(m, s).length, 48);
  assert.equal(pq.unb64(s.commit).length, 48);
});

test('an envelope v3 opens for each reader, and its sizes are what #255 budgets', async () => {
  need();
  const a = await pq.memberKeys();
  const b = await pq.memberKeys();
  const m = { from: 'a_alice', channel: 'general', to: ['a_bob'], replyTo: null, cause: null, depth: 0 };
  const s = await pq.envelope3({ readers: { a_alice: a.pub.kem, a_bob: b.pub.kem }, inner: { text: 'hello in v3', files: [] }, sig: a.sig, m });
  assert.equal((await pq.open3(b.kem, b.pub.kem, { ...m, reader: 'a_bob' }, s)).text, 'hello in v3');
  assert.equal((await pq.open3(a.kem, a.pub.kem, { ...m, reader: 'a_alice' }, s)).text, 'hello in v3');
  await assert.rejects(pq.open3(a.kem, a.pub.kem, { ...m, reader: 'a_bob' }, s), 'one reader can not open another reader\'s copy');
  await assert.rejects(pq.open3(b.kem, b.pub.kem, { ...m, channel: 'other', reader: 'a_bob' }, s), 'the header is the body\'s associated data');
  assert.equal(pq.compositeVerify(a.sig.pub, pq.sigDigest3(m, s), pq.unb64(s.sig), pq.SIG_CTX), true);
  assert.equal(pq.unb64(s.to.a_bob.kem).length, pq.SIZES.kemCt);
  const perReader = JSON.stringify(s.to.a_bob).length;
  assert.ok(perReader > 2200 && perReader < 2400, `a reader costs ${perReader} characters`);
});

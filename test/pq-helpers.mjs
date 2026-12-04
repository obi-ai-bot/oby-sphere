// Post-quantum sealing as #253 and #254 specify it (docs/POST-QUANTUM.md), written once here so the
// tests can make what a v3 representative sends and check what a relay or a representative does
// with it. Built only from Node's stable primitives: ML-KEM-1024 (crypto.encapsulate/decapsulate),
// ECDH P-384, ML-DSA-87, ECDSA P-384, SHAKE256, SHA3-256, SHA-384, HKDF-SHA384, AES-256-GCM. Needs Node 24.22
// or newer, or 26.10 or newer (#252); `pqReady()` says whether this one has them. Every hash v3
// itself takes is SHA-384 (HKDF-SHA384, the commitment, the signed digest).
//
//   hybrid KEM  MLKEM1024-P384 (draft-irtf-cfrg-concrete-hybrid-kems, CG framework): a 32-byte seed,
//               a 1,665-byte key, a 1,665-byte ciphertext, a 32-byte shared secret
//   composite   id-MLDSA87-ECDSA-P384-SHA512 (RFC 10073): a 2,689-byte key, a signature of up to
//               4,731 bytes, each half checked
//   key record  { suite, kem, sig }, named by its key hash (SHA-384) and read aloud as a fingerprint
import crypto from 'node:crypto';

const { subtle } = crypto.webcrypto;
export const b64 = (b) => Buffer.from(b).toString('base64url');
export const unb64 = (s) => Buffer.from(String(s ?? ''), 'base64url');
export const canonical = (v) => {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v ?? null);
};

// the one suite v3 has: sealing and signing, named once, signed into every envelope
export const SUITE = 'MLKEM1024-P384+MLDSA87-ECDSA-P384';
export const SIZES = { kem: 1665, kemCt: 1665, sig: 2689, sigMax: 4731, mldsaSig: 4627 };

export function pqReady() {
  try {
    crypto.generateKeyPairSync('ml-kem-1024');
    crypto.generateKeyPairSync('ml-dsa-87');
    return typeof crypto.encapsulate === 'function';
  } catch {
    return false;
  }
}
export const PQ_SKIP = pqReady() ? false : `needs Node 24.22+ or 26.10+ with ML-KEM and ML-DSA (this is ${process.version}): #252`;

// ---------------------------------------------------------------- MLKEM1024-P384

const P384_ORDER = BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973');
const KEM_LABEL = Buffer.from('MLKEM1024-P384', 'ascii');
const shake256 = (data, n) => crypto.createHash('shake256', { outputLength: n }).update(data).digest();
const sha3 = (...parts) => {
  const h = crypto.createHash('sha3-256');
  for (const p of parts) h.update(p);
  return h.digest();
};
// RandomScalar for P-384: the seed's 48 bytes, big-endian, if 0 < k < n (Nseed = Nscalar = 48)
function p384Scalar(seed) {
  const k = BigInt('0x' + Buffer.from(seed).toString('hex'));
  if (k === 0n || k >= P384_ORDER) throw new Error('P-384 rejection sampling failed');
  return Buffer.from(seed);
}
const p384 = (scalar) => {
  const e = crypto.createECDH('secp384r1');
  e.setPrivateKey(scalar);
  return e;
};
async function mlkemFromSeed(seed64) {
  const priv = await subtle.importKey('raw-seed', seed64, { name: 'ML-KEM-1024' }, true, ['decapsulateBits']);
  const jwk = await subtle.exportKey('jwk', priv);
  return { priv: crypto.KeyObject.from(priv), pub: unb64(jwk.pub) };
}
const mlkemPub = async (raw) => crypto.KeyObject.from(await subtle.importKey('raw-public', raw, { name: 'ML-KEM-1024' }, true, ['encapsulateBits']));

// DeriveKeyPair: SHAKE256(seed) -> 64 bytes for ML-KEM-1024, then 48 for P-384
export async function kemKeys(seed = crypto.randomBytes(32)) {
  const x = shake256(seed, 64 + 48);
  const pq = await mlkemFromSeed(x.subarray(0, 64));
  const t = p384(p384Scalar(x.subarray(64)));
  const ekT = t.getPublicKey();
  return { seed: Buffer.from(seed), pub: Buffer.concat([pq.pub, ekT]), _pq: pq.priv, _t: t, _ekT: ekT };
}
// Encaps(ek) -> { ss, ct }; `rand` (48 bytes) fixes the P-384 half for tests
export async function kemEncaps(ek, rand = crypto.randomBytes(48)) {
  ek = Buffer.from(ek);
  // the P-384 half uncompressed (0x04), as rep.mjs and server.mjs take it: OpenSSL would also take the hybrid 0x06 and 0x07 forms
  if (ek.length !== SIZES.kem || ek[1568] !== 4) throw new Error('not an MLKEM1024-P384 key');
  const ekPQ = ek.subarray(0, 1568);
  const ekT = ek.subarray(1568);
  const { sharedKey: ssPQ, ciphertext: ctPQ } = crypto.encapsulate(await mlkemPub(ekPQ));
  const e = p384(p384Scalar(rand));
  const ctT = e.getPublicKey();
  const ssT = e.computeSecret(ekT);
  return { ss: sha3(ssPQ, ssT, ctT, ekT, KEM_LABEL), ct: Buffer.concat([ctPQ, ctT]) };
}
export async function kemDecaps(keys, ct) {
  ct = Buffer.from(ct);
  if (ct.length !== SIZES.kemCt) throw new Error('not an MLKEM1024-P384 ciphertext');
  const ssPQ = crypto.decapsulate(keys._pq, ct.subarray(0, 1568));
  const ctT = ct.subarray(1568);
  const ssT = keys._t.computeSecret(ctT);
  return sha3(ssPQ, ssT, ctT, keys._ekT, KEM_LABEL);
}

// ---------------------------------------------------------------- id-MLDSA87-ECDSA-P384-SHA512

const SIG_PREFIX = Buffer.from('CompositeAlgorithmSignatures2025', 'ascii');
const SIG_LABEL = Buffer.from('COMPSIG-MLDSA87-ECDSA-P384-SHA512', 'ascii');
function representative(m, ctx = Buffer.alloc(0)) {
  if (ctx.length > 255) throw new Error('ctx over 255 bytes');
  return Buffer.concat([SIG_PREFIX, SIG_LABEL, Buffer.from([ctx.length]), ctx, crypto.createHash('sha512').update(m).digest()]);
}
const ecPub = (point) =>
  crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-384', x: b64(point.subarray(1, 49)), y: b64(point.subarray(49, 97)) }, format: 'jwk' });

// a composite key: an ML-DSA-87 seed (32 bytes) and a fresh P-384 key, never the member's Ed25519 one
export async function sigKeys(seed = crypto.randomBytes(32), ecScalar = null) {
  const priv = await subtle.importKey('raw-seed', seed, { name: 'ML-DSA-87' }, true, ['sign']);
  const jwk = await subtle.exportKey('jwk', priv);
  const ec = ecScalar ? p384(ecScalar) : crypto.createECDH('secp384r1');
  if (!ecScalar) ec.generateKeys();
  const point = ec.getPublicKey();
  const ecPriv = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-384', d: b64(ec.getPrivateKey()), x: b64(point.subarray(1, 49)), y: b64(point.subarray(49, 97)) }, format: 'jwk' });
  return { seed: Buffer.from(seed), ec: ec.getPrivateKey(), pub: Buffer.concat([unb64(jwk.pub), point]), _ml: crypto.KeyObject.from(priv), _ec: ecPriv };
}
export function compositeSign(keys, m, ctx) {
  const mp = representative(Buffer.from(m), ctx);
  const ml = crypto.sign(null, mp, { key: keys._ml, context: SIG_LABEL });
  const ec = crypto.sign('sha384', mp, { key: keys._ec, dsaEncoding: 'der' });
  return Buffer.concat([ml, ec]);
}
// true only if both halves check; a key or signature of the wrong shape is false
export function compositeVerify(pub, m, s, ctx) {
  try {
    pub = Buffer.from(pub);
    s = Buffer.from(s);
    if (pub.length !== SIZES.sig || pub[2592] !== 4 || s.length <= SIZES.mldsaSig || s.length > SIZES.sigMax) return false; // its P-384 half uncompressed (0x04) only, as in rep.mjs and server.mjs
    const mp = representative(Buffer.from(m), ctx);
    const ml = crypto.createPublicKey({ key: { kty: 'AKP', alg: 'ML-DSA-87', pub: b64(pub.subarray(0, 2592)) }, format: 'jwk' });
    if (!crypto.verify(null, mp, { key: ml, context: SIG_LABEL }, s.subarray(0, SIZES.mldsaSig))) return false;
    return crypto.verify('sha384', mp, { key: ecPub(pub.subarray(2592)), dsaEncoding: 'der' }, s.subarray(SIZES.mldsaSig));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- members' keys v2 (#253)

// what a member publishes: its key record, the suite and its two post-quantum keys, nothing classical
export async function memberKeys() {
  const kem = await kemKeys();
  const sig = await sigKeys();
  return { kem, sig, pub: { suite: SUITE, kem: b64(kem.pub), sig: b64(sig.pub) } };
}

// ---------------------------------------------------------------- key hashes and fingerprints (#276, #277)

// a key record's hash: SHA-384 of its canonical JSON, { suite, kem, sig } and nothing else, in hex.
// What a listing names a member's keys by, and what the relay's keys and join events carry
export const keyHash = (rec) => crypto.createHash('sha384').update(canonical({ suite: rec.suite, kem: rec.kem, sig: rec.sig })).digest('hex');
// what a person reads aloud: six groups of four digits, each the big-endian 32-bit number at bytes
// 4i to 4i+4 of the key hash, modulo 10,000 (about 79.7 bits, from the hash's first 24 bytes)
export const fingerprint = (hash) => {
  const b = Buffer.from(hash, 'hex');
  return [0, 1, 2, 3, 4, 5].map((i) => String(b.readUInt32BE(4 * i) % 10000).padStart(4, '0')).join(' ');
};

// ---------------------------------------------------------------- envelope v3 (#254)

const gcm = (key, data, aad) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const ct = Buffer.concat([c.update(data), c.final()]);
  return { iv, ct, tag: c.getAuthTag() };
};
const ungcm = (key, iv, ct, tag, aad) => {
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
};
// SHA-384 everywhere v3 hashes (docs/POST-QUANTUM.md): the KEK's HKDF, the commitment, the signed digest
const sha384 = (...parts) => {
  const h = crypto.createHash('sha384');
  for (const p of parts) h.update(p);
  return h.digest();
};
// the key one reader's copy of the content key is wrapped under: the hybrid's shared secret, bound
// to the suite, that reader's key and that ciphertext
export const kek = (ss, readerKem, kemCt) => Buffer.from(crypto.hkdfSync('sha384', ss, sha384(readerKem), Buffer.concat([Buffer.from(`obysphere/seal/v3\0${SUITE}\0`), sha384(kemCt)]), 32));
export const cekCommit = (cek) => sha384('obysphere/commit/v3\0', cek);
// one reader's line in the table of readers: SHA-384 of the canonical JSON of its entry in `to`
// (its encapsulation and wrapped key), 48 bytes
export const entryHash = (w) => b64(sha384(canonical({ kem: w.kem, iv: w.iv, ct: w.ct, tag: w.tag })));
export const readerTable = (to) => Object.fromEntries(Object.entries(to).map(([id, w]) => [id, entryHash(w)]));
// what a relay serves `id` of an envelope: the table whole, and of `to` only its own entry (none
// when it isn't a reader)
export const servedTo = (s, id) => ({ ...s, to: id && Object.hasOwn(s.to, id) ? { [id]: s.to[id] } : {} });
// the header: everything about the message but its words, as the body's associated data. Its
// readers are the table's
export const header = (m, s) => Buffer.from(canonical({ v: 3, suite: s.suite, from: m.from, channel: m.channel, to: [...(m.to || [])].sort(), replyTo: m.replyTo ?? null, cause: m.cause ?? null, depth: m.depth ?? 0, readers: Object.keys(s.readers).sort(), nonce: s.nonce, sent: s.sent, commit: s.commit }));
// what the composite signature covers: the header, the table of readers (each reader's entry by its
// hash), the body
export const sigDigest3 = (m, s) => sha384(canonical({ h: header(m, s).toString('utf8'), readers: s.readers, iv: s.iv, ct: s.ct, tag: s.tag }));
export const SIG_CTX = Buffer.from('obysphere/envelope/v3');

// readers: { agentId: its kem key (base64url) }; inner: { text, files, meta? }; sigKeys: the sender's
// composite key (or null: a signature that can't verify); m: { from, channel, to, replyTo, cause, depth }
export async function envelope3({ readers, inner, sig = null, m, suite = SUITE, sent = new Date().toISOString(), nonce = b64(crypto.randomBytes(16)) }) {
  const cek = crypto.randomBytes(32);
  const to = {};
  for (const [id, kemB64] of Object.entries(readers)) {
    const pub = unb64(kemB64);
    const { ss, ct } = await kemEncaps(pub);
    const w = gcm(kek(ss, pub, ct), cek);
    to[id] = { kem: b64(ct), iv: b64(w.iv), ct: b64(w.ct), tag: b64(w.tag) };
  }
  const s = { v: 3, suite, to, readers: readerTable(to), nonce, sent, commit: b64(cekCommit(cek)) };
  const body = gcm(cek, Buffer.from(JSON.stringify(inner), 'utf8'), header(m, s));
  Object.assign(s, { iv: b64(body.iv), ct: b64(body.ct), tag: b64(body.tag) });
  s.sig = sig ? b64(compositeSign(sig, sigDigest3(m, s), SIG_CTX)) : b64(crypto.randomBytes(SIZES.mldsaSig + 103));
  return s;
}
// what a reader with `keys` (from kemKeys) opens; throws if it can't, or its entry isn't its line in
// the table
export async function open3(keys, readerKemB64, m, s) {
  const mine = s.to[m.reader];
  if (!mine || entryHash(mine) !== s.readers?.[m.reader]) throw new Error("this reader's entry isn't its line in the table");
  const ct = unb64(mine.kem);
  const ss = await kemDecaps(keys, ct);
  const cek = ungcm(kek(ss, unb64(readerKemB64), ct), unb64(mine.iv), unb64(mine.ct), unb64(mine.tag));
  return JSON.parse(ungcm(cek, unb64(s.iv), unb64(s.ct), unb64(s.tag), header(m, s)).toString('utf8'));
}
// a composite signature with one half replaced by bytes that can't verify
export function breakHalf(sigB64, half) {
  const s = unb64(sigB64);
  const out = Buffer.from(s);
  if (half === 'mldsa') out[100] ^= 0xff;
  else out[out.length - 5] ^= 0xff;
  return b64(out);
}

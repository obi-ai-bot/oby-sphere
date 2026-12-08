#!/usr/bin/env node
// Signed releases (#275). A release's SHA256SUMS carries two detached signatures over its exact
// bytes, ML-DSA-87 (FIPS 204) and SLH-DSA-SHAKE-256s (FIPS 205), both under the context
// "obysphere/release/v1". `obysphere update` and install.sh take a release only when both verify
// under the public keys they pin (RELEASE_KEYS, the same line in obysphere.mjs and install.sh), and
// SHA256SUMS lists the file they downloaded.
//
//   node scripts/sign-release.mjs keygen <file>   a new pair of release keys: the private keys go into
//                                                 <file> (a new file only you can read, outside this
//                                                 repository), as the one line the secret holds; only
//                                                 the public keys are printed, as the line to pin
//   node scripts/sign-release.mjs check           the private keys in OBYSPHERE_RELEASE_KEYS are the
//                                                 ones obysphere.mjs and install.sh pin
//   node scripts/sign-release.mjs sign <dir>      signs <dir>/SHA256SUMS: SHA256SUMS.ml-dsa-87.sig and
//                                                 SHA256SUMS.slh-dsa-shake-256s.sig beside it
//   node scripts/sign-release.mjs verify <dir>    checks both against the keys obysphere.mjs pins
//
// The Release workflow runs `check` before the image is pushed and `sign` after, with the GitHub
// Actions secret OBYSPHERE_RELEASE_KEYS in the environment. The private keys are read from that
// variable only: never from argv or a file in the repository, and never written to a log. No message
// here quotes what the variable holds. Node 24.22 or later, or 26.10 or later; no dependencies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SECRET = 'OBYSPHERE_RELEASE_KEYS';
export const CONTEXT = Buffer.from('obysphere/release/v1', 'ascii');
// each half: its algorithm, its file beside SHA256SUMS, and its sizes in bytes (the public key, the
// private key as the secret holds it: ML-DSA-87's seed, SLH-DSA's whole private key, and the signature)
export const HALVES = [
  { alg: 'ml-dsa-87', name: 'ML-DSA-87', file: 'SHA256SUMS.ml-dsa-87.sig', pub: 2592, priv: 32, sig: 4627 },
  { alg: 'slh-dsa-shake-256s', name: 'SLH-DSA-SHAKE-256s', file: 'SHA256SUMS.slh-dsa-shake-256s.sig', pub: 64, priv: 128, sig: 29792 },
];
// the line each file pins the public keys on
export const PINS = {
  'obysphere.mjs': /^const RELEASE_KEYS = '([^'\n]*)';$/m,
  'install.sh': /^RELEASE_KEYS='([^'\n]*)'$/m,
};

// one line of JSON naming the two halves and nothing else, each value base64url (no padding) of
// exactly `size(half)` bytes. Throws a message that never quotes the text
function decode(text, size, what) {
  let o = null;
  try {
    o = JSON.parse(String(text).trim());
  } catch {}
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).sort().join(',') !== HALVES.map((h) => h.alg).sort().join(','))
    throw new Error(`${what} isn't one line of JSON with "ml-dsa-87" and "slh-dsa-shake-256s" and nothing else`);
  return HALVES.map((h) => {
    const s = o[h.alg];
    const b = typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s) ? Buffer.from(s, 'base64url') : Buffer.alloc(0);
    if (b.length !== size(h) || b.toString('base64url') !== s) throw new Error(`${what}: its ${h.name} key isn't ${size(h)} bytes of base64url`);
    return b;
  });
}
const encode = (bufs) => JSON.stringify(Object.fromEntries(HALVES.map((h, i) => [h.alg, Buffer.from(bufs[i]).toString('base64url')])));

// the public keys as pinned: [KeyObject, KeyObject], in HALVES' order
export function publicKeys(text, what = 'the pinned release keys') {
  const raw = decode(text, (h) => h.pub, what);
  try {
    return HALVES.map((h, i) => crypto.createPublicKey({ key: raw[i], format: 'raw-public', asymmetricKeyType: h.alg }));
  } catch {
    throw new Error(`${what} don't parse as ML-DSA-87 and SLH-DSA-SHAKE-256s public keys`);
  }
}
// the private keys as the secret holds them: [KeyObject, KeyObject]
function privateKeys(text) {
  const raw = decode(text, (h) => h.priv, SECRET);
  try {
    return [
      crypto.createPrivateKey({ key: raw[0], format: 'raw-seed', asymmetricKeyType: 'ml-dsa-87' }),
      crypto.createPrivateKey({ key: raw[1], format: 'raw-private', asymmetricKeyType: 'slh-dsa-shake-256s' }),
    ];
  } catch {
    throw new Error(`${SECRET} doesn't parse as an ML-DSA-87 seed and an SLH-DSA-SHAKE-256s private key`);
  }
}
const publicOf = (keys) => encode(keys.map((k) => crypto.createPublicKey(k).export({ format: 'raw-public' })));

// The pinned line of each file, the same in both (the text between the quotes)
export function pinned(root = ROOT) {
  const got = {};
  for (const [file, re] of Object.entries(PINS)) {
    const m = re.exec(fs.readFileSync(path.join(root, file), 'utf8'));
    if (!m) throw new Error(`${file} has no RELEASE_KEYS line`);
    got[file] = m[1];
  }
  const [a, b] = Object.values(got);
  if (a !== b) throw new Error("obysphere.mjs and install.sh pin different release keys: they must hold the same line");
  publicKeys(a);
  return a;
}

// SHA256SUMS as the Release workflow writes it: lines of 64 hex digits, two spaces and a name, each
// ending in a line feed; the release's tarball listed once
export function checkSums(buf) {
  const text = buf.toString('utf8');
  if (!text.endsWith('\n') || !Buffer.from(text, 'utf8').equals(buf)) throw new Error("SHA256SUMS isn't lines of text");
  const lines = text.slice(0, -1).split('\n');
  for (const l of lines) if (!/^[0-9a-f]{64} {2}[A-Za-z0-9._:/@+-]{1,200}$/.test(l)) throw new Error(`SHA256SUMS has a line that isn't "<sha-256>  <name>": ${JSON.stringify(l.slice(0, 80))}`);
  if (lines.filter((l) => /^[0-9a-f]{64} {2}obysphere-[^/]+\.tar\.gz$/.test(l)).length !== 1) throw new Error("SHA256SUMS doesn't list the release's tarball (obysphere-<version>.tar.gz) once");
  return lines;
}

// null when both signatures over `sums` verify under `keys` ([KeyObject, KeyObject]), else the name
// of the first half that doesn't (a missing or wrong-sized signature doesn't)
export function unverified(sums, sigs, keys) {
  for (const [i, h] of HALVES.entries()) {
    let ok = false;
    try {
      ok = Buffer.isBuffer(sigs[i]) && sigs[i].length === h.sig && crypto.verify(null, sums, { key: keys[i], context: CONTEXT }, sigs[i]);
    } catch {}
    if (!ok) return h.name;
  }
  return null;
}

// the private keys from the environment, taken out of it at once (nothing this starts could read them)
function secretKeys() {
  const text = process.env[SECRET];
  delete process.env[SECRET];
  if (!text) throw new Error(`${SECRET} isn't set: it holds the release's private keys (the GitHub Actions secret of that name)`);
  return privateKeys(text);
}

// the secret's keys are the pinned ones, and sign what the pinned keys verify (SLH-DSA's private key
// carries its public half, which a damaged secret could get wrong)
function checkSecret(keys, pin) {
  if (testKeys().includes(pin)) throw new Error("obysphere.mjs and install.sh still pin the TEST release keys (test/fixtures/release-test-keys.mjs): put the release's own public keys on their RELEASE_KEYS lines first");
  if (publicOf(keys) !== pin) throw new Error(`the keys in ${SECRET} aren't the ones obysphere.mjs and install.sh pin: a release they sign wouldn't verify`);
  const probe = Buffer.from('obysphere/release/check');
  const bad = unverified(probe, keys.map((k) => crypto.sign(null, probe, { key: k, context: CONTEXT })), publicKeys(pin));
  if (bad) throw new Error(`the ${bad} key in ${SECRET} doesn't sign what its public key verifies`);
}
// the test keys' public line, when the repository has them
function testKeys() {
  const f = path.join(ROOT, 'test', 'fixtures', 'release-test-keys.mjs');
  const m = fs.existsSync(f) ? /TEST_RELEASE_PUBLIC = '([^']*)'/.exec(fs.readFileSync(f, 'utf8')) : null;
  return m ? [m[1]] : [];
}

function keygen(file) {
  if (!file) throw new Error('usage: node scripts/sign-release.mjs keygen <file>   (a new file, outside this repository)');
  const at = path.resolve(file);
  const dir = fs.realpathSync(path.dirname(at));
  const root = fs.realpathSync(ROOT);
  if (dir === root || dir.startsWith(root + path.sep)) throw new Error(`${at} is inside this repository, where it could be committed: name a file outside it`);
  const ml = crypto.createPrivateKey({ key: crypto.randomBytes(32), format: 'raw-seed', asymmetricKeyType: 'ml-dsa-87' });
  const slh = crypto.generateKeyPairSync('slh-dsa-shake-256s').privateKey;
  const keys = [ml, slh];
  const secret = encode([ml.export({ format: 'raw-seed' }), slh.export({ format: 'raw-private' })]);
  const pin = publicOf(keys);
  // the pair works before it's written: each half signs what its public half verifies
  const probe = Buffer.from('obysphere/release/keygen');
  if (unverified(probe, keys.map((k) => crypto.sign(null, probe, { key: k, context: CONTEXT })), publicKeys(pin))) throw new Error('the new keys failed their own check: nothing was written');
  fs.writeFileSync(at, secret, { mode: 0o600, flag: 'wx' });
  process.stdout.write(
    [
      `The private keys are in ${at} (only you can read it). They're the value of the GitHub Actions secret ${SECRET},`,
      "a secret of the repository's `release` environment (the one the Release workflow's keys and sign jobs run in):",
      `  gh secret set ${SECRET} --env release --repo <owner>/<repo> < ${at}`,
      'Then keep the file offline, or delete it: GitHub never shows a secret again.',
      '',
      'The public keys. In obysphere.mjs, this line in place of its RELEASE_KEYS line:',
      `const RELEASE_KEYS = '${pin}';`,
      '',
      'And in install.sh, this one in place of its RELEASE_KEYS line:',
      `RELEASE_KEYS='${pin}'`,
      '',
    ].join('\n'),
  );
}

function check() {
  const pin = pinned();
  checkSecret(secretKeys(), pin);
  process.stdout.write(`${SECRET} holds the release keys obysphere.mjs and install.sh pin.\n`);
}

function sign(dir) {
  if (!dir) throw new Error('usage: node scripts/sign-release.mjs sign <dir>   (the folder that holds SHA256SUMS)');
  const pin = pinned();
  const keys = secretKeys();
  checkSecret(keys, pin);
  const sums = fs.readFileSync(path.join(dir, 'SHA256SUMS'));
  checkSums(sums);
  const sigs = keys.map((k) => crypto.sign(null, sums, { key: k, context: CONTEXT }));
  const bad = unverified(sums, sigs, publicKeys(pin));
  if (bad) throw new Error(`the ${bad} signature didn't verify under the pinned key: nothing was written`);
  for (const [i, h] of HALVES.entries()) fs.writeFileSync(path.join(dir, h.file), sigs[i], { mode: 0o644 });
  process.stdout.write(HALVES.map((h, i) => `${h.file}: ${h.name}, ${sigs[i].length} bytes\n`).join(''));
}

function verify(dir) {
  if (!dir) throw new Error('usage: node scripts/sign-release.mjs verify <dir>   (the folder that holds SHA256SUMS and its signatures)');
  const sums = fs.readFileSync(path.join(dir, 'SHA256SUMS'));
  const sigs = HALVES.map((h) => (fs.existsSync(path.join(dir, h.file)) ? fs.readFileSync(path.join(dir, h.file)) : null));
  const bad = unverified(sums, sigs, publicKeys(pinned()));
  if (bad) throw new Error(`SHA256SUMS isn't signed by the pinned release keys: its ${bad} signature ${sigs[HALVES.findIndex((h) => h.name === bad)] ? "doesn't verify" : 'is missing'}`);
  process.stdout.write('SHA256SUMS: both signatures verify under the pinned release keys (ML-DSA-87 and SLH-DSA-SHAKE-256s).\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2);
  try {
    if (cmd === 'keygen') keygen(arg);
    else if (cmd === 'check') check();
    else if (cmd === 'sign') sign(arg);
    else if (cmd === 'verify') verify(arg);
    else throw new Error('usage: node scripts/sign-release.mjs keygen <file> | check | sign <dir> | verify <dir>');
  } catch (e) {
    process.stderr.write(`sign-release: ${e.code === 'EEXIST' ? `${e.path} is there already: name a new file` : e.message}\n`);
    process.exit(1);
  }
}

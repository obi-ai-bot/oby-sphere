// Signed releases (#275). A release's SHA256SUMS carries two detached signatures, ML-DSA-87 and
// SLH-DSA-SHAKE-256s, both over its exact bytes under the context obysphere/release/v1, and
// `obysphere update` (with --rollback and --allow-downgrade) and install.sh take a release only when
// both verify under the keys they pin (one line, the same in both) and SHA256SUMS lists the tarball.
// The Release workflow signs after the image is pushed, so the image's digest is in what's signed,
// with keys from a GitHub Actions secret that only its keys and sign jobs see; the job that writes
// the release runs none of the repository's code. `--channel main` is gone, and a copy installed
// from main is told how to get back to a signed release. scripts/sign-release.mjs makes a key pair
// (private keys to a file, public ones printed), checks the secret against the pins, signs and
// verifies. No network beyond this machine: a fake GitHub on 127.0.0.1, temp folders only, the
// workflow read and its steps run by bash on temp copies, never on GitHub. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGitHub, buildApp, release, TEST_RELEASE_ENV, SIG_FILES, makeReleaseKeys, signSums } from './fake-cli.mjs';
import { TEST_RELEASE_PRIVATE, TEST_RELEASE_PUBLIC } from './fixtures/release-test-keys.mjs';
import { parseYaml } from './docker-image-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.join(HERE, '..'));
const CLI = path.join(ROOT, 'obysphere.mjs');
const INSTALL = path.join(ROOT, 'install.sh');
const SIGN = path.join(ROOT, 'scripts', 'sign-release.mjs');
const WIN = process.platform === 'win32';
const NODE_DIR = path.dirname(process.execPath);
const ALGS = Object.keys(SIG_FILES);
const NAMES = { 'ml-dsa-87': 'ML-DSA-87', 'slh-dsa-shake-256s': 'SLH-DSA-SHAKE-256s' };
const PIN_JS = /^const RELEASE_KEYS = '([^'\n]*)';$/m;
const PIN_SH = /^RELEASE_KEYS='([^'\n]*)'$/m;
const roots = [];
const closers = [];

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = (name) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `obysphere-signed-${name}-`)));
  roots.push(d);
  return d;
};
const linkOf = (f) => {
  try {
    return fs.readlinkSync(f);
  } catch {
    return null;
  }
};

after(() => {
  for (const c of closers) c();
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

function run(cmd, args, env, { cwd, timeoutMs = 90000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr, out: stdout + stderr });
    });
  });
}

// a clean environment: its own home, a dry run for services, no update check of its own
function envFor(home, extra = {}) {
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: os.tmpdir(),
    LANG: 'C',
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_SERVICE_DRYRUN: '1',
    OBYSPHERE_SERVICE_DIR: path.join(home, 'services'),
    OBYSPHERE_APP_HOME: path.join(home, 'app'),
    OBYSPHERE_BIN_DIR: path.join(home, 'bin'),
    OBYSPHERE_HOME: path.join(home, 'profiles'),
    ...extra,
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env;
}
const cli = (args, env, opts) => run(process.execPath, [CLI, ...args], env, opts);
// the private keys, never in what a command prints: as the secret holds them, and as raw bytes in hex and base64
function secretForms(text) {
  const o = JSON.parse(text);
  return Object.values(o).flatMap((v) => {
    const b = Buffer.from(v, 'base64url');
    return [v, b.toString('hex'), b.toString('base64'), b.subarray(0, 16).toString('hex')];
  });
}

// ================================================================ the pins

describe('the release keys: pinned once each in obysphere.mjs and install.sh, the same line', () => {
  test('both files pin the same ML-DSA-87 and SLH-DSA-SHAKE-256s public keys, and they parse', () => {
    const js = PIN_JS.exec(read('obysphere.mjs'));
    const sh = PIN_SH.exec(read('install.sh'));
    assert.ok(js, 'obysphere.mjs has one RELEASE_KEYS line');
    assert.ok(sh, 'install.sh has one RELEASE_KEYS line');
    assert.equal(read('obysphere.mjs').match(/^const RELEASE_KEYS = /gm).length, 1);
    assert.equal(read('install.sh').match(/^RELEASE_KEYS=/gm).length, 1);
    assert.equal(js[1], sh[1], 'the two files pin the same keys');
    const keys = JSON.parse(js[1]);
    assert.deepEqual(Object.keys(keys).sort(), ALGS.slice().sort());
    for (const [alg, size] of [['ml-dsa-87', 2592], ['slh-dsa-shake-256s', 64]]) {
      const raw = Buffer.from(keys[alg], 'base64url');
      assert.equal(raw.length, size, alg);
      assert.equal(crypto.createPublicKey({ key: raw, format: 'raw-public', asymmetricKeyType: alg }).asymmetricKeyType, alg);
    }
  });

  test('the test keys are marked so, and their two halves belong together', () => {
    assert.match(read('test/fixtures/release-test-keys.mjs'), /TEST release keys[^\n]*\n\/\/ release's\. /, 'the fixture says what it is');
    assert.match(read('test/fixtures/release-test-keys.mjs'), /ANYONE can sign with them: never a/);
    const priv = JSON.parse(TEST_RELEASE_PRIVATE);
    const pub = JSON.parse(TEST_RELEASE_PUBLIC);
    const ml = crypto.createPrivateKey({ key: Buffer.from(priv['ml-dsa-87'], 'base64url'), format: 'raw-seed', asymmetricKeyType: 'ml-dsa-87' });
    const slh = crypto.createPrivateKey({ key: Buffer.from(priv['slh-dsa-shake-256s'], 'base64url'), format: 'raw-private', asymmetricKeyType: 'slh-dsa-shake-256s' });
    assert.equal(crypto.createPublicKey(ml).export({ format: 'raw-public' }).toString('base64url'), pub['ml-dsa-87']);
    assert.equal(crypto.createPublicKey(slh).export({ format: 'raw-public' }).toString('base64url'), pub['slh-dsa-shake-256s']);
  });
});

// ================================================================ scripts/sign-release.mjs

// a copy of what the script reads (the two pinned files, the test keys), with `pin` as the pinned line
function repoCopy(pin, { pinSh = pin } = {}) {
  const dir = tmp('repo');
  for (const f of ['scripts/sign-release.mjs', 'test/fixtures/release-test-keys.mjs', 'obysphere.mjs', 'install.sh']) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
  const swap = (f, re, line) => fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(dir, f), 'utf8').replace(re, () => line));
  swap('obysphere.mjs', PIN_JS, `const RELEASE_KEYS = '${pin}';`);
  swap('install.sh', PIN_SH, `RELEASE_KEYS='${pinSh}'`);
  return dir;
}
const script = (repo, args, secret, extra = {}) => run(process.execPath, [path.join(repo, 'scripts', 'sign-release.mjs'), ...args], { PATH: process.env.PATH, HOME: os.tmpdir(), ...(secret === undefined ? {} : { OBYSPHERE_RELEASE_KEYS: secret }), ...extra });
function sumsIn(dir, version = '9.9.1', tarball = Buffer.from(`the app ${version}`)) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `obysphere-${version}.tar.gz`), tarball);
  const sums = `${sha256(tarball)}  obysphere-${version}.tar.gz\n${'ab'.repeat(32)}  ghcr.io/obi-ai-bot/oby-sphere:${version}\n`;
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), sums);
  return Buffer.from(sums);
}

describe('scripts/sign-release.mjs: keygen, check, sign and verify', { skip: WIN && 'POSIX file modes' }, () => {
  let keys;
  before(() => {
    keys = makeReleaseKeys();
  });

  test('keygen writes the private keys to a new file only its owner reads, outside the repository, and prints only the public keys', async () => {
    const dir = tmp('keygen');
    const file = path.join(dir, 'release-keys.secret');
    const r = await script(ROOT, ['keygen', file]);
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only its owner reads it');
    const secret = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(secret, /\n/, 'one line, the secret as it is');
    const priv = JSON.parse(secret);
    assert.deepEqual(Object.keys(priv).sort(), ALGS.slice().sort());
    assert.equal(Buffer.from(priv['ml-dsa-87'], 'base64url').length, 32, "ML-DSA-87's seed");
    assert.equal(Buffer.from(priv['slh-dsa-shake-256s'], 'base64url').length, 128, "SLH-DSA-SHAKE-256s's private key");
    for (const s of secretForms(secret)) assert.ok(!r.out.includes(s), 'no private key is printed, in any encoding');
    // the two lines to pin, the same keys, and they're the private keys' public halves
    const js = PIN_JS.exec(r.stdout)?.[1];
    const sh = PIN_SH.exec(r.stdout)?.[1];
    assert.ok(js && sh && js === sh, r.stdout);
    const pub = JSON.parse(js);
    const ml = crypto.createPrivateKey({ key: Buffer.from(priv['ml-dsa-87'], 'base64url'), format: 'raw-seed', asymmetricKeyType: 'ml-dsa-87' });
    assert.equal(crypto.createPublicKey(ml).export({ format: 'raw-public' }).toString('base64url'), pub['ml-dsa-87']);
    // stored from stdin, never on a command line, as a secret of the release environment, which only the keys and sign jobs run in
    assert.match(r.stdout, /gh secret set OBYSPHERE_RELEASE_KEYS --env release --repo <owner>\/<repo> < /, 'an environment secret, from stdin');
    // a file there already is never overwritten, and none goes inside the repository
    const again = await script(ROOT, ['keygen', file]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /is there already/);
    assert.equal(fs.readFileSync(file, 'utf8'), secret);
    const inside = path.join(ROOT, 'test', 'fixtures', `keys-${process.pid}.secret`);
    const inRepo = await script(ROOT, ['keygen', inside]);
    assert.equal(inRepo.code, 1);
    assert.match(inRepo.stderr, /inside this repository/);
    assert.ok(!fs.existsSync(inside));
    // the keys it made are the ones a release pinned with its lines checks and signs with
    const repo = repoCopy(js);
    assert.equal((await script(repo, ['check'], secret)).code, 0);
  });

  test('check: the secret holds the pinned keys; refused when missing, malformed, other keys, a broken half, or the pins disagree, and never quoted', async () => {
    const repo = repoCopy(keys.public);
    const ok = await script(repo, ['check'], keys.private);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.stdout, /holds the release keys obysphere\.mjs and install\.sh pin/);
    const refused = async (secret, re, at = repo) => {
      const r = await script(at, ['check'], secret);
      assert.equal(r.code, 1, r.out);
      assert.match(r.stderr, re);
      for (const s of [keys.private, ...secretForms(keys.private), ...(typeof secret === 'string' && secret.length > 8 ? [secret, secret.slice(2, 30)] : [])]) assert.ok(!r.out.includes(s), `nothing of the secret is printed: ${r.out}`);
      return r;
    };
    await refused(undefined, /OBYSPHERE_RELEASE_KEYS isn't set/);
    await refused('', /OBYSPHERE_RELEASE_KEYS isn't set/);
    await refused(`{"ml-dsa-87":${JSON.stringify(JSON.parse(keys.private)['ml-dsa-87'])}, oops`, /isn't one line of JSON/);
    await refused(JSON.stringify({ ...JSON.parse(keys.private), extra: 'x' }), /isn't one line of JSON/);
    await refused(JSON.stringify({ ...JSON.parse(keys.private), 'ml-dsa-87': 'AAAA' }), /its ML-DSA-87 key isn't 32 bytes/);
    await refused(makeReleaseKeys().private, /aren't the ones obysphere\.mjs and install\.sh pin/);
    // SLH-DSA's private key carries its public half: one whose secret part is damaged still names the
    // pinned key, and is caught by signing and verifying
    const o = JSON.parse(keys.private);
    const slh = Buffer.from(o['slh-dsa-shake-256s'], 'base64url');
    slh[3] ^= 1;
    await refused(JSON.stringify({ ...o, 'slh-dsa-shake-256s': slh.toString('base64url') }), /the SLH-DSA-SHAKE-256s key in OBYSPHERE_RELEASE_KEYS doesn't sign what its public key verifies/);
    // the two files must pin the same keys, and never the test keys
    await refused(keys.private, /pin different release keys/, repoCopy(keys.public, { pinSh: makeReleaseKeys().public }));
    await refused(TEST_RELEASE_PRIVATE, /still pin the TEST release keys/, repoCopy(TEST_RELEASE_PUBLIC));
    // this repository: the test keys never pass, whether its pins are still the test keys or the real ones
    await refused(TEST_RELEASE_PRIVATE, /still pin the TEST release keys|aren't the ones obysphere\.mjs and install\.sh pin/, ROOT);
  });

  test('sign: both signatures beside SHA256SUMS, each verifying under the pinned key; verify finds a tampered SHA256SUMS, a missing signature, one bad half and a wrong key', async () => {
    const repo = repoCopy(keys.public);
    const dir = path.join(tmp('sign'), 'release');
    const sums = sumsIn(dir);
    const r = await script(repo, ['sign', dir], keys.private);
    assert.equal(r.code, 0, r.out);
    for (const s of secretForms(keys.private)) assert.ok(!r.out.includes(s));
    const pub = JSON.parse(keys.public);
    for (const [alg, size] of [['ml-dsa-87', 4627], ['slh-dsa-shake-256s', 29792]]) {
      const sig = fs.readFileSync(path.join(dir, SIG_FILES[alg]));
      assert.equal(sig.length, size, alg);
      const key = crypto.createPublicKey({ key: Buffer.from(pub[alg], 'base64url'), format: 'raw-public', asymmetricKeyType: alg });
      assert.ok(crypto.verify(null, sums, { key, context: Buffer.from('obysphere/release/v1') }, sig), `${alg} over SHA256SUMS's exact bytes, under the context`);
      assert.ok(!crypto.verify(null, sums, { key, context: Buffer.from('obysphere/envelope/v3') }, sig), `${alg}: another context doesn't verify`);
      assert.ok(!crypto.verify(null, sums, key, sig), `${alg}: nor no context`);
    }
    const verify = (at = dir) => script(repo, ['verify', at]);
    assert.equal((await verify()).code, 0);
    // a tampered SHA256SUMS: both halves fail, the first named
    const copy = (name) => {
      const to = path.join(path.dirname(dir), name);
      fs.cpSync(dir, to, { recursive: true });
      return to;
    };
    const tampered = copy('tampered');
    fs.writeFileSync(path.join(tampered, 'SHA256SUMS'), sums.toString().replace(/^[0-9a-f]/, (c) => (c === '0' ? '1' : '0')));
    assert.match((await verify(tampered)).stderr, /its ML-DSA-87 signature doesn't verify/);
    for (const alg of ALGS) {
      const missing = copy(`missing-${alg}`);
      fs.rmSync(path.join(missing, SIG_FILES[alg]));
      assert.match((await verify(missing)).stderr, new RegExp(`its ${NAMES[alg]} signature is missing`));
      const bad = copy(`bad-${alg}`);
      const sig = fs.readFileSync(path.join(bad, SIG_FILES[alg]));
      sig[100] ^= 1;
      fs.writeFileSync(path.join(bad, SIG_FILES[alg]), sig);
      const r2 = await verify(bad);
      assert.equal(r2.code, 1);
      assert.match(r2.stderr, new RegExp(`its ${NAMES[alg]} signature doesn't verify`), 'one bad half is enough to refuse');
    }
    // signed by other keys: refused under the pinned ones
    const other = makeReleaseKeys();
    const wrongDir = path.join(tmp('sign-wrong'), 'release');
    sumsIn(wrongDir);
    assert.equal((await script(repoCopy(other.public), ['sign', wrongDir], other.private)).code, 0);
    assert.match((await verify(wrongDir)).stderr, /its ML-DSA-87 signature doesn't verify/);
    // other keys than the pinned ones never sign, and a SHA256SUMS that isn't the workflow's isn't signed
    const r3 = await script(repo, ['sign', wrongDir], other.private);
    assert.equal(r3.code, 1);
    assert.match(r3.stderr, /aren't the ones obysphere\.mjs and install\.sh pin/);
    for (const bad of [`${'a'.repeat(64)}  other.tar.gz\n`, `${'a'.repeat(64)} obysphere-9.9.1.tar.gz\n`, `${'a'.repeat(64)}  obysphere-9.9.1.tar.gz`, `${'a'.repeat(64)}  obysphere-9.9.1.tar.gz\r\n`, `${'a'.repeat(64)}  obysphere-1.tar.gz\n${'b'.repeat(64)}  obysphere-2.tar.gz\n`]) {
      const d = path.join(tmp('sign-bad-sums'), 'release');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'SHA256SUMS'), bad);
      const r4 = await script(repo, ['sign', d], keys.private);
      assert.equal(r4.code, 1, JSON.stringify(bad));
      assert.match(r4.stderr, /SHA256SUMS/);
      assert.ok(!fs.existsSync(path.join(d, SIG_FILES['ml-dsa-87'])), 'nothing signed');
    }
  });

  test('the private keys come from the environment only: never an argument, and the script reads no key file', () => {
    const src = read('scripts/sign-release.mjs');
    assert.match(src, /process\.env\[SECRET\]/);
    assert.match(src, /delete process\.env\[SECRET\]/, 'taken out of the environment once read');
    // keygen's file is written, never read; sign reads SHA256SUMS and the pinned files only
    assert.doesNotMatch(src, /readFileSync\(at|readFileSync\(file/);
    const wf = read('.github/workflows/release.yml');
    assert.ok(!/sign-release\.mjs[^\n]*\$\{\{\s*secrets/.test(wf), 'the workflow never puts the secret on its command line');
  });
});

// ================================================================ obysphere update and install.sh

describe('obysphere update, --allow-downgrade and --rollback take signed releases only', () => {
  let gh, work, apps;
  before(async () => {
    gh = await startFakeGitHub();
    closers.push(() => gh.close());
    work = tmp('builds');
    apps = Object.fromEntries(['9.9.0', '9.9.1', '9.9.2'].map((v) => [v, buildApp(work, v)]));
  });
  const ghEnv = () => ({ OBYSPHERE_TEST: '1', OBYSPHERE_RELEASES_API: gh.api, OBYSPHERE_DOWNLOAD_BASE: gh.download, ...TEST_RELEASE_ENV });

  test('a signed release installs, with what it was checked against kept beside it', async () => {
    const h = tmp('good');
    const app = path.join(h, 'app');
    gh.release = release('9.9.1', apps['9.9.1']);
    const r = await cli(['update'], envFor(h, ghEnv()));
    assert.equal(r.code, 0, r.out);
    assert.match(r.stdout, /its SHA256SUMS is signed by the Obysphere's release keys \(ML-DSA-87 and SLH-DSA-SHAKE-256s\)/);
    assert.match(r.stdout, /matches the release's SHA256SUMS/);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.1');
    assert.deepEqual(fs.readdirSync(path.join(app, 'signed', '9.9.1')).sort(), ['SHA256SUMS', ...Object.values(SIG_FILES)].sort());
    assert.deepEqual(fs.readFileSync(path.join(app, 'signed', '9.9.1', 'SHA256SUMS')), gh.release.assets.SHA256SUMS);
    assert.equal(readJson(path.join(app, 'install.json')).channel, 'stable');
  });

  // each way a release can fail its signatures: refused before its tarball is asked for, nothing installed
  const broken = () => ({
    'a tampered SHA256SUMS': [release('9.9.2', apps['9.9.2'], { sums: Buffer.from(`${sha256(Buffer.from('evil'))}  obysphere-9.9.2.tar.gz\n`) }), /isn't signed by the Obysphere's release keys \(its ML-DSA-87 signature doesn't verify\)/],
    'no ML-DSA-87 signature': [release('9.9.2', apps['9.9.2'], { unsigned: ['ml-dsa-87'] }), /The release has no SHA256SUMS\.ml-dsa-87\.sig, so it can't be checked/],
    'no SLH-DSA-SHAKE-256s signature': [release('9.9.2', apps['9.9.2'], { unsigned: ['slh-dsa-shake-256s'] }), /The release has no SHA256SUMS\.slh-dsa-shake-256s\.sig, so it can't be checked/],
    'no signature at all': [release('9.9.2', apps['9.9.2'], { unsigned: ALGS }), /The release has no SHA256SUMS\.ml-dsa-87\.sig/],
    'a bad ML-DSA-87 half': [release('9.9.2', apps['9.9.2'], { badSig: ['ml-dsa-87'] }), /its ML-DSA-87 signature doesn't verify/],
    'a bad SLH-DSA-SHAKE-256s half': [release('9.9.2', apps['9.9.2'], { badSig: ['slh-dsa-shake-256s'] }), /its SLH-DSA-SHAKE-256s signature doesn't verify/],
    'the wrong keys': [release('9.9.2', apps['9.9.2'], { keys: makeReleaseKeys().private }), /its ML-DSA-87 signature doesn't verify/],
    'a signed SHA256SUMS without the tarball': [release('9.9.2', apps['9.9.2'], { noLine: true }), /signed SHA256SUMS has no line for obysphere-9\.9\.2\.tar\.gz/],
  });

  test('refused: a tampered SHA256SUMS, a missing signature, one bad half, the wrong keys, an unlisted tarball', async () => {
    const h = tmp('broken');
    const app = path.join(h, 'app');
    const env = envFor(h, ghEnv());
    gh.release = release('9.9.1', apps['9.9.1']);
    assert.equal((await cli(['update'], env)).code, 0);
    for (const [what, [rel, re]] of Object.entries(broken())) {
      gh.release = rel;
      gh.requests.length = 0;
      const r = await cli(['update'], env);
      assert.equal(r.code, 1, `${what}: ${r.out}`);
      assert.match(r.stderr, re, what);
      assert.match(r.stderr, /Nothing was changed/, what);
      assert.ok(!gh.requests.some((p) => p.endsWith('.tar.gz')), `${what}: the tarball isn't even asked for: ${gh.requests.join(' ')}`);
      assert.ok(!fs.existsSync(path.join(app, '9.9.2')), what);
      assert.ok(!fs.existsSync(path.join(app, 'signed', '9.9.2')), what);
      assert.equal(linkOf(path.join(app, 'current')), '9.9.1', what);
    }
  });

  test('--allow-downgrade takes an older release only when it is signed', async () => {
    const h = tmp('downgrade');
    const app = path.join(h, 'app');
    const env = envFor(h, ghEnv());
    gh.release = release('9.9.1', apps['9.9.1']);
    assert.equal((await cli(['update'], env)).code, 0);
    gh.release = release('9.9.0', apps['9.9.0'], { badSig: ['slh-dsa-shake-256s'] });
    const bad = await cli(['update', '--allow-downgrade'], env);
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.stderr, /its SLH-DSA-SHAKE-256s signature doesn't verify/);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.1');
    gh.release = release('9.9.0', apps['9.9.0']);
    const ok = await cli(['update', '--allow-downgrade'], env);
    assert.equal(ok.code, 0, ok.out);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.0');
  });

  test('--rollback goes back only to a version installed from a signed release that still verifies', async () => {
    const h = tmp('rollback');
    const app = path.join(h, 'app');
    const env = envFor(h, ghEnv());
    for (const v of ['9.9.0', '9.9.1']) {
      gh.release = release(v, apps[v]);
      assert.equal((await cli(['update'], env)).code, 0);
    }
    assert.equal(linkOf(path.join(app, 'previous')), '9.9.0');
    // both ways, each checked
    assert.equal((await cli(['update', '--rollback'], env)).code, 0);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.0');
    assert.deepEqual(readJson(path.join(app, 'install.json')).version, '9.9.0');
    assert.equal((await cli(['update', '--rollback'], env)).code, 0);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.1');
    const refused = async (re) => {
      const r = await cli(['update', '--rollback'], env);
      assert.equal(r.code, 1, r.out);
      assert.match(r.stderr, re);
      assert.match(r.stderr, /Nothing was changed/);
      assert.equal(linkOf(path.join(app, 'current')), '9.9.1', 'nothing switched');
    };
    const kept = path.join(app, 'signed', '9.9.0');
    const saved = fs.mkdtempSync(path.join(h, 'saved-'));
    fs.cpSync(kept, saved, { recursive: true });
    // one bad half of what was kept
    for (const alg of ALGS) {
      const f = path.join(kept, SIG_FILES[alg]);
      const sig = fs.readFileSync(f);
      sig[7] ^= 1;
      fs.writeFileSync(f, sig);
      await refused(new RegExp(`9\\.9\\.0 was installed from a release whose ${NAMES[alg]} signature doesn't verify`));
      fs.cpSync(saved, kept, { recursive: true });
    }
    // a SHA256SUMS that was changed after it was kept
    fs.appendFileSync(path.join(kept, 'SHA256SUMS'), `${'c'.repeat(64)}  extra\n`);
    await refused(/doesn't verify/);
    fs.cpSync(saved, kept, { recursive: true });
    // signed, but for another release: the folder's version isn't the one it lists
    fs.cpSync(path.join(app, 'signed', '9.9.1'), kept, { recursive: true });
    await refused(/9\.9\.0 isn't listed in the signed SHA256SUMS kept beside it/);
    // none kept: a version from before releases were signed (or from main)
    fs.rmSync(kept, { recursive: true });
    await refused(/9\.9\.0 wasn't installed from a signed release/);
    fs.cpSync(saved, kept, { recursive: true });
    assert.equal((await cli(['update', '--rollback'], env)).code, 0, 'and with it back, back it goes');
  });

  test('OBYSPHERE_TEST_RELEASE_KEYS counts only with OBYSPHERE_TEST=1 and a download server on this machine', async () => {
    const h = tmp('override');
    const app = path.join(h, 'app');
    // two versions, 9.9.0 signed by other keys (it came in under them as test keys)
    const other = makeReleaseKeys();
    const otherEnv = { ...ghEnv(), OBYSPHERE_TEST_RELEASE_KEYS: other.public };
    for (const v of ['9.9.0', '9.9.1']) {
      gh.release = release(v, apps[v], { keys: other.private });
      assert.equal((await cli(['update'], envFor(h, otherEnv))).code, 0);
    }
    // a rollback needs no download: without the server variables, the pinned keys check it, whatever the variable says
    const pinned = await cli(['update', '--rollback'], envFor(h, { OBYSPHERE_TEST: '1', OBYSPHERE_TEST_RELEASE_KEYS: other.public }));
    assert.equal(pinned.code, 1, pinned.out);
    assert.match(pinned.stderr, /9\.9\.0 was installed from a release whose ML-DSA-87 signature doesn't verify under this version's release keys/);
    // nor without OBYSPHERE_TEST: then the server variables are refused outright
    const noTest = await cli(['update', '--rollback'], envFor(h, { ...otherEnv, OBYSPHERE_TEST: undefined }));
    assert.equal(noTest.code, 1);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.1');
    // with both, the test keys
    assert.equal((await cli(['update', '--rollback'], envFor(h, otherEnv))).code, 0);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.0');
    // and the source says so: one place reads it, under both conditions
    const reads = read('obysphere.mjs').split('\n').filter((l) => /process\.env\.OBYSPHERE_TEST_RELEASE_KEYS/.test(l));
    assert.equal(reads.length, 1, 'read on one line');
    assert.match(reads[0], /= TEST && TEST_SERVER && process\.env\.OBYSPHERE_TEST_RELEASE_KEYS \? process\.env\.OBYSPHERE_TEST_RELEASE_KEYS : RELEASE_KEYS;$/);
  });

  test('--channel is gone, and a copy installed from main is told how to get back to a signed release', async () => {
    const h = tmp('main');
    const app = path.join(h, 'app');
    const env = envFor(h, ghEnv());
    for (const v of ['9.9.0', '9.9.1']) {
      gh.release = release(v, apps[v]);
      assert.equal((await cli(['update'], env)).code, 0);
    }
    for (const args of [['update', '--channel', 'main'], ['update', '--channel', 'stable'], ['update', '--channel=main']]) {
      gh.requests.length = 0;
      const r = await cli(args, env);
      assert.equal(r.code, 1, r.out);
      assert.match(r.stderr, /obysphere update has no --channel any more: it installs signed releases only\. To run the code on main, use a git checkout/);
      assert.deepEqual(gh.requests, [], 'nothing asked for');
    }
    assert.doesNotMatch((await cli(['help'], env)).stdout, /--channel stable|--channel main|stable\|main/);
    // install.json from a copy installed from main (before #275): update and --check refuse, plainly, and download nothing
    fs.writeFileSync(path.join(app, 'install.json'), JSON.stringify({ channel: 'main', version: '9.9.1+main.abcdef12' }));
    gh.release = release('9.9.2', apps['9.9.2']);
    for (const args of [['update'], ['update', '--check'], ['update', '--allow-downgrade']]) {
      gh.requests.length = 0;
      const r = await cli(args, env);
      assert.equal(r.code, 1, r.out);
      assert.match(r.stderr, /This copy was installed from main, which isn't a signed release, and obysphere update installs signed releases only \(main is no longer an update channel: run main from a git checkout\)\. Nothing was changed\./);
      assert.match(r.stderr, /curl -fsSL https:\/\/raw\.githubusercontent\.com\/obi-ai-bot\/oby-sphere\/main\/install\.sh \| sh/);
      assert.deepEqual(gh.requests, [], `${args.join(' ')}: nothing asked for`);
    }
    // any channel but stable is refused the same way
    fs.writeFileSync(path.join(app, 'install.json'), JSON.stringify({ channel: 'beta' }));
    assert.match((await cli(['update'], env)).stderr, /installed from the channel "beta", which isn't a signed release/);
    fs.writeFileSync(path.join(app, 'install.json'), JSON.stringify({ channel: 'main', version: '9.9.1+main.abcdef12' }));
    // version and doctor say so (run from the installed copy, as the shim runs it)
    const installed = path.join(app, 'current', 'obysphere.mjs');
    const ver = await run(process.execPath, ['--preserve-symlinks-main', installed, 'version'], env);
    assert.match(ver.stdout, /\(installed from main, not a signed release, current: 9\.9\.1\)/);
    const doc = await run(process.execPath, ['--preserve-symlinks-main', installed, 'doctor'], env);
    assert.match(doc.stdout, /✗ installed from main, not a signed release: obysphere update installs signed releases only/);
    // --rollback to a signed version is still a way out, and says it's on releases again
    const back = await cli(['update', '--rollback'], env);
    assert.equal(back.code, 0, back.out);
    assert.equal(readJson(path.join(app, 'install.json')).channel, 'stable');
    assert.equal(readJson(path.join(app, 'install.json')).version, '9.9.0');
    const up = await cli(['update'], env);
    assert.equal(up.code, 0, up.out);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.2');
  });
});

describe('install.sh takes signed releases only, checked with the node it requires', { skip: WIN && 'sh' }, () => {
  let gh, work, apps;
  before(async () => {
    gh = await startFakeGitHub();
    closers.push(() => gh.close());
    work = tmp('sh-builds');
    apps = Object.fromEntries(['9.9.1', '9.9.2'].map((v) => [v, buildApp(work, v)]));
  });
  const shEnv = (h, extra = {}) => ({ PATH: `${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: h, TMPDIR: os.tmpdir(), SHELL: '/bin/zsh', LANG: 'C', OBYSPHERE_SERVICE_DRYRUN: '1', OBYSPHERE_SERVICE_DIR: path.join(h, 'services'), OBYSPHERE_TEST: '1', OBYSPHERE_RELEASES_API: gh.api, OBYSPHERE_DOWNLOAD_BASE: gh.download, ...TEST_RELEASE_ENV, ...extra });
  const sh = (args, env) => run('sh', [INSTALL, ...args], env);
  const appOf = (h) => path.join(h, '.local', 'share', 'obysphere');

  test('a signed release installs, with what it was checked against kept beside it, and obysphere --rollback can check it', async () => {
    gh.release = release('9.9.1', apps['9.9.1']);
    const h = tmp('sh-good');
    const r = await sh([], shEnv(h));
    assert.equal(r.code, 0, r.out);
    assert.match(r.stdout, /✓ its SHA256SUMS is signed by the Obysphere's release keys \(ML-DSA-87 and SLH-DSA-SHAKE-256s\)/);
    assert.match(r.stdout, /✓ it matches the release's SHA256SUMS/);
    const app = appOf(h);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.1');
    assert.deepEqual(readJson(path.join(app, 'install.json')), { channel: 'stable', version: '9.9.1' });
    assert.deepEqual(fs.readdirSync(path.join(app, 'signed', '9.9.1')).sort(), ['SHA256SUMS', ...Object.values(SIG_FILES)].sort());
    // the installed CLI takes it from there, and goes back to what install.sh installed
    gh.release = release('9.9.2', apps['9.9.2']);
    const shim = path.join(h, '.local', 'bin', 'obysphere');
    assert.equal((await run('sh', [shim, 'update'], shEnv(h, { OBYSPHERE_NO_UPDATE_CHECK: '1' }))).code, 0);
    const back = await run('sh', [shim, 'update', '--rollback'], shEnv(h));
    assert.equal(back.code, 0, back.out);
    assert.equal(linkOf(path.join(app, 'current')), '9.9.1');
  });

  test('refused, with nothing installed and the tarball never asked for: a tampered SHA256SUMS, a missing signature, one bad half, the wrong keys', async () => {
    const cases = {
      'a tampered SHA256SUMS': [{ sums: Buffer.from(`${sha256(Buffer.from('evil'))}  obysphere-9.9.1.tar.gz\n`) }, /isn't signed by the Obysphere's release keys \(its ML-DSA-87 signature doesn't verify\)/],
      'no ML-DSA-87 signature': [{ unsigned: ['ml-dsa-87'] }, /couldn't download the release's SHA256SUMS\.ml-dsa-87\.sig, so it can't be checked: install\.sh installs signed releases only/],
      'no SLH-DSA-SHAKE-256s signature': [{ unsigned: ['slh-dsa-shake-256s'] }, /couldn't download the release's SHA256SUMS\.slh-dsa-shake-256s\.sig/],
      'a bad ML-DSA-87 half': [{ badSig: ['ml-dsa-87'] }, /its ML-DSA-87 signature doesn't verify/],
      'a bad SLH-DSA-SHAKE-256s half': [{ badSig: ['slh-dsa-shake-256s'] }, /its SLH-DSA-SHAKE-256s signature doesn't verify/],
      'the wrong keys': [{ keys: makeReleaseKeys().private }, /its ML-DSA-87 signature doesn't verify/],
      'a signed SHA256SUMS without the tarball': [{ noLine: true }, /the release's signed SHA256SUMS has no line for obysphere-9\.9\.1\.tar\.gz/],
    };
    for (const [what, [opts, re]] of Object.entries(cases)) {
      gh.release = release('9.9.1', apps['9.9.1'], opts);
      gh.requests.length = 0;
      const h = tmp('sh-bad');
      const r = await sh([], shEnv(h));
      assert.equal(r.code, 1, `${what}: ${r.out}`);
      assert.match(r.stderr, re, what);
      assert.match(r.stderr, /Nothing was installed/, what);
      assert.ok(!gh.requests.some((p) => p.endsWith('.tar.gz')), `${what}: ${gh.requests.join(' ')}`);
      assert.ok(!fs.existsSync(path.join(h, '.local')), `${what}: nothing installed, not even a folder`);
    }
  });

  test('the keys come from its own line, never from the test variable without OBYSPHERE_TEST; --channel is gone', async () => {
    // signed by other keys, offered as the test keys: without OBYSPHERE_TEST the server variables are
    // refused, so the release never meets them
    const other = makeReleaseKeys();
    gh.release = release('9.9.1', apps['9.9.1'], { keys: other.private });
    const h = tmp('sh-override');
    const noTest = await sh([], shEnv(h, { OBYSPHERE_TEST: undefined, OBYSPHERE_TEST_RELEASE_KEYS: other.public }));
    assert.equal(noTest.code, 1);
    assert.match(noTest.stderr, /for tests only/);
    // with OBYSPHERE_TEST, the test keys; without the variable, the pinned ones (here: refused)
    assert.equal((await sh([], shEnv(tmp('sh-override-ok'), { OBYSPHERE_TEST_RELEASE_KEYS: other.public }))).code, 0);
    const pinned = await sh([], shEnv(tmp('sh-override-pinned'), { OBYSPHERE_TEST_RELEASE_KEYS: undefined }));
    if (PIN_SH.exec(read('install.sh'))[1] !== other.public) assert.match(pinned.stderr, /its ML-DSA-87 signature doesn't verify/);
    // it reads the variable inside the test branch only
    const src = read('install.sh');
    const branch = src.slice(src.indexOf('if [ -n "${OBYSPHERE_RELEASES_API:-}${OBYSPHERE_DOWNLOAD_BASE:-}" ]; then'), src.indexOf('\nelse\n  testing=0'));
    assert.match(branch, /case "\$\{OBYSPHERE_TEST:-\}" in[\s\S]*RELEASE_KEYS="\$OBYSPHERE_TEST_RELEASE_KEYS"/);
    assert.equal(src.match(/RELEASE_KEYS="\$OBYSPHERE_TEST_RELEASE_KEYS"/g).length, 1);
    for (const args of [['--channel', 'main'], ['--channel', 'stable'], ['--channel=main']]) {
      const r = await sh(args, shEnv(tmp('sh-channel')));
      assert.equal(r.code, 1);
      assert.match(r.stderr, /install\.sh has no --channel any more: it installs signed releases only/);
    }
    assert.doesNotMatch((await sh(['--help'], shEnv(tmp('sh-help')))).stdout, /--channel|main/);
  });

  test("install.sh's check and obysphere's agree, case by case", async () => {
    // install.sh's node check, run alone on a folder, against obysphere's answer for the same files
    const src = read('install.sh');
    const js = /verify_js='([\s\S]*?)'\n/.exec(src)[1];
    const check = (dir, keys = TEST_RELEASE_PUBLIC) => spawnSync(process.execPath, ['-e', js, '--', dir], { env: { PATH: process.env.PATH, OBYSPHERE_PINNED_RELEASE_KEYS: keys }, encoding: 'utf8' });
    const dir = tmp('agree');
    const sums = Buffer.from(`${'a'.repeat(64)}  obysphere-1.0.0.tar.gz\n`);
    const put = (s, sigs) => {
      fs.writeFileSync(path.join(dir, 'SHA256SUMS'), s);
      for (const alg of ALGS) {
        fs.rmSync(path.join(dir, SIG_FILES[alg]), { force: true });
        if (sigs[alg]) fs.writeFileSync(path.join(dir, SIG_FILES[alg]), sigs[alg]);
      }
    };
    const good = Object.fromEntries(ALGS.map((a) => [a, signSums(sums, a)]));
    put(sums, good);
    assert.deepEqual([check(dir).status, check(dir).stdout], [0, '']);
    put(Buffer.from(sums.toString().replace('a', 'b')), good);
    assert.deepEqual([check(dir).status, check(dir).stdout], [1, 'ML-DSA-87']);
    for (const alg of ALGS) {
      put(sums, { ...good, [alg]: null });
      assert.deepEqual([check(dir).status, check(dir).stdout], [1, NAMES[alg]], `no ${alg}`);
      const bad = Buffer.from(good[alg]);
      bad[5] ^= 1;
      put(sums, { ...good, [alg]: bad });
      assert.deepEqual([check(dir).status, check(dir).stdout], [1, NAMES[alg]], `bad ${alg}`);
      put(sums, { ...good, [alg]: Buffer.concat([good[alg], Buffer.from([0])]) });
      assert.deepEqual([check(dir).status, check(dir).stdout], [1, NAMES[alg]], `${alg} a byte too long`);
    }
    put(sums, good);
    assert.equal(check(dir, makeReleaseKeys().public).stdout, 'ML-DSA-87', 'the wrong keys');
    assert.equal(check(dir, 'not json').stdout, 'ML-DSA-87', 'no keys');
    assert.equal(check(dir, JSON.stringify({ 'ml-dsa-87': JSON.parse(TEST_RELEASE_PUBLIC)['ml-dsa-87'] })).stdout, 'SLH-DSA-SHAKE-256s', 'half the keys');
  });
});

// ================================================================ the Release workflow

describe('the Release workflow signs after the image is pushed, with keys only its keys and sign jobs see', () => {
  const wf = parseYaml(read('.github/workflows/release.yml'));
  const text = read('.github/workflows/release.yml');
  const SECRET_REF = '${{ secrets.OBYSPHERE_RELEASE_KEYS }}';

  test('tests, then the keys checked, then the image, then SHA256SUMS signed, then the release', () => {
    assert.deepEqual(Object.keys(wf.jobs), ['test', 'keys', 'image', 'sign', 'release']);
    assert.equal(wf.jobs.keys.needs, 'test');
    assert.equal(wf.jobs.image.needs, 'keys', 'a release whose keys are wrong publishes no image');
    assert.equal(wf.jobs.sign.needs, 'image', "the image's digest is known only once it's pushed");
    assert.equal(wf.jobs.release.needs, 'sign');
    assert.deepEqual(wf.jobs.image.outputs, { digest: '${{ steps.push.outputs.digest }}' });
    assert.equal(wf.jobs.image.steps.find((s) => s.id === 'push')?.with?.push, true, 'the digest of the push itself');
    for (const j of Object.values(wf.jobs)) for (const s of j.steps.filter((x) => x.uses)) assert.match(s.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${s.uses} is pinned to a commit`);
  });

  test('the secret: in the keys and sign jobs only, in the one step of each that uses it, never in a command line; those jobs only read', () => {
    assert.equal(text.split(SECRET_REF).length - 1, 2, 'named twice: the check and the signing');
    for (const [name, job] of Object.entries(wf.jobs)) {
      const steps = job.steps.filter((s) => JSON.stringify(s).includes('secrets.OBYSPHERE_RELEASE_KEYS'));
      assert.ok(!JSON.stringify(job.env || {}).includes('secrets.'), `${name}: no secret for the whole job`);
      if (name === 'keys' || name === 'sign') {
        assert.equal(steps.length, 1, name);
        assert.deepEqual(steps[0].env, { OBYSPHERE_RELEASE_KEYS: SECRET_REF }, `${name}: as the variable the script reads`);
        assert.ok(!steps[0].run.includes('${{'), `${name}: nothing of the event in the script`);
        assert.match(steps[0].run, /^node scripts\/sign-release\.mjs (check|sign release)$/);
        assert.deepEqual(job.permissions, { contents: 'read' }, `${name} can only read`);
        assert.equal(job.environment, 'release', `${name} runs in the release environment, where the secret can be kept and held to tags`);
      } else assert.equal(steps.length, 0, `${name} never sees the secret`);
    }
    assert.equal(wf.jobs.keys.steps.at(-1).run, 'node scripts/sign-release.mjs check');
  });

  test('the release job writes the release and runs nothing of the repository: no checkout, no node, no npm', () => {
    const job = wf.jobs.release;
    assert.deepEqual(job.permissions, { contents: 'write' });
    assert.ok(!job.steps.some((s) => /actions\/checkout/.test(s.uses || '')), 'no checkout');
    const runs = job.steps.map((s) => s.run || '').join('\n');
    assert.doesNotMatch(runs, /\bnode\b|\bnpm\b|scripts\/|docker/);
    assert.ok(job.steps.some((s) => /^actions\/download-artifact@/.test(s.uses || '') && s.with.name === 'release'));
    const upload = wf.jobs.sign.steps.find((s) => /^actions\/upload-artifact@/.test(s.uses || ''));
    assert.deepEqual([upload.with.name, upload.with.path, upload.with['if-no-files-found']], ['release', 'release/', 'error']);
  });

  // the sign job's two steps, as GitHub runs them, on a temp repository holding the app at its tag,
  // with keys made here and pinned there; then the release job's check and its gh, and last
  // install.sh and obysphere update installing what came out
  test('end to end, on this machine: SHA256SUMS with the tarball and the digest, signed; checked by the release job; installed by install.sh and obysphere update', { skip: WIN && 'bash' }, async () => {
    const keys = makeReleaseKeys();
    const version = '9.9.7';
    const repo = tmp('wf-repo');
    const git = (...args) => {
      const r = spawnSync('git', ['-c', 'user.name=Alice Test', '-c', 'user.email=alice@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1' } });
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const tracked = ['obysphere.mjs', 'rep.mjs', 'server.mjs', 'install.sh', 'public/index.html', 'public/favicon.svg', 'scripts/sign-release.mjs', 'test/fixtures/release-test-keys.mjs'];
    for (const f of tracked) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, f), path.join(repo, f));
    }
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ ...JSON.parse(read('package.json')), version }, null, 2) + '\n');
    const swap = (f, re, line) => fs.writeFileSync(path.join(repo, f), fs.readFileSync(path.join(repo, f), 'utf8').replace(re, () => line));
    swap('obysphere.mjs', PIN_JS, `const RELEASE_KEYS = '${keys.public}';`);
    swap('install.sh', PIN_SH, `RELEASE_KEYS='${keys.public}'`);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'the release');
    const sha = git('rev-parse', 'HEAD');
    const digest = `sha256:${'d1'.repeat(32)}`;
    const ghEnvs = { GITHUB_REF_NAME: `v${version}`, GITHUB_SHA: sha, GITHUB_REPOSITORY: 'Obi-AI-Bot/Oby-Sphere' };
    const bash = (script, env, cwd = repo) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd, env: { PATH: `${NODE_DIR}${path.delimiter}${process.env.PATH}`, HOME: repo, ...ghEnvs, ...env }, encoding: 'utf8' });
    const [build, signStep] = wf.jobs.sign.steps.filter((s) => s.run);
    assert.match(build.name, /tarball and SHA256SUMS/);
    // a digest that isn't one is refused before anything is built
    for (const bad of ['', 'sha256:abc', `sha512:${'d1'.repeat(32)}`, `sha256:${'D1'.repeat(32)}`, `sha256:${'d1'.repeat(32)}\n${'0'.repeat(64)}  obysphere-${version}.tar.gz`]) {
      const r = bash(build.run, { DIGEST: bad });
      assert.equal(r.status, 1, JSON.stringify(bad));
      assert.match(r.stderr, /gave no digest/);
      assert.ok(!fs.existsSync(path.join(repo, 'release')));
    }
    const b = bash(build.run, { DIGEST: digest });
    assert.equal(b.status, 0, b.stderr);
    const out = path.join(repo, 'release');
    const tarball = fs.readFileSync(path.join(out, `obysphere-${version}.tar.gz`));
    assert.equal(fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8'), `${sha256(tarball)}  obysphere-${version}.tar.gz\n${'d1'.repeat(32)}  ghcr.io/obi-ai-bot/oby-sphere:${version}\n`, "the tarball, and the image as docker pulls it by digest");
    // signed, with the secret as the step's variable
    const s = bash(signStep.run, { OBYSPHERE_RELEASE_KEYS: keys.private });
    assert.equal(s.status, 0, s.stderr);
    for (const f of secretForms(keys.private)) assert.ok(!(s.stdout + s.stderr).includes(f));
    assert.deepEqual(fs.readdirSync(out).sort(), [`obysphere-${version}.tar.gz`, 'SHA256SUMS', ...Object.values(SIG_FILES)].sort());
    // the release job: its check passes, and gh is given all four files
    const [check, create] = wf.jobs.release.steps.filter((x) => x.run);
    assert.equal(bash(check.run, {}, out).status, 0);
    const fakeBin = tmp('wf-gh');
    fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${path.join(fakeBin, 'args')}'\n`, { mode: 0o755 });
    const g = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', create.run], { cwd: out, env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, ...ghEnvs, GH_TOKEN: 'x' }, encoding: 'utf8' });
    assert.equal(g.status, 0, g.stderr);
    assert.deepEqual(fs.readFileSync(path.join(fakeBin, 'args'), 'utf8').trim().split('\n').slice(0, 7), ['release', 'create', `v${version}`, `obysphere-${version}.tar.gz`, 'SHA256SUMS', 'SHA256SUMS.ml-dsa-87.sig', 'SHA256SUMS.slh-dsa-shake-256s.sig']);
    // a tarball that isn't the signed one fails the release job's check
    const swapped = tmp('wf-swapped');
    fs.cpSync(out, swapped, { recursive: true });
    fs.appendFileSync(path.join(swapped, `obysphere-${version}.tar.gz`), 'x');
    assert.notEqual(bash(check.run, {}, swapped).status, 0);
    // served as GitHub would: install.sh and obysphere update, each checking against the keys this release pins
    const gh = await startFakeGitHub();
    closers.push(() => gh.close());
    gh.release = { tag: `v${version}`, assets: Object.fromEntries(fs.readdirSync(out).map((f) => [f, fs.readFileSync(path.join(out, f))])) };
    const h = tmp('wf-install');
    const sh = await run('sh', [INSTALL], { PATH: `${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: h, TMPDIR: os.tmpdir(), SHELL: '/bin/zsh', OBYSPHERE_SERVICE_DRYRUN: '1', OBYSPHERE_SERVICE_DIR: path.join(h, 'services'), OBYSPHERE_TEST: '1', OBYSPHERE_RELEASES_API: gh.api, OBYSPHERE_DOWNLOAD_BASE: gh.download, OBYSPHERE_TEST_RELEASE_KEYS: keys.public });
    assert.equal(sh.code, 0, sh.out);
    assert.equal(linkOf(path.join(h, '.local', 'share', 'obysphere', 'current')), version);
    const h2 = tmp('wf-update');
    const up = await cli(['update'], envFor(h2, { OBYSPHERE_TEST: '1', OBYSPHERE_RELEASES_API: gh.api, OBYSPHERE_DOWNLOAD_BASE: gh.download, OBYSPHERE_TEST_RELEASE_KEYS: keys.public }));
    assert.equal(up.code, 0, up.out);
    assert.equal(linkOf(path.join(h2, 'app', 'current')), version);
    // and the installed copy pins the keys it was signed with: the next release, signed the same way, verifies under its own line
    assert.equal(PIN_JS.exec(fs.readFileSync(path.join(h2, 'app', version, 'obysphere.mjs'), 'utf8'))[1], keys.public);
  });
});

// ================================================================ the docs

test('no doc offers --channel main any more, and each says releases are signed', () => {
  const docs = ['README.md', 'SECURITY.md', 'docs/DEPLOY.md', 'docs/POST-QUANTUM.md', 'CONTRIBUTING.md', 'API.md', 'plugins/obysphere/README.md', ...fs.readdirSync(path.join(ROOT, 'plugins/obysphere/skills')).map((d) => `plugins/obysphere/skills/${d}/SKILL.md`)];
  for (const f of docs) assert.doesNotMatch(read(f), /--channel (main|stable)|--channel stable\|main|channel main/, f);
  const signed = /^- \*\*Signed releases \(#275\)\.\*\* (.+)$/m.exec(read('SECURITY.md'))?.[1];
  assert.ok(signed, 'SECURITY.md has a bullet of its own for signed releases');
  for (const w of ['ML-DSA-87', 'SLH-DSA-SHAKE-256s', 'SHA256SUMS', 'obysphere/release/v1', '--rollback', 'digest']) assert.ok(signed.includes(w), `its bullet says nothing of ${w}`);
  assert.doesNotMatch(read('SECURITY.md'), /Releases aren't signed/);
  assert.match(read('docs/POST-QUANTUM.md'), /## Signed releases \(#275\)/);
  assert.match(read('docs/DEPLOY.md'), /obysphere update \[--check\] \[--rollback\] \[--allow-downgrade\]/);
});

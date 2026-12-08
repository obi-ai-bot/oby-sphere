// The key exchange of a member's connection to its Sphere (#279): a representative reads the TLS
// group of its connection (getEphemeralKeyInfo, from a connection of its own that sends nothing),
// obysphere status, doctor and the console show it, the representative warns once per run when it
// isn't a post-quantum hybrid, and a setting, a flag or an environment variable refuses a classical
// one, with nothing sent. The relay logs the group of its Upstash connection when it starts, never
// the token. All of it against a TLS front on this machine (test/tls-helpers.mjs), with a
// certificate made here, offering a classical group (X25519) or the hybrid (X25519MLKEM768): no
// outside network. A Sphere on this machine is never probed; OBYSPHERE_TEST_TLS_LOOPBACK=1 lets
// these tests probe one. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { fnSource } from './accessibility-helpers.mjs';
import { relay, stopAll, tempDir, until, freePort, KEY } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { selfSigned, caFile, tlsFront, hybridOffered } from './tls-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REP = path.join(ROOT, 'rep.mjs');
const CLI = path.join(ROOT, 'obysphere.mjs');
const HYBRID = hybridOffered();
const noHybrid = !HYBRID && "this Node's OpenSSL doesn't offer X25519MLKEM768";
const CLASSICAL_WARNING = /classical key exchange \(X25519\)/g;

describe('the key exchange of the connection to a Sphere (#279)', () => {
  const procs = new Set();
  let T, R, front, ca, home, env, pair;
  const run = (bin, args, extra = {}) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [bin, ...args], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', (d) => (stdout += d));
      p.stderr.on('data', (d) => (stderr += d));
      const t = setTimeout(() => p.kill(), 60000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ code, stdout, stderr, out: stdout + stderr });
      });
    });
  const rep = (args, extra) => run(REP, args, extra);
  const cli = (args, extra) => run(CLI, args, extra);
  const settingsFile = () => path.join(home, 'alice', 'settings.json');
  let joined; // the settings as join wrote them
  const setSettings = (more) => fs.writeFileSync(settingsFile(), JSON.stringify({ ...joined, ...more }, null, 2), { mode: 0o600 });
  const sphereOf = () => JSON.parse(fs.readFileSync(path.join(home, 'alice', 'profile.json'), 'utf8')).sphere;
  // connections that finished TLS and sent nothing on: the probes
  const probes = () => front.stats.handshakes - front.stats.forwarded;

  before(async () => {
    T = tempDir('transport');
    pair = selfSigned();
    const { key, cert } = pair;
    ca = caFile(T.dir, cert);
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'data') }, { tmp: T.dir, procs });
    front = await tlsFront({ target: R.port, key, cert, ecdhCurve: 'X25519' });
    home = path.join(T.dir, 'profiles');
    fs.mkdirSync(path.join(T.dir, 'work'), { recursive: true });
    fs.mkdirSync(path.join(T.dir, 'home'), { recursive: true });
    env = {
      PATH: process.env.PATH,
      HOME: path.join(T.dir, 'home'),
      TMPDIR: T.dir,
      LANG: 'C',
      OBYSPHERE_HOME: home,
      OBYSPHERE_APP_HOME: path.join(T.dir, 'app'),
      OBYSPHERE_NOTIFY_LOG: path.join(T.dir, 'notify.log'),
      OBYSPHERE_NO_UPDATE_CHECK: '1',
      OBYSPHERE_SERVICE_DRYRUN: '1',
      OBYSPHERE_SERVICE_DIR: path.join(T.dir, 'services'),
      OBYSPHERE_CHROME: '0',
      NODE_EXTRA_CA_CERTS: ca,
      OBYSPHERE_TEST_TLS_LOOPBACK: '1',
    };
    const j = await rep(['join', `https://localhost:${front.port}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', path.join(T.dir, 'work')]);
    assert.equal(j.code, 0, j.out);
    assert.equal(sphereOf(), `https://localhost:${front.port}`);
    assert.equal((await rep(['settings', '--profile', 'alice'])).code, 0); // written at its first read
    joined = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  });
  after(async () => {
    await stopAll(procs);
    await front?.close();
    T?.remove();
  });

  test('obysphere status and doctor show the group: classical, then the hybrid', async () => {
    front.use('X25519');
    let s = JSON.parse((await cli(['status', '--json'])).stdout).profiles[0];
    assert.equal(s.relay.reachable, true, JSON.stringify(s));
    assert.deepEqual(s.relay.transport, { group: 'X25519', hybrid: false });
    assert.equal(s.requireHybrid, false);
    assert.match((await cli(['status'])).stdout, /reachable[^\n]*X25519 \(classical key exchange\)/);
    assert.match((await cli(['doctor'])).stdout, /classical key exchange with the Sphere \(X25519\), not post-quantum/);

    if (!HYBRID) return;
    front.use('X25519MLKEM768');
    s = JSON.parse((await cli(['status', '--json'])).stdout).profiles[0];
    assert.deepEqual(s.relay.transport, { group: 'X25519MLKEM768', hybrid: true });
    assert.match((await cli(['status'])).stdout, /reachable[^\n]*X25519MLKEM768 \(post-quantum\)/);
    assert.match((await cli(['doctor'])).stdout, /post-quantum key exchange with the Sphere \(X25519MLKEM768\)/);
    front.use('X25519');
  });

  test('a Sphere on this machine is never probed', async () => {
    const before = probes();
    const s = JSON.parse((await cli(['status', '--json'], { OBYSPHERE_TEST_TLS_LOOPBACK: '' })).stdout).profiles[0];
    assert.equal(s.relay.reachable, true);
    assert.equal(s.relay.transport, null);
    assert.equal(probes(), before, 'no connection that sent nothing');
  });

  test('the representative warns once per run when the group is classical, and probes again when it reconnects', async () => {
    front.use('X25519');
    const port = await freePort();
    const ui = spawn(process.execPath, [REP, 'ui', '--serve', '--profile', 'alice', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.add(ui);
    let out = '';
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    try {
      assert.ok(await until(() => /is online/.test(out), 20000), out);
      assert.equal((out.match(CLASSICAL_WARNING) || []).length, 1, out);
      assert.match(out, /docs\/DEPLOY\.md/);
      // the console shows what its Oby recorded
      const uiBase = `http://127.0.0.1:${port}`;
      const me = await (await fetch(`${uiBase}/local/me`, { headers: consoleAuth(path.join(home, 'alice'), uiBase) })).json();
      assert.deepEqual(me.transport, { group: 'X25519', hybrid: false, required: false });
      // every connection dropped: it reconnects, reads the group again, and doesn't warn again
      const had = probes();
      front.drop();
      assert.ok(await until(() => /reconnected/.test(out), 20000), out);
      assert.ok(await until(() => probes() > had, 5000), `probed again after the reconnect (${probes()} probes, ${had} before)`);
      assert.equal((out.match(CLASSICAL_WARNING) || []).length, 1, out);
    } finally {
      ui.kill();
      await new Promise((r) => (ui.exitCode !== null ? r() : ui.once('exit', r)));
      procs.delete(ui);
    }
  });

  test('no warning on the hybrid', { skip: noHybrid }, async () => {
    front.use('X25519MLKEM768');
    const ui = spawn(process.execPath, [REP, 'serve', '--profile', 'alice'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.add(ui);
    let out = '';
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    try {
      assert.ok(await until(() => /is online/.test(out), 20000), out);
      assert.doesNotMatch(out, /classical key exchange/);
    } finally {
      ui.kill();
      await new Promise((r) => (ui.exitCode !== null ? r() : ui.once('exit', r)));
      procs.delete(ui);
      front.use('X25519');
    }
  });

  test('required by the settings, a flag or the environment: a classical connection is refused, plainly, and nothing reaches the Sphere', async () => {
    front.use('X25519');
    // not required: it works on a classical connection
    let r = await rep(['agents', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    const refused = /classical key exchange \(X25519\), and (this profile's settings \(connection\.requireHybrid\)|--require-hybrid|OBYSPHERE_REQUIRE_HYBRID) requires? a post-quantum one[^\n]*nothing was sent/;
    for (const [what, args, extra, settings] of [
      ['settings', [], {}, { connection: { requireHybrid: true } }],
      ['flag', ['--require-hybrid'], {}, null],
      ['environment', [], { OBYSPHERE_REQUIRE_HYBRID: '1' }, null],
    ]) {
      setSettings(settings || {});
      const sent = front.stats.forwarded;
      r = await rep(['agents', '--profile', 'alice', ...args], extra);
      assert.notEqual(r.code, 0, `${what}: ${r.out}`);
      assert.match(r.stderr, refused, `${what}: ${r.out}`);
      assert.equal(front.stats.forwarded, sent, `${what}: nothing reached the Sphere`);
    }
    // a settings file that doesn't pass still requires it
    setSettings({ connection: { requireHybrid: true }, machine: { folders: [] } });
    r = await rep(['agents', '--profile', 'alice']);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.stderr, refused);
    // status says so, and doesn't send the token over it
    setSettings({ connection: { requireHybrid: true } });
    const s = JSON.parse((await cli(['status', '--json'])).stdout).profiles[0];
    assert.equal(s.requireHybrid, true);
    assert.match((await cli(['status'])).stdout, /X25519 \(classical key exchange\)[^\n]*requires post-quantum/);
    assert.match((await cli(['doctor'])).stdout, /requires post-quantum/);

    if (HYBRID) {
      front.use('X25519MLKEM768');
      r = await rep(['agents', '--profile', 'alice']);
      assert.equal(r.code, 0, r.out);
      front.use('X25519');
    }
    setSettings({});
  });

  // #258: the read is a connection of its own; whoever can choose each connection's group shows it
  // the hybrid, and fetch's own connection a classical one. Required, that one is refused too
  test("required, a front that gives the read the hybrid and fetch's own connection a classical group is refused on fetch's connection, and the token isn't sent", { skip: noHybrid }, async () => {
    setSettings({ connection: { requireHybrid: true } });
    const probedThenClassical = () => {
      front.use('X25519MLKEM768');
      front.after = () => front.use('X25519');
    };
    try {
      probedThenClassical();
      const sent = front.stats.forwarded;
      const r = await rep(['agents', '--profile', 'alice']);
      assert.notEqual(r.code, 0, r.out);
      assert.match(r.stderr, /classical key exchange \(X25519\), and this profile's settings \(connection\.requireHybrid\) require a post-quantum one: nothing was sent/, r.out);
      assert.equal(front.stats.forwarded, sent, 'nothing reached the Sphere');
      // status asks /healthz, which takes no token, and doesn't ask /api/info (sealing, the store) with it
      probedThenClassical();
      const s = JSON.parse((await cli(['status', '--json'])).stdout).profiles[0];
      assert.deepEqual(s.relay.transport, { group: 'X25519MLKEM768', hybrid: true }, 'the read saw the hybrid');
      assert.equal(s.relay.sealed, null, "the token's question wasn't sent");
      // and the hybrid all the way through works
      front.after = null;
      front.use('X25519MLKEM768');
      assert.equal((await rep(['agents', '--profile', 'alice'])).code, 0);
      assert.equal(typeof JSON.parse((await cli(['status', '--json'])).stdout).profiles[0].relay.sealed, 'boolean');
    } finally {
      front.after = null;
      front.use('X25519');
      setSettings({});
    }
  });

  test('a finite-field group, which has no name, is shown and taken as classical', async () => {
    front.use('ffdhe2048');
    try {
      const s = JSON.parse((await cli(['status', '--json'])).stdout).profiles[0];
      assert.deepEqual(s.relay.transport, { group: 'DH-2048', hybrid: false });
      const r = await rep(['agents', '--profile', 'alice', '--require-hybrid']);
      assert.notEqual(r.code, 0, r.out);
      assert.match(r.stderr, /classical key exchange \(DH-2048\)/);
    } finally {
      front.use('X25519');
    }
  });

  test('required, a key exchange that could not be read is refused, and read again at the next request', { skip: noHybrid }, async () => {
    front.use('brainpoolP256r1'); // a group this Node never offers: the handshake fails
    const port = await freePort();
    const ui = spawn(process.execPath, [REP, 'ui', '--profile', 'alice', '--port', String(port), '--require-hybrid'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.add(ui);
    let out = '';
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    const uiBase = `http://127.0.0.1:${port}`;
    const agents = async () => {
      const r = await fetch(`${uiBase}/api/agents`, { headers: consoleAuth(path.join(home, 'alice'), uiBase) });
      return { status: r.status, ...(await r.json().catch(() => ({}))) };
    };
    try {
      assert.ok(await until(async () => (await fetch(`${uiBase}/favicon.svg`).catch(() => null))?.ok, 20000), out);
      const sent = front.stats.forwarded;
      let r = await agents();
      assert.equal(r.status, 502, JSON.stringify(r));
      assert.match(r.error, /Couldn't read the key exchange[^\n]*--require-hybrid requires a post-quantum one: nothing was sent/);
      assert.equal(front.stats.forwarded, sent, 'nothing reached the Sphere');
      front.use('X25519MLKEM768');
      r = await agents();
      assert.equal(r.status, 200, JSON.stringify(r));
      assert.ok(Array.isArray(r.agents));
    } finally {
      ui.kill();
      await new Promise((res) => (ui.exitCode !== null ? res() : ui.once('exit', res)));
      procs.delete(ui);
      front.use('X25519');
    }
  });

  test("the setting is checked as the rest: true or false, and nothing else in connection", async () => {
    setSettings({ connection: { requireHybrid: 'yes' } });
    let r = await rep(['settings', '--profile', 'alice']);
    assert.match(r.out, /connection\.requireHybrid: is true or false/);
    setSettings({ connection: { requireHybird: true } });
    r = await rep(['settings', '--profile', 'alice']);
    assert.match(r.out, /connection\.requireHybird: isn't a setting/);
    setSettings({ connection: { requireHybrid: true } });
    r = await rep(['settings', '--profile', 'alice', '--json']);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(JSON.parse(r.stdout).connection, { requireHybrid: true });
    setSettings({ connection: { requireHybrid: false } });
    r = await rep(['settings', '--profile', 'alice', '--json']);
    assert.equal(JSON.parse(r.stdout).connection, undefined, 'left out when off, so an older rep.mjs still reads the file');
    setSettings({});
  });

  test("required, the read of members' keys by their hash (#276) is refused on a classical connection too, and never sent", async () => {
    // bob, whose keys alice hasn't pinned or read: her listing names them by hash, and she reads them
    const b = await rep(['join', `${R.base}/#key=${KEY}`, '--name', 'bob', '--owner', 'Bob Test', '--cwd', path.join(T.dir, 'work')]);
    assert.equal(b.code, 0, b.out);
    // between the front and the relay: what reaches the Sphere, and the requirement turned on as the
    // listing is answered, so the read of keys that follows it is the first request it's checked for
    const seen = [];
    const hop = http.createServer((req, res) => {
      seen.push(req.url);
      const up = http.request({ host: '127.0.0.1', port: R.port, method: req.method, path: req.url, headers: req.headers }, (r) => {
        if (req.url === '/api/agents') setSettings({ connection: { requireHybrid: true } });
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      req.pipe(up);
    });
    await new Promise((r) => hop.listen(0, '127.0.0.1', r));
    const via = await tlsFront({ target: hop.address().port, ...pair, ecdhCurve: 'X25519' });
    const dir = path.join(home, 'alice');
    const p = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ ...p, sphere: `https://localhost:${via.port}` }), { mode: 0o600 });
    try {
      setSettings({});
      const r = await rep(['fingerprints', '--profile', 'alice']);
      assert.ok(seen.includes('/api/agents'), `the listing was read: ${JSON.stringify(seen)} ${r.out}`);
      assert.deepEqual(seen.filter((u) => u.startsWith('/api/agents/') && u.includes('keys')), [], `no read of keys reached the Sphere: ${r.out}`);
      assert.match(r.out, /couldn't read members' keys from the Sphere: The connection to the Sphere at [^\n]* uses a classical key exchange \(X25519\), and this profile's settings \(connection\.requireHybrid\) require a post-quantum one: nothing was sent/);
    } finally {
      fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(p), { mode: 0o600 });
      setSettings({});
      await via.close();
      await new Promise((r) => hop.close(r));
    }
  });

  test('a Sphere on this machine over http:// is never refused or warned about', async () => {
    const dir = path.join(home, 'alice');
    const p = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ ...p, sphere: R.base }), { mode: 0o600 });
    try {
      const r = await rep(['agents', '--profile', 'alice', '--require-hybrid']);
      assert.equal(r.code, 0, r.out);
      assert.doesNotMatch(r.out, /key exchange/);
    } finally {
      fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(p), { mode: 0o600 });
    }
  });
});

describe("the console's side panel says the key exchange (#279)", () => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const words = (CONSOLE) => {
    const ctx = vm.createContext({ esc, CONSOLE });
    vm.runInContext(`${fnSource('transportWords')}\nthis.out = transportWords();`, ctx);
    return ctx.out;
  };
  test('a row under Sealed: post-quantum or classical, with why in its title; nothing when unknown or on the Sphere\'s own page', () => {
    assert.match(fnSource('renderHealth'), /'Not sealed'\}<\/span>\$\{transportWords\(\)\}/, 'a row of its own, after the first');
    assert.equal(words(null), '');
    assert.equal(words({ transport: null }), '');
    assert.equal(words({ transport: { group: null, hybrid: false, required: true } }), '');
    assert.match(words({ transport: { group: 'X25519MLKEM768', hybrid: true, required: false } }), /^<span class="health-row transport" title="[^"]*X25519MLKEM768, a post-quantum key exchange\.">Post-quantum connection<\/span>$/);
    const classical = words({ transport: { group: 'X25519', hybrid: false, required: false } });
    assert.match(classical, />Classical connection</);
    assert.match(classical, /X25519, a classical key exchange[^"]*can offer X25519MLKEM768/);
    assert.match(words({ transport: { group: 'X25519', hybrid: false, required: true } }), /require a post-quantum one, so your Oby refuses it/);
    assert.doesNotMatch(words({ transport: { group: '"><img src=x>', hybrid: false } }), /<img/);
  });
  test('the side panel: the health line a row per fact, and the Sphere’s name on up to two lines, never faded', () => {
    const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    // a flex line made each word run its own column ("Healthy · Not / sealed ·" beside "Post-quantum / connection")
    assert.match(page, /<p class="sidebar-subtitle health-line" id="health-line"><\/p>/);
    assert.match(page, /\n\.health-line \{ display: grid; [^}]*\}/);
    assert.match(page, /\n\.health-row \{ display: flex; align-items: center; [^}]*\}/);
    assert.match(fnSource('renderHealth'), /`<span class="health-row"><span class="status">/);
    const title = /\n\.sidebar-title \{([^}]*)\}/.exec(page)[1];
    assert.match(title, /-webkit-line-clamp: 2;/);
    assert.doesNotMatch(title, /mask-image|nowrap/, 'a long name wraps, and isn’t faded mid-word');
  });
});

describe("the relay logs the key exchange of its Upstash connection (#279)", () => {
  const procs = new Set();
  let T, fake, front, ca;
  const TOKEN = 'upstash-token-transport-0123456789abcdef';
  before(async () => {
    T = tempDir('transport-upstash');
    const { key, cert } = selfSigned();
    ca = caFile(T.dir, cert);
    fake = await startFakeUpstash({ token: TOKEN });
    front = await tlsFront({ target: Number(new URL(fake.url).port), key, cert, ecdhCurve: 'X25519' });
  });
  after(async () => {
    await stopAll(procs);
    await front?.close();
    await fake?.close();
    T?.remove();
  });
  const start = (prefix, more = {}) =>
    relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: `https://localhost:${front.port}`, UPSTASH_REDIS_REST_TOKEN: TOKEN, SPHERE_REDIS_PREFIX: prefix, NODE_EXTRA_CA_CERTS: ca, OBYSPHERE_TEST_TLS_LOOPBACK: '1', ...more }, { tmp: T.dir, procs });

  test('classical, then the hybrid; never the token', async () => {
    front.use('X25519');
    let R = await start('t1:');
    assert.ok(await until(() => /Upstash: a classical key exchange \(X25519\), not post-quantum/.test(R.errs()), 10000), R.errs());
    assert.ok(!R.errs().includes(TOKEN), 'the token is never logged');
    assert.ok(!R.errs().includes(`localhost:${front.port}`), "nor Upstash's address");
    await R.stop();
    front.use('ffdhe2048'); // a finite-field group has no name
    R = await start('t0:');
    assert.ok(await until(() => /Upstash: a classical key exchange \(DH-2048\), not post-quantum/.test(R.errs()), 10000), R.errs());
    await R.stop();
    if (!HYBRID) return;
    front.use('X25519MLKEM768');
    R = await start('t2:');
    assert.ok(await until(() => /Upstash: a post-quantum key exchange \(X25519MLKEM768\)/.test(R.errs()), 10000), R.errs());
    assert.ok(!R.errs().includes(TOKEN));
    await R.stop();
  });

  test("an Upstash on this machine, or the data folder's store, logs none", async () => {
    const R = await relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: TOKEN, SPHERE_REDIS_PREFIX: 't3:' }, { tmp: T.dir, procs });
    const F = await relay({ SPHERE_DATA: path.join(T.dir, 'fs') }, { tmp: T.dir, procs });
    await new Promise((r) => setTimeout(r, 500));
    assert.doesNotMatch(R.errs() + F.errs(), /key exchange/);
    await R.stop();
    await F.stop();
  });
});

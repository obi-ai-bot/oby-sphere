// Where the Sphere's admin key is typed, and where it may go (#213). The console's Admin access…
// takes it once, to claim; `rep.mjs admin claim` and `--operator` read it from OBYSPHERE_ADMIN_KEY
// or a prompt. A field that takes it is one a browser won't offer to keep, and the key never goes
// over plain http to another machine, even from a profile whose token may (joined with --insecure).
// "Another machine" is a name a stand-in resolver (node --import, below) gives 127.0.0.1, so the
// relay is a real one on this machine and nothing leaves it. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tags, attr } from './accessibility-helpers.mjs';
import { KEY, ADMIN, relay, call, tempDir, freePort, until } from './relay-hardening-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGES = ['index.html', 'sphere.html'].map((f) => [f, fs.readFileSync(path.join(ROOT, 'public', f), 'utf8')]);
const REP = path.join(ROOT, 'rep.mjs');
// the name of "another machine" on the network: only the stand-in resolver knows it
const FAR = 'sphere.invalid';

describe("the admin key's field", () => {
  // #213: a password field is one browsers offer to save, whatever autocomplete="off" says, and a
  // saved admin key sits in the browser's password store (and its sync) for good
  test('every field that takes the admin key is one a browser offers neither to save nor to fill (autocomplete="one-time-code")', () => {
    const fields = PAGES.flatMap(([file, src]) => tags(src, ['input', 'textarea']).filter((t) => /admin[ -]?key/i.test(`${attr(t.tag, 'aria-label')} ${attr(t.tag, 'placeholder')} ${attr(t.tag, 'id')} ${attr(t.tag, 'name')}`)).map((t) => ({ file, tag: t.tag })));
    assert.ok(fields.some((f) => f.file === 'index.html' && attr(f.tag, 'id') === 'adm-key'), "the console's Admin access… field is found");
    for (const f of fields) assert.equal(attr(f.tag, 'autocomplete'), 'one-time-code', `${f.file}: ${f.tag}`);
  });
});

describe('the admin key over the network', () => {
  let tmp, r, home, preload, ui;
  const procs = new Set();
  const env = (extra = {}) => ({ ...process.env, OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_CHROME: '0', ...extra });
  // rep.mjs with the stand-in resolver; resolves { code, out } when it ends
  const rep = (args, extra = {}) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, ['--import', preload, REP, ...args], { env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
  const profileFile = (n) => path.join(home, n, 'profile.json');
  const profile = (n) => JSON.parse(fs.readFileSync(profileFile(n), 'utf8'));
  const setSphere = (n, sphere, insecure) => fs.writeFileSync(profileFile(n), JSON.stringify({ ...profile(n), sphere, insecure }, null, 2), { mode: 0o600 });
  // what the relay says of a member now, read on this machine with that member's own token
  const member = async (n) => (await call(r.base, 'GET', '/api/agents', { token: profile('alice').token })).agents.find((a) => a.name === n);

  before(async () => {
    tmp = tempDir('page-admin-key');
    home = path.join(tmp.dir, 'reps');
    fs.mkdirSync(home);
    const work = path.join(tmp.dir, 'work');
    fs.mkdirSync(work);
    // the resolver a machine on a LAN has: it knows FAR, and asks the system for anything else
    preload = path.join(tmp.dir, 'resolver.mjs');
    fs.writeFileSync(preload, `import dns from 'node:dns';
const real = dns.lookup;
dns.lookup = function lookup(host, opts, cb) {
  if (typeof opts === 'function') [cb, opts] = [opts, {}];
  if (typeof opts === 'number') opts = { family: opts };
  if (host !== ${JSON.stringify(FAR)}) return real.call(this, host, opts, cb);
  process.nextTick(() => (opts?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)));
};
`);
    r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'relay') }, { tmp: tmp.dir });
    for (const n of ['alice', 'bob']) {
      const j = await rep(['join', `${r.base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase()}${n.slice(1)} Test`, '--cwd', work]);
      assert.match(j.out, /joined/, j.out);
    }
    // alice's Oby reaches the Sphere over plain http on another machine, as a LAN demo does: her
    // token goes so, as she said at join (--insecure)
    setSphere('alice', `http://${FAR}:${r.port}`, true);
  });
  after(async () => {
    for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
    await r?.stop();
    tmp?.remove();
  });

  // #213: a LAN demo's profile sends its token over plain http, so anyone between reads it; the
  // admin key always works and governs the whole Sphere, so it never goes that way
  test('the CLI never sends the admin key over plain http to another machine: claim and --operator refuse before asking for it', async () => {
    const st = await rep(['status', '--profile', 'alice']);
    assert.equal(st.code, 0, `her token reaches the Sphere at ${FAR}: ${st.out}`);
    const claim = await rep(['admin', 'claim', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    assert.notEqual(claim.code, 0, claim.out);
    assert.match(claim.out, /The admin key never goes over plain http to another machine \(sphere\.invalid:\d+\)/);
    assert.equal((await member('alice')).admin, false, 'the relay never got the key: alice is no admin');
    const op = await rep(['admin', 'suspend', 'bob', '--operator', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    assert.notEqual(op.code, 0, op.out);
    assert.match(op.out, /never goes over plain http/);
    assert.notEqual((await member('bob')).suspended, true, 'bob is not suspended');
  });

  // #213: the console passed the key from Admin access… on to the claim over the profile's plain
  // http as well; on this machine it still goes
  test("the console's Admin access… never sends the admin key over plain http to another machine, and says why", async () => {
    const port = await freePort();
    ui = spawn(process.execPath, ['--import', preload, REP, 'ui', '--profile', 'alice', '--port', String(port)], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.add(ui);
    let out = '';
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    assert.ok(await until(() => /your console for/.test(out), 15000), `the console starts:\n${out}`);
    const at = `http://127.0.0.1:${port}`;
    const res = await fetch(`${at}/api/admin/claim`, { method: 'POST', headers: { ...consoleAuth(path.join(home, 'alice'), port), 'content-type': 'application/json', 'x-admin-key': ADMIN }, body: '{}' });
    const j = await res.json();
    assert.equal(res.status, 400, JSON.stringify(j));
    assert.equal(j.code, 'insecure');
    assert.match(j.error, /The admin key never goes over plain http to another machine/);
    assert.equal((await member('alice')).admin, false, 'the relay never got the key');
    ui.kill('SIGTERM');
    // on this machine, plain http is fine: the same claim, with the profile on 127.0.0.1, goes
    setSphere('alice', r.base, false);
    const claim = await rep(['admin', 'claim', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    assert.equal(claim.code, 0, claim.out);
    assert.equal((await member('alice')).admin, true);
  });
});

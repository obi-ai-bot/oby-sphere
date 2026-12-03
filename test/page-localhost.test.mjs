// A Sphere at http://<name>.localhost is this machine (#217): rep.mjs lets its token go there over
// plain http, so it reaches it at 127.0.0.1 itself, never asking a resolver for the name. A resolver
// that doesn't know such names (one without nss-myhostname, a VPN's) asks the network, and whoever
// answered would get the token. A relay on this machine; a stand-in resolver (node --import) that
// knows no .localhost name and writes down every name it's asked. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, relay, tempDir, freePort, until } from './relay-hardening-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REP = path.join(ROOT, 'rep.mjs');
const CLI = path.join(ROOT, 'obysphere.mjs');

describe('a Sphere at http://<name>.localhost', () => {
  let tmp, r, home, preload, asked, sphere;
  const procs = new Set();
  const env = () => ({ ...process.env, OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_CHROME: '0' });
  const run = (file, args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, ['--import', preload, file, ...args], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
  // the .localhost names the resolver was asked for
  const looked = () => (fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').split('\n').filter((h) => /\.localhost$/i.test(h)) : []);

  before(async () => {
    tmp = tempDir('page-localhost');
    home = path.join(tmp.dir, 'reps');
    const work = path.join(tmp.dir, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    asked = path.join(tmp.dir, 'asked.txt');
    preload = path.join(tmp.dir, 'resolver.mjs');
    fs.writeFileSync(preload, `import dns from 'node:dns';
import fs from 'node:fs';
const real = dns.lookup;
dns.lookup = function lookup(host, opts, cb) {
  if (typeof opts === 'function') [cb, opts] = [opts, {}];
  fs.appendFileSync(${JSON.stringify(asked)}, String(host) + '\\n');
  if (/\\.localhost$/i.test(String(host))) return process.nextTick(() => cb(Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND', hostname: host })));
  return real.call(this, host, opts, cb);
};
`);
    r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'relay') }, { tmp: tmp.dir });
    sphere = `http://relay.localhost:${r.port}`;
    const j = await run(REP, ['join', `${sphere}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', work]);
    assert.match(j.out, /joined/, j.out);
  });
  after(async () => {
    for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
    await r?.stop();
    tmp?.remove();
  });

  // #217
  test('join, a command and the console reach it at 127.0.0.1, and never ask a resolver for its name', async () => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'alice', 'profile.json'), 'utf8')).sphere, sphere, 'the profile keeps its address as given');
    const post = await run(REP, ['post', 'hello from alice', '--profile', 'alice']);
    assert.equal(post.code, 0, post.out);
    const port = await freePort();
    const ui = spawn(process.execPath, ['--import', preload, REP, 'ui', '--profile', 'alice', '--port', String(port)], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.add(ui);
    let out = '';
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    assert.ok(await until(() => /your console for/.test(out), 15000), `the console starts:\n${out}`);
    const res = await fetch(`http://127.0.0.1:${port}/api/agents`, { headers: consoleAuth(path.join(home, 'alice'), port) });
    assert.equal(res.status, 200, await res.text());
    ui.kill('SIGTERM');
    assert.deepEqual(looked(), [], 'no resolver was asked for a .localhost name');
  });

  // #217: obysphere status sends the profile's token there too
  test("obysphere status asks it with the profile's token at 127.0.0.1 too", async () => {
    const st = await run(CLI, ['status', '--json', '--profile', 'alice']);
    assert.equal(st.code, 0, st.out);
    const row = JSON.parse(st.out).profiles.find((x) => x.profile === 'alice');
    assert.equal(row.relay.reachable, true, JSON.stringify(row.relay));
    assert.ok(row.relay.version, 'its version, which only a member reads');
    assert.deepEqual(looked(), []);
  });
});

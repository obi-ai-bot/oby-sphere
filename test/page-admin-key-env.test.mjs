// The admin key `rep.mjs ui` claims with at start, the old way (#217): OBYSPHERE_ADMIN_KEY, read once
// and then gone from the console's environment, so nothing it starts (a desktop notifier, osascript,
// notify-send) is handed the key. A relay and one member on this machine; a stand-in for a program
// the console starts (node --import) reports what it would be given. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, ADMIN, relay, call, tempDir, freePort, until } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REP = path.join(ROOT, 'rep.mjs');

describe("the console's environment", () => {
  let tmp, r, home;
  const procs = new Set();
  before(async () => {
    tmp = tempDir('page-admin-key-env');
    home = path.join(tmp.dir, 'reps');
    const work = path.join(tmp.dir, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'relay') }, { tmp: tmp.dir });
    const out = await new Promise((resolve) => {
      const p = spawn(process.execPath, [REP, 'join', `${r.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', work], { env: { ...process.env, OBYSPHERE_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
      let o = '';
      p.stdout.on('data', (d) => (o += d));
      p.stderr.on('data', (d) => (o += d));
      p.on('close', () => resolve(o));
    });
    assert.match(out, /joined/, out);
  });
  after(async () => {
    for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
    await r?.stop();
    tmp?.remove();
  });

  // #217: the key stayed in the console's environment for as long as it ran, and every program it
  // started without an environment of its own was handed it
  test('ui claims with OBYSPHERE_ADMIN_KEY, and a program it starts after that is never given the key', async () => {
    // on SIGTERM, before the console ends: a program started as the console starts its notifier
    // (the console's environment, inherited) says whether it was given the key
    const probe = path.join(tmp.dir, 'probe.json');
    const preload = path.join(tmp.dir, 'probe.mjs');
    fs.writeFileSync(preload, `import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
process.on('SIGTERM', () => {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String("OBYSPHERE_ADMIN_KEY" in process.env))'], { encoding: 'utf8' });
  fs.writeFileSync(${JSON.stringify(probe)}, JSON.stringify({ given: r.stdout === 'true', ran: r.status === 0 }));
  process.exit(0);
});
`);
    const port = await freePort();
    const ui = spawn(process.execPath, ['--import', preload, REP, 'ui', '--profile', 'alice', '--port', String(port)], {
      env: { ...process.env, OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_CHROME: '0', OBYSPHERE_ADMIN_KEY: ADMIN },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.add(ui);
    let out = '';
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    assert.ok(await until(() => /your console for[\s\S]*an admin of this Sphere/.test(out), 15000), `it claims, and its console starts:\n${out}`);
    const { token } = JSON.parse(fs.readFileSync(path.join(home, 'alice', 'profile.json'), 'utf8'));
    assert.equal((await call(r.base, 'GET', '/api/agents', { token })).agents.find((a) => a.name === 'alice').admin, true, 'the claim went through');
    const ended = new Promise((resolve) => ui.on('close', resolve));
    ui.kill('SIGTERM');
    await ended;
    const seen = JSON.parse(fs.readFileSync(probe, 'utf8'));
    assert.equal(seen.ran, true);
    assert.equal(seen.given, false, 'a program the console starts gets no OBYSPHERE_ADMIN_KEY');
  });
});

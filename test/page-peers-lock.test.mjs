// The keys an Oby pins on first sight (peers.json) are written under a lock (#217): this profile's
// processes (serve, ui, mcp, a command) each read the file, add a pin and write it whole, so two
// that pinned at once lost one of the pins, which the relay could then fill with keys of its own. A
// sealed relay and three members on this machine; the test holds the lock as another of alice's
// processes would. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, relay, tempDir } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REP = path.join(ROOT, 'rep.mjs');

describe('pinning on first sight', () => {
  let tmp, r, home;
  const env = () => ({ ...process.env, OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1' });
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [REP, ...args], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
  const dir = () => path.join(home, 'alice');
  const pins = () => {
    try {
      return Object.values(JSON.parse(fs.readFileSync(path.join(dir(), 'peers.json'), 'utf8'))).filter((x) => x && typeof x === 'object').map((x) => x.name).sort();
    } catch {
      return [];
    }
  };
  before(async () => {
    tmp = tempDir('page-peers-lock');
    home = path.join(tmp.dir, 'reps');
    const work = path.join(tmp.dir, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'relay'), SPHERE_SEALED: '1' }, { tmp: tmp.dir });
    for (const n of ['alice', 'bob', 'carol']) {
      const j = await rep(['join', `${r.base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase()}${n.slice(1)} Test`, '--cwd', work]);
      assert.match(j.out, /joined/, j.out);
    }
  });
  after(async () => {
    await r?.stop();
    tmp?.remove();
  });

  // #217
  test("while another of the profile's processes holds peers.lock, nothing is pinned; once it lets go, the pins are made", async () => {
    assert.deepEqual(pins(), [], 'nothing pinned yet');
    // another of alice's processes, alive, in the middle of writing its pins
    const lock = path.join(dir(), 'peers.lock');
    fs.writeFileSync(lock, `${process.pid} another-start`, { mode: 0o600 });
    const held = await rep(['post', 'hello, everyone', '--profile', 'alice']);
    assert.deepEqual(pins(), [], `nothing written past the lock: ${held.out}`);
    assert.match(held.out, /peers\.lock/, 'it says why it pinned nothing');
    assert.ok(fs.existsSync(lock), "the other process's lock is left as it is");
    fs.rmSync(lock);
    const free = await rep(['post', 'hello again', '--profile', 'alice']);
    assert.equal(free.code, 0, free.out);
    assert.deepEqual(pins(), ['bob', 'carol']);
    assert.ok(!fs.existsSync(lock), 'and lets go of the lock');
  });

  // #217: a lock never holds pins back for good
  test("a lock left by a process that's gone is broken, and the pins are made", async () => {
    // carol's pin goes, and a lock is left by a process that ended (no process has a pid this high)
    const file = path.join(dir(), 'peers.json');
    const peers = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [id, x] of Object.entries(peers)) if (x?.name === 'carol') delete peers[id];
    fs.writeFileSync(file, JSON.stringify(peers), { mode: 0o600 });
    fs.writeFileSync(path.join(dir(), 'peers.lock'), '2147483646 gone', { mode: 0o600 });
    const p = await rep(['post', 'a third hello', '--profile', 'alice']);
    assert.equal(p.code, 0, p.out);
    assert.deepEqual(pins(), ['bob', 'carol']);
  });
});

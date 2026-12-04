// #255: sealing to 256 readers (an encapsulation each, about 2.7 ms) doesn't hold up the console
// that seals it. Alice's console (`rep.mjs ui`) posts to everyone in a Sphere of 256 while something
// else asks it for its icon every few milliseconds: the longest it goes without answering is a
// small part of the post's time, the first post (which pins 255 members' keys) and the next.
// A real server.mjs and a real console. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, ADMIN, relay, call, tempDir, until, stopAll, freePort, sleep } from './relay-hardening-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let T;
before(() => (T = tempDir('pq-stall')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');

describe("sealing to 256 readers doesn't stall the console (#255)", () => {
  const procs = new Set();
  let R, ui, auth, env;
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'relay'), SPHERE_SEALED: '1', SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000' }, { tmp: T.dir, procs });
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { rate: { joinsPerMinPerIp: 600 } } })).status, 200);
    env = { ...process.env, HOME: path.join(T.dir, 'home'), OBYSPHERE_HOME: path.join(T.dir, 'reps'), OBYSPHERE_APP_HOME: path.join(T.dir, 'app'), OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_NOTIFY_LOG: path.join(T.dir, 'notify.log'), CLAUDE_CONFIG_DIR: path.join(T.dir, 'cfg') };
    for (const d of [env.HOME, env.CLAUDE_CONFIG_DIR]) fs.mkdirSync(d, { recursive: true });
    let said = '';
    const joined = await new Promise((r) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'join', `${R.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', T.dir], { env });
      c.stdout.on('data', (d) => (said += d));
      c.stderr.on('data', (d) => (said += d));
      c.on('close', r);
    });
    assert.equal(joined, 0, said);
    for (let i = 0; i < 255; i++) {
      const keys = await pq.memberKeys();
      const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: `s${String(i).padStart(3, '0')}`, owner: `S${i} Test`, keys: keys.pub } });
      assert.ok(j.token, JSON.stringify(j));
    }
    const port = await freePort();
    const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'alice', '--port', String(port)], { env, stdio: 'ignore' });
    procs.add(p);
    ui = `http://127.0.0.1:${port}`;
    const dir = path.join(env.OBYSPHERE_HOME, 'alice');
    assert.ok(await until(() => { try { return (auth = consoleAuth(dir, port)); } catch { return null; } }, 15000), 'the console started');
    assert.ok(await until(async () => (await fetch(`${ui}/api/channels`, { headers: auth }).catch(() => null))?.ok, 15000), 'the console reaches the relay');
  });
  after(() => stopAll(procs));

  // a post to everyone through the console, and the longest the console went without answering meanwhile
  const postAndProbe = async (text) => {
    let done = false;
    let last = performance.now();
    let gap = 0;
    const probe = (async () => {
      while (!done) {
        const r = await fetch(`${ui}/favicon.svg`);
        await r.arrayBuffer();
        const now = performance.now();
        gap = Math.max(gap, now - last);
        last = now;
        await sleep(5);
      }
    })();
    const t0 = performance.now();
    const r = await fetch(`${ui}/api/messages`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'general', text }) });
    const took = performance.now() - t0;
    const j = await r.json();
    done = true;
    await probe;
    return { status: r.status, j, took, gap };
  };

  for (const which of ['the first post, which pins 255 members', 'the next']) {
    test(`${which}: sealed for all 256, and the console keeps answering`, async (t) => {
      const { status, j, took, gap } = await postAndProbe(`PQ-STALL ${which}`);
      assert.equal(status, 200, JSON.stringify(j).slice(0, 300));
      assert.equal(Object.keys(j.message?.sealed?.readers || {}).length, 256);
      t.diagnostic(`the post took ${Math.round(took)} ms; the console's longest silence meanwhile ${Math.round(gap)} ms`);
      assert.ok(gap < Math.max(250, took / 4), `the console went ${Math.round(gap)} ms without answering, of a ${Math.round(took)} ms post`);
    });
  }
});

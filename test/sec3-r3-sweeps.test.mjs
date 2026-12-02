// The third security review, round 3: the same kind of bug as round 2's findings, where their
// fixes didn't look, and the 0.4.0 deeper review's fixes no one attacked. Each test states a
// property that should hold, with only what its attacker has: a hostile relay
// (test/sealing-hostile-helpers.mjs), a fake relay on 127.0.0.1, or someone who used a console's
// one-time link first. Nothing leaves this machine: ports are free ones on 127.0.0.1.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sealedSphere, freePort, waitFor, ROOT, KEY } from './sealing-hostile-helpers.mjs';
import { AUTH_HEADER, consoleSecret } from './console-auth-helpers.mjs';
import { relay, call, tempDir, sleep, KEY as RELAY_KEY, ADMIN } from './relay-hardening-helpers.mjs';

// ---- a console (rep.mjs ui) for one member of a sealed Sphere, on a free port
async function startConsole(s, name) {
  const port = await freePort();
  s.procs.push(spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', name, '--port', String(port)], { env: s.env(), stdio: 'ignore' }));
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    try {
      return (await fetch(`${base}/console-hello?nonce=${'a'.repeat(20)}`)).ok;
    } catch {
      return false;
    }
  }, 20000, `${name}'s console`);
  const dir = path.join(s.home, name);
  return { port, base, dir, secret: () => consoleSecret(dir, port) };
}
const signIn = async (c, code) => {
  const r = await fetch(`${c.base}/console-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const openCode = async (c, secret) => (await (await fetch(`${c.base}/local/open-code`, { method: 'POST', headers: { [AUTH_HEADER]: secret, 'content-type': 'application/json' }, body: '{}' })).json()).code;

// A request whose headers (and the secret in them) reach the console now, and whose body follows
// later: `Expect: 100-continue`, so the console has taken the request (its handler ran, past its
// check of the secret) once the "100 Continue" is back. send() writes the body and gives the answer.
function heldRequest(c, secret, method, route, body) {
  const data = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${c.base}${route}`, { method, headers: { [AUTH_HEADER]: secret, 'content-type': 'application/json', 'content-length': data.length, expect: '100-continue' } });
    const answer = new Promise((ok) =>
      req.on('response', (r) => {
        let text = '';
        r.on('data', (d) => (text += d));
        r.on('end', () => ok({ status: r.statusCode, text }));
      }),
    );
    req.on('error', reject);
    req.on('continue', () => resolve({ send: () => (req.end(data), answer) }));
    req.flushHeaders();
  });
}

describe('obysphere reads what a relay, or a program at a console\'s port, sends it with a bound', () => {
  // S3-R3-SWEEPS-06 (the same kind as S3-CRYPTO-08, whose fix bounds rep.mjs's reads of the relay).
  // obysphere.mjs reads a relay's /healthz whole (relayHealth: r.json(), bounded by 5 s alone), for
  // obysphere status and doctor, and every 30 seconds from the menu bar while a console runs; and the
  // answer to /console-hello at a profile's console port whole too (consoleAnswers, 1.5 s), whoever
  // listens there. A relay sending an endless answer makes each of those hold all it sends in memory.
  test("obysphere status reads only a little of a relay's /healthz, and of what answers at a console's port", { timeout: 120000 }, async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sec3r3-health-')));
    const TOTAL = 64 * 1024 * 1024;
    const sent = {};
    const chunk = Buffer.alloc(64 * 1024, 'a');
    const fake = http.createServer((req, res) => {
      const at = new URL(req.url, 'http://x').pathname;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(at === '/healthz' ? '{"ok":true,"version":"0.5.0","pad":"' : '{"proof":"');
      let n = 0;
      let closed = false;
      res.on('close', () => (closed = true));
      const pump = () => {
        while (!closed && n < TOTAL) {
          n += chunk.length;
          sent[at] = Math.max(sent[at] || 0, n);
          if (!res.write(chunk)) return res.once('drain', pump);
        }
        if (!closed) res.end('"}');
      };
      pump();
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const port = fake.address().port;
    try {
      const profiles = path.join(tmp, 'profiles');
      const dir = path.join(profiles, 'alice');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ profile: 'alice', sphere: `http://127.0.0.1:${port}`, sphereName: 'Test Sphere', token: 'tok_test_never_used', agent: { id: 'a_alice', name: 'alice', owner: 'Alice Test' } }), { mode: 0o600 });
      // the console's port, as its service keeps it, and a secret for it: what answers there is asked who it is
      fs.writeFileSync(path.join(dir, 'service.json'), JSON.stringify({ port }));
      fs.writeFileSync(path.join(dir, 'console-auth.json'), JSON.stringify({ [port]: { secret: 'S'.repeat(43) } }), { mode: 0o600 });
      const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: os.tmpdir(), LANG: 'C', OBYSPHERE_HOME: profiles, OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_SERVICE_DRYRUN: '1', OBYSPHERE_SERVICE_DIR: path.join(tmp, 'services'), OBYSPHERE_APP_HOME: path.join(tmp, 'app'), OBYSPHERE_BIN_DIR: path.join(tmp, 'bin') };
      const out = await new Promise((resolve) => {
        const c = spawn(process.execPath, [path.join(ROOT, 'obysphere.mjs'), 'status', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let text = '';
        c.stdout.on('data', (d) => (text += d));
        c.stderr.on('data', (d) => (text += d));
        const t = setTimeout(() => c.kill(), 60000);
        c.on('close', (code) => (clearTimeout(t), resolve({ code, text })));
      });
      assert.ok(sent['/healthz'] > 0, `control: obysphere status asked the relay (${out.text.slice(0, 200)})`);
      const MB = (n) => `${Math.round((n || 0) / 1048576)} MB`;
      const read = Object.entries(sent).filter(([, n]) => n > 8 * 1048576).map(([at, n]) => `${at}: ${MB(n)}`);
      assert.deepEqual(read, [], 'obysphere took this much of an answer it reads as a small JSON object');
    } finally {
      fake.closeAllConnections();
      await new Promise((r) => fake.close(r));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

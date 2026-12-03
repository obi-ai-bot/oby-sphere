// After an update on Vercel (#204): the deployments from before it keep their own addresses and
// run on the same store, and relays of 0.6.1 and before don't read the store's version floor, so
// `obysphere server update` names the one it replaced and says to delete or protect them. A fake
// `vercel` first on PATH and a fake relay on 127.0.0.1; nothing reaches an outside service.
//   node --test test/store-update-hint.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFakeVercel } from './fake-cli.mjs';

const ROOT = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const CLI = path.join(ROOT, 'obysphere.mjs');
const cleanups = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

// the installed app, at a version: what `server deploy` exports
function appAt(app, version) {
  const dir = path.join(app, version);
  for (const f of ['server.mjs', 'rep.mjs', 'obysphere.mjs', 'vercel.json', '.vercelignore', 'api/sphere.mjs', 'public/index.html']) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'obysphere', version }));
  fs.rmSync(path.join(app, 'current'), { force: true });
  fs.symlinkSync(version, path.join(app, 'current'));
}
function cli(args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
  });
}
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// #204: a relay of 0.6.1 or before, in a Vercel deployment from before an update, still runs on
// the store at its own address, and nothing in the store can stop it; before, `server update`
// deployed and said nothing of it
test('server update on Vercel names the deployment it replaced, which still runs on the same store, and says to delete or protect it', { timeout: 120000 }, async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'store-update-hint-')));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  // the Sphere's address answers /healthz, as a relay does, so the deploy doesn't wait for it
  const relay = http.createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(req.url === '/healthz' ? '{"ok":true}' : '{}');
  });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => relay.close(r)));
  const url = `http://127.0.0.1:${relay.address().port}`;
  const app = path.join(home, 'app');
  appAt(app, '1.2.3');
  const vercel = makeFakeVercel(path.join(home, 'fakebin'), { url, deployment: 'https://team-sphere-abc123.vercel.app', redis: true });
  const env = {
    PATH: `${vercel.dir}:${process.env.PATH}`,
    HOME: home,
    TMPDIR: os.tmpdir(),
    LANG: 'C',
    OBYSPHERE_HOME: path.join(home, 'profiles'),
    OBYSPHERE_APP_HOME: app,
    OBYSPHERE_BIN_DIR: path.join(home, 'bin'),
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_RELEASES_API: 'http://127.0.0.1:9/api',
    OBYSPHERE_DOWNLOAD_BASE: 'http://127.0.0.1:9/dl',
  };

  const first = await cli(['server', 'deploy', 'vercel', '--project', 'team-sphere'], env);
  assert.equal(first.code, 0, first.out);
  assert.doesNotMatch(plain(first.out), /from before|vercel remove/, 'a first deploy replaced nothing');

  appAt(app, '1.2.4');
  vercel.set({ deployment: 'https://team-sphere-def456.vercel.app' });
  const r = await cli(['server', 'update'], env);
  assert.equal(r.code, 0, r.out);
  const out = plain(r.stdout);
  assert.ok(out.includes('https://team-sphere-abc123.vercel.app'), `it names the deployment it replaced:\n${out}`);
  assert.match(out, /same store/, 'which runs on the same store');
  assert.match(out, /vercel remove https:\/\/team-sphere-abc123\.vercel\.app/, 'how to delete it');
  assert.match(out, /protect/, 'or protect it');
  assert.match(out, /Older relays on the same store/, 'and where to read more');
  assert.ok(/^### Older relays on the same store$/m.test(fs.readFileSync(path.join(ROOT, 'docs', 'DEPLOY.md'), 'utf8')), 'DEPLOY.md has that section');

  // the same deployment again (Vercel printed the address it had): nothing to remove
  const same = await cli(['server', 'update'], env);
  assert.equal(same.code, 0, same.out);
  assert.doesNotMatch(plain(same.out), /vercel remove/);
});

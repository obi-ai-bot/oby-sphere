// The third security review: Redis polling (#177), deployments, availability and cost. Each test
// states a property that should hold; they run relays on 127.0.0.1 (ports the OS hands out), the
// fake Upstash and the fake GitHub, never a real service. `node --test test/sec3-redis.test.mjs`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { relay, call, members, listen, sleep, until, tempDir, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { startFakeGitHub, buildApp, release } from './fake-cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.join(HERE, '..'));
const procs = new Set();
const cleanups = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of cleanups.reverse()) await c();
});

async function upstash() {
  const fake = await startFakeUpstash();
  cleanups.push(() => fake.close());
  return fake;
}
function temp(name) {
  const t = tempDir(`sec3-redis-${name}`);
  cleanups.push(() => t.remove());
  return t;
}
const redisEnv = (fake, prefix, more = {}) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, ...more });

// A fake Upstash's commands as one instance sends them: a pass-through on 127.0.0.1 that counts.
async function countingProxy(target) {
  let commands = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      try {
        const cmd = JSON.parse(body.toString('utf8'));
        commands += req.url === '/pipeline' ? cmd.length : 1;
      } catch {}
      try {
        const r = await fetch(target + req.url, { method: 'POST', headers: { authorization: req.headers.authorization, 'content-type': 'application/json' }, body });
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch {
        res.destroy();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${server.address().port}`, commands: () => commands };
}

// a port the OS hands out (never the usual 4848 to 4851)
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p >= 4848 && p <= 4851 ? freePort() : p)); }); });

// ===== S3-REDIS-07: `obysphere server start` keeps the Sphere inside the version folder that updates remove

function runCli(args, env, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const k = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code) => (clearTimeout(k), resolve({ code, out })));
  });
}

// S3-REDIS-07
test('a Sphere run with `obysphere server start` keeps its members across `obysphere update`', { timeout: 120000 }, async () => {
  const t = temp('update');
  const home = t.dir;
  const gh = await startFakeGitHub();
  cleanups.push(() => gh.close());
  const work = path.join(home, 'work');
  fs.mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR || home,
    LANG: 'C',
    OBYSPHERE_TEST: '1',
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_SERVICE_DRYRUN: '1',
    OBYSPHERE_SERVICE_DIR: path.join(home, 'services'),
    OBYSPHERE_APP_HOME: path.join(home, 'app'),
    OBYSPHERE_BIN_DIR: path.join(home, 'bin'),
    OBYSPHERE_HOME: path.join(home, 'profiles'),
    OBYSPHERE_NOTIFY_LOG: path.join(home, 'notify.log'),
    OBYSPHERE_RELEASES_API: gh.api,
    OBYSPHERE_DOWNLOAD_BASE: gh.download,
  };
  const installed = path.join(home, 'app', 'current', 'obysphere.mjs');
  const obysphere = (args) => runCli(['--preserve-symlinks-main', installed, ...args], env); // as ~/.local/bin/obysphere runs it
  gh.release = release('9.9.0', buildApp(work, '9.9.0'));
  const first = await runCli([path.join(ROOT, 'obysphere.mjs'), 'update'], env);
  assert.equal(first.code, 0, first.out);
  // the Sphere on this machine, as DEPLOY.md says: obysphere server start, its keys from the environment
  const startSphere = async () => {
    const port = await freePort();
    const p = spawn(process.execPath, ['--preserve-symlinks-main', installed, 'server', 'start', '--port', String(port), '--host', '127.0.0.1'], { env: { ...env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN }, stdio: 'ignore' });
    procs.add(p);
    const exited = new Promise((r) => p.on('exit', r));
    const base = `http://127.0.0.1:${port}`;
    assert.ok(await until(() => fetch(base + '/healthz').then((r) => r.ok, () => false), 15000), 'the Sphere started');
    return { base, stop: async () => (p.kill('SIGTERM'), await exited, procs.delete(p)) };
  };
  let sphere = await startSphere();
  const alice = await call(sphere.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
  assert.equal(alice.status, 200);
  await sphere.stop();
  // a routine update, then the same command again
  gh.release = release('9.9.1', buildApp(work, '9.9.1'));
  const up = await obysphere(['update']);
  assert.equal(up.code, 0, up.out);
  sphere = await startSphere();
  const again = await call(sphere.base, 'GET', '/api/info', { token: alice.token });
  await sphere.stop();
  assert.equal(again.status, 200, `after obysphere update, alice's token: ${again.status} ${again.error || ''}`);
});

// S3-REDIS-07 (a Sphere an older `server start` left in a version folder)
test('a Sphere an older `obysphere server start` kept in a version folder outlives two updates, and the next `server start` serves it', { timeout: 120000 }, async () => {
  const t = temp('moved');
  const home = t.dir;
  const gh = await startFakeGitHub();
  cleanups.push(() => gh.close());
  const work = path.join(home, 'work');
  fs.mkdirSync(work);
  const app = path.join(home, 'app');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR || home,
    LANG: 'C',
    OBYSPHERE_TEST: '1',
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_SERVICE_DRYRUN: '1',
    OBYSPHERE_SERVICE_DIR: path.join(home, 'services'),
    OBYSPHERE_APP_HOME: app,
    OBYSPHERE_BIN_DIR: path.join(home, 'bin'),
    OBYSPHERE_HOME: path.join(home, 'profiles'),
    OBYSPHERE_NOTIFY_LOG: path.join(home, 'notify.log'),
    OBYSPHERE_RELEASES_API: gh.api,
    OBYSPHERE_DOWNLOAD_BASE: gh.download,
  };
  const installed = path.join(app, 'current', 'obysphere.mjs');
  const obysphere = (args) => runCli(['--preserve-symlinks-main', installed, ...args], env);
  gh.release = release('9.9.0', buildApp(work, '9.9.0'));
  assert.equal((await runCli([path.join(ROOT, 'obysphere.mjs'), 'update'], env)).code, 0);
  const startSphere = async (args) => {
    const port = await freePort();
    const p = spawn(process.execPath, [...args, '--port', String(port), '--host', '127.0.0.1'], { env: { ...env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN }, stdio: 'ignore' });
    procs.add(p);
    const exited = new Promise((r) => p.on('exit', r));
    const base = `http://127.0.0.1:${port}`;
    assert.ok(await until(() => fetch(base + '/healthz').then((r) => r.ok, () => false), 15000), 'the Sphere started');
    return { base, stop: async () => (p.kill('SIGTERM'), await exited, procs.delete(p)) };
  };
  // as `server start` ran it before: the installed server.mjs, its data beside it (in 9.9.0/)
  let sphere = await startSphere([path.join(app, 'current', 'server.mjs')]);
  const alice = await call(sphere.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
  assert.equal(alice.status, 200);
  await sphere.stop();
  assert.ok(fs.existsSync(path.join(app, '9.9.0', 'data')), 'the old Sphere is in the version folder');
  // two updates: 9.9.0 is neither current nor previous after the second
  for (const v of ['9.9.1', '9.9.2']) {
    gh.release = release(v, buildApp(work, v));
    const up = await obysphere(['update']);
    assert.equal(up.code, 0, up.out);
  }
  sphere = await startSphere(['--preserve-symlinks-main', installed, 'server', 'start']);
  const again = await call(sphere.base, 'GET', '/api/info', { token: alice.token });
  await sphere.stop();
  assert.equal(again.status, 200, `after two updates, alice's token: ${again.status} ${again.error || ''}`);
  assert.ok(fs.existsSync(path.join(app, 'data', 'sphere.json')) && !fs.existsSync(path.join(app, '9.9.0', 'data')), 'the Sphere is now outside the version folders');
});

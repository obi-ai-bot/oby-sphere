// Your console's listeners (#215): what another user of this machine can hold on its port. Each of
// its two listeners (127.0.0.1 and ::1) takes at most 256 connections, and a /local write's body
// has 10 seconds to come. A real relay and a real console on
// this machine's loopback, no model. Run one file:
//   node --test test/conns-console.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { consoleSecret, AUTH_HEADER } from './console-auth-helpers.mjs';
import { freePort as freeV4, sleep, until } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'join-key-conns-console-0123456789';
const ADMIN = 'admin-key-conns-console-0123456789';
// whether this machine has IPv6's loopback (CI containers may not), and a port free on both
// loopbacks, as the console holds both
const HAS_V6 = await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(0, '::1', () => s.close(() => resolve(true)));
});
async function freePort() {
  for (;;) {
    const p = await freeV4();
    if (!HAS_V6) return p;
    const free = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '::1', () => s.close(() => resolve(true)));
    });
    if (free) return p;
  }
}

// `n` connections to 127.0.0.1:<port>, each sending `first` (nothing when it's ''): how many
// connected, how many of those the other side closed, and how many the test machine couldn't make
function flood(port, n, first) {
  const f = { socks: [], connected: 0, closed: 0, failed: 0, settled: 0 };
  for (let i = 0; i < n; i++) {
    const s = net.connect(port, '127.0.0.1');
    let up = false;
    s.once('connect', () => {
      up = true;
      f.connected++;
      f.settled++;
      if (first) s.write(first);
    });
    s.on('error', () => {});
    s.once('close', () => {
      if (up) f.closed++;
      else (f.failed++, f.settled++);
    });
    f.socks.push(s);
  }
  f.open = () => f.connected - f.closed;
  f.end = () => f.socks.forEach((s) => s.destroy());
  return f;
}

// one raw request to 127.0.0.1:<port>: `head` and `body` now; its status line, or what went wrong,
// once the console answers or closes, or `ms` passed. A request the test machine itself couldn't
// make (EADDRNOTAVAIL: out of its own ports, which a flood's closed sockets hold for a while) says
// nothing about the console: it's made again
async function raw(port, head, body = '', ms = 5000) {
  let got;
  for (let tries = 0; tries < 20; tries++) {
    got = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      let text = '';
      const done = (v) => {
        clearTimeout(t);
        s.destroy();
        resolve(v);
      };
      const t = setTimeout(() => done({ line: `no answer: ${text.slice(0, 40)}`, closed: false }), ms);
      s.on('data', (d) => (text += d));
      s.on('error', (e) => done({ line: `connection ${e.code}`, closed: true }));
      s.on('close', () => done({ line: text.split('\r\n')[0] || 'closed', text, closed: true }));
      s.write(head + body);
    });
    if (!/EADDRNOTAVAIL/.test(got.line)) break;
    await sleep(1000);
  }
  return got;
}

describe("your console's listeners", () => {
  let tmp, home, port;
  const procs = [];
  const env = () => ({ ...process.env, HOME: path.join(tmp, 'home'), OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1' });
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: env() });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), 30000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ out, code });
      });
    });
  const bobDir = () => path.join(home, 'bob');
  const host = () => `bob.localhost:${port}`;
  // a request of the owner's own programs: its Host, the secret
  const asOwner = (method, p, length = 0) => `${method} ${p} HTTP/1.1\r\nHost: ${host()}\r\n${AUTH_HEADER}: ${consoleSecret(bobDir(), port)}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`;

  before(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-conns-console-')));
    home = path.join(tmp, 'reps');
    for (const d of ['relay', 'reps', 'work', 'home']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
    const rport = await freePort();
    const base = `http://127.0.0.1:${rport}`;
    procs.push(
      spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(rport), '--host', '127.0.0.1', '--data', path.join(tmp, 'relay')], {
        env: { ...process.env, HOME: path.join(tmp, 'home'), SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STORE: 'fs', SPHERE_SEALED: '0' },
        stdio: 'ignore',
      }),
    );
    assert.ok(await until(async () => (await fetch(base + '/healthz').catch(() => null))?.ok, 15000), 'the relay');
    const j = await rep(['join', `${base}/#key=${KEY}`, '--name', 'bob', '--owner', 'Bob Test', '--cwd', path.join(tmp, 'work')]);
    assert.equal(j.code, 0, j.out);
    port = await freePort();
    let out = '';
    const ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'bob', '--port', String(port)], { env: env() });
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    procs.push(ui);
    assert.ok(await until(() => /your console for/.test(out), 20000), out);
  });
  after(async () => {
    await Promise.all(procs.map((p) => (p.exitCode !== null || p.signalCode !== null ? null : new Promise((r) => (p.once('exit', r), p.kill())))));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // #215
  test('the console takes at most 256 connections on an address it listens on: one more is closed as it comes in', { timeout: 60000 }, async () => {
    // requests whose headers never end: none of them idle, so none closed for that
    const f = flood(port, 320, `GET / HTTP/1.1\r\nHost: ${host()}\r\n`);
    try {
      const capped = await until(() => f.settled === 320 && f.open() <= 256, 15000);
      assert.ok(capped, `the console holds ${f.open()} connections (${f.connected} connected, ${f.failed} not made by this machine)`);
      assert.ok(f.connected > 256, `the test made only ${f.connected} connections`);
    } finally {
      f.end();
    }
    // they're gone: the owner is answered
    let me;
    await until(async () => /^HTTP\/1\.1 200/.test((me = await raw(port, asOwner('GET', '/local/me'))).line), 20000);
    assert.match(me.line, /^HTTP\/1\.1 200/);
  });

  // #215
  test("a /local write whose body doesn't come within 10 seconds is a 408 that closes its connection, and nothing it asks for is done", { timeout: 60000 }, async () => {
    const body = JSON.stringify({ on: true, why: 'held back' });
    const t = Date.now();
    // the headers, and part of the body: the rest never comes
    const got = await raw(port, asOwner('POST', '/local/lockdown', Buffer.byteLength(body)), body.slice(0, 5), 25000);
    assert.match(got.line, /^HTTP\/1\.1 408/, `a write held back ${Math.round((Date.now() - t) / 1000)} s`);
    assert.equal(got.closed, true, 'its connection closes');
    assert.match(String(got.text), /connection: close/i);
    assert.equal(fs.existsSync(path.join(bobDir(), 'lockdown.json')), false, 'the lockdown it asked for');
    // a write whose body comes at once is done as before
    const on = await raw(port, asOwner('POST', '/local/lockdown', Buffer.byteLength(JSON.stringify({ on: false }))), JSON.stringify({ on: false }));
    assert.match(on.line, /^HTTP\/1\.1 200/);
  });

  // #215: a console whose accept fails once it listens (accept EMFILE, as when it's out of file
  // descriptors) went on with no 'error' listener, so Node ended it. test/conns-accept-error.mjs
  // makes that failure on SIGUSR2, on both its listeners, as Node's net.js reports it
  test('an accept that fails once the console listens is logged, and the console goes on answering', { skip: process.platform === 'win32' ? 'no SIGUSR2 on Windows' : false, timeout: 60000 }, async () => {
    const preload = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'conns-accept-error.mjs')).href;
    const other = await freePort();
    let out = '';
    let gone = null;
    const ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'bob', '--port', String(other)], { env: { ...env(), NODE_OPTIONS: `--import="${preload}"` } });
    ui.stdout.on('data', (d) => (out += d));
    ui.stderr.on('data', (d) => (out += d));
    ui.once('exit', (code) => (gone = { code }));
    procs.push(ui);
    assert.ok(await until(() => gone || /your console for/.test(out), 20000), out);
    ui.kill('SIGUSR2');
    await until(() => gone || /couldn't take a connection: accept EMFILE/.test(out), 15000);
    assert.equal(gone, null, `the console ended: ${out.slice(-400)}`);
    assert.match(out, /couldn't take a connection: accept EMFILE/);
    const hello = await raw(other, `GET /console-hello?nonce=${'a'.repeat(20)} HTTP/1.1\r\nHost: bob.localhost:${other}\r\nConnection: close\r\n\r\n`);
    assert.match(hello.line, /^HTTP\/1\.1 200/, 'the console, after');
  });
});

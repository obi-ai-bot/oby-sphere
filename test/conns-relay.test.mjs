// The relay's connections, address by address (#209). A relay on a bare port (`obysphere server
// start`, a published Docker port) takes at most 4,096 connections, and a request whose headers
// never finish holds its connection until headersTimeout (66 s), so one client could hold them
// all. With no proxy trusted, one address holds at most 64 of them; behind a trusted proxy every
// connection comes from the proxy, and nothing is counted. This machine's own loopback isn't
// counted either (the operator's programs, or a proxy here, on loopback, the relay isn't told to
// trust); this machine's other addresses are. Past half of the 4,096, with no proxy trusted, a
// request's headers have 5 seconds instead of 66, on every connection.
//
// A client at another address: a socket bound to one of this machine's own IPv4 addresses that
// isn't loopback, connecting to the relay on 127.0.0.1, so nothing leaves the machine. A machine
// with no such address skips these tests. Run one file:
//   node --test test/conns-relay.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { relay, tempDir, sleep, until, freePort, call, SERVER, KEY, ADMIN } from './relay-hardening-helpers.mjs';

let T;
before(() => (T = tempDir('conns-relay')));
after(() => T.remove());

// one of this machine's IPv4 addresses that isn't loopback, from which a socket reaches 127.0.0.1
// (checked against a listener of the test's own, so the relay counts nothing), or null
async function anotherAddress() {
  const server = net.createServer((s) => s.destroy());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    for (const a of Object.values(os.networkInterfaces()).flat()) {
      if (!a || a.internal || (a.family !== 'IPv4' && a.family !== 4) || a.address.startsWith('127.')) continue;
      const ok = await new Promise((resolve) => {
        const s = net.connect({ port, host: '127.0.0.1', localAddress: a.address });
        const done = (v) => (s.destroy(), resolve(v));
        s.once('connect', () => done(true));
        s.once('error', () => done(false));
        setTimeout(() => done(false), 3000).unref();
      });
      if (ok) return a.address;
    }
    return null;
  } finally {
    server.close();
  }
}
const FROM = await anotherAddress();
const noAddress = FROM ? false : "this machine has no IPv4 address but loopback to connect from";

// a fresh connection's answer to GET /healthz, from `localAddress` (or 127.0.0.1): its status line
// or what went wrong. A probe the test machine itself couldn't make (EADDRNOTAVAIL: out of its own
// ports, which a flood's closed sockets hold for a while) says nothing about the relay: it's made again
async function probe(port, localAddress) {
  let got;
  for (let tries = 0; tries < 20; tries++) {
    got = await new Promise((resolve) => {
      const s = net.connect({ port, host: '127.0.0.1', ...(localAddress ? { localAddress } : {}) });
      let text = '';
      const done = (v) => {
        clearTimeout(t);
        s.destroy();
        resolve(v);
      };
      const t = setTimeout(() => done(`no answer: ${text.slice(0, 40)}`), 4000);
      s.on('data', (d) => {
        text += d;
        if (/^HTTP\/1\.1 \d{3}/.test(text)) done(text.split('\r\n')[0]);
      });
      s.on('error', (e) => done(`connection ${e.code}`));
      s.on('close', () => done(`closed: ${text.slice(0, 40)}`));
      s.write('GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    });
    if (!/EADDRNOTAVAIL/.test(String(got))) break;
    await sleep(1000);
  }
  return got;
}

// `n` connections from `localAddress` (or 127.0.0.1), each sending `first`: how many connected,
// how many of those the relay closed, how many answered, and how many the test machine couldn't make
function flood(port, n, first, localAddress) {
  const f = { socks: [], connected: 0, closed: 0, answered: 0, failed: 0, settled: 0 };
  for (let i = 0; i < n; i++) {
    const s = net.connect({ port, host: '127.0.0.1', ...(localAddress ? { localAddress } : {}) });
    let up = false;
    let text = '';
    s.once('connect', () => {
      up = true;
      f.connected++;
      f.settled++;
      s.write(first);
    });
    s.on('data', (d) => {
      text += d;
      if (/^HTTP\/1\.1 200/.test(text) && !s.answered) (s.answered = true), f.answered++;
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

const UNFINISHED = 'GET /healthz HTTP/1.1\r\nHost: x\r\n'; // the headers never end
const KEPT_ALIVE = 'GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n'; // answered, then left open

describe("one address can't hold the relay's connections when no proxy is trusted", { skip: noAddress }, () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'bare'), SPHERE_TRUST_PROXY: '' }, { tmp: T.dir, procs });
  });
  after(() => R?.stop()); // gone before the folder is removed

  // #209
  test("one address's unfinished requests hold at most 64 of the relay's connections, and other clients are still answered", { timeout: 120000 }, async () => {
    const f = flood(R.port, 4200, UNFINISHED, FROM);
    try {
      // more than the relay takes: on its own, it would hold 4,096 of them for headersTimeout
      const held = await until(() => f.settled === 4200 && f.open() <= 64, 30000);
      assert.ok(held, `the relay holds ${f.open()} connections from one address (${f.connected} connected, ${f.failed} not made by this machine)`);
      assert.ok(f.connected > 64, `the test made only ${f.connected} connections`);
      assert.equal(await probe(R.port), 'HTTP/1.1 200 OK', 'a client at another address');
      assert.doesNotMatch(String(await probe(R.port, FROM)), /^HTTP\/1\.1 200/, 'one more from the address that holds 64');
    } finally {
      f.end();
    }
    // its connections closed, the address is answered again
    let again;
    await until(async () => (again = await probe(R.port, FROM)) === 'HTTP/1.1 200 OK', 20000);
    assert.equal(again, 'HTTP/1.1 200 OK', 'the address, once its connections closed');
  });

  // #209: connections answered and kept alive count as well, until they close
  test('an address with 64 connections kept alive gets no 65th until one of them closes', { timeout: 60000 }, async () => {
    const f = flood(R.port, 100, KEPT_ALIVE, FROM);
    try {
      await until(() => f.settled === 100 && f.answered + f.closed >= f.connected, 20000);
      assert.equal(f.answered, 64, `answered ${f.answered} of ${f.connected}`);
      assert.equal(f.open(), 64);
      f.socks.find((s) => s.answered).destroy();
      let next;
      await until(async () => (next = await probe(R.port, FROM)) === 'HTTP/1.1 200 OK', 20000);
      assert.equal(next, 'HTTP/1.1 200 OK');
    } finally {
      f.end();
    }
  });

  // #209: this machine's loopback isn't counted
  test('clients on loopback are not counted: 100 connections kept alive from 127.0.0.1 are all answered', { timeout: 60000 }, async () => {
    const f = flood(R.port, 100, KEPT_ALIVE);
    try {
      await until(() => f.settled === 100 && f.answered + f.closed >= f.connected, 20000);
      assert.equal(f.answered, f.connected, `answered ${f.answered} of ${f.connected}`);
      assert.equal(f.failed, 0);
    } finally {
      f.end();
    }
  });
});

// a client of a proxy the relay isn't told to trust: answered, then left open, as a proxy's pool
// keeps its connections, with the X-Forwarded-For the proxy adds
const PROXIED = 'GET /healthz HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 198.51.100.7\r\n\r\n';

// what a text says of a proxy on the relay's own machine and the 64 connections, sentence by
// sentence (a table row's cells too): those that exempt "this machine" or "the relay's machine"
// without saying that only its loopback (127.0.0.1, ::1) is
function exemptsTheMachine(text) {
  return String(text)
    .split(/(?<=[.;|])\s+/)
    .filter((s) => /64 connections/.test(s) && /unless the proxy (?:is|runs) on (?:this|the same|the relay's(?: own)?) machine/.test(s) && !/loopback|127\.0\.0\.1|::1/.test(s));
}

// #209 (review CONNS-R-01): the relay exempts only loopback, so a proxy on its own machine that
// reaches it at another of the machine's addresses (a relay started with `--host <LAN address>`,
// or a proxy on a Docker host, which the container sees at the Docker network's address) is
// counted like any client. What API.md, docs/DEPLOY.md and the relay's own warning say of such a
// proxy is what the relay does: an operator told "unless the proxy is on this machine" would leave
// SPHERE_TRUST_PROXY unset, and the whole Sphere would have 64 connections
describe("a proxy on the relay's own machine", { skip: noAddress }, () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'local-proxy'), SPHERE_TRUST_PROXY: '' }, { tmp: T.dir, procs });
  });
  after(() => R?.stop()); // gone before the folder is removed

  // #209
  test("what API.md, DEPLOY.md and the relay's log say of a proxy on the relay's own machine is what the relay does with its clients' connections", { timeout: 60000 }, async () => {
    // a proxy at one of this machine's own addresses, with 100 clients on connections of their own
    const f = flood(R.port, 100, PROXIED, FROM);
    try {
      await until(() => f.settled === 100 && f.answered + f.closed >= f.connected, 20000);
      assert.ok(f.connected > 64, `the test made only ${f.connected} connections`);
      // the relay's own word on that proxy, once in its log
      assert.ok(await until(() => /X-Forwarded-For/.test(R.errs()), 10000), `the relay's warning: ${R.errs().slice(-400)}`);
      const said = [
        ['API.md', fs.readFileSync(new URL('../API.md', import.meta.url), 'utf8')],
        ['docs/DEPLOY.md', fs.readFileSync(new URL('../docs/DEPLOY.md', import.meta.url), 'utf8')],
        ["the relay's log", R.errs()],
      ].flatMap(([where, text]) => exemptsTheMachine(text).map((s) => `${where}: "${s.trim().slice(0, 160)}"`));
      if (f.answered < f.connected) assert.deepEqual(said, [], `the relay answered ${f.answered} of the ${f.connected} clients of a proxy on its own machine, while these say such a proxy's clients don't share one address's 64 connections`);
    } finally {
      f.end();
    }
  });
});

describe('behind a trusted proxy, nothing is counted by address', { skip: noAddress }, () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'proxied'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
  });
  after(() => R?.stop()); // gone before the folder is removed

  // #209: every connection comes from the proxy
  test('100 connections kept alive from the address of a trusted proxy are all answered', { timeout: 60000 }, async () => {
    const f = flood(R.port, 100, KEPT_ALIVE, FROM);
    try {
      await until(() => f.settled === 100 && f.answered + f.closed >= f.connected, 20000);
      assert.equal(f.answered, f.connected, `answered ${f.answered} of ${f.connected}`);
      assert.equal(f.failed, 0);
    } finally {
      f.end();
    }
  });
});

// one raw connection on loopback sending `text`: what it got, and whether the relay closed it
function conn(port, text) {
  const c = { got: '', closed: false };
  c.sock = net.connect({ port, host: '127.0.0.1' });
  c.up = new Promise((r) => c.sock.once('connect', r));
  c.sock.once('connect', () => c.sock.write(text));
  c.sock.on('data', (d) => (c.got += d));
  c.sock.on('error', () => {});
  c.sock.on('close', () => (c.closed = true));
  return c;
}

// #209 step 2. Many addresses together, 64 connections each, could still take a relay's 4,096
// connections with requests whose headers never finish, for 66 s. Past half of them, a request's
// headers get 5 seconds instead, on every connection, loopback's too (so these tests flood from
// it); below half, and behind a trusted proxy, they keep 66 s. Only headers: an answered
// connection kept alive, a live stream and a body on its way keep theirs. Proving that a deadline
// didn't pass means waiting past it: `quiet` is 12 s, the 5 s deadline and Node's 1 s check twice
const quiet = (f) => until(() => f.closed > 0, 12000);

describe("past half of a relay's connections, with no proxy trusted, a request's headers have 5 seconds", () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'hurried'), SPHERE_TRUST_PROXY: '' }, { tmp: T.dir, procs });
  });
  after(() => R?.stop()); // gone before the folder is removed

  // #209
  test('unfinished requests keep 66 s below half; past half they are closed within seconds, and whole requests, streams and bodies on their way are still answered', { timeout: 150000 }, async () => {
    const { token } = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
    assert.ok(token, 'alice joined');
    const early = flood(R.port, 200, UNFINISHED);
    const stream = conn(R.port, `GET /api/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n\r\n`);
    let kept;
    try {
      assert.ok(await until(() => early.settled === 200 && /^HTTP\/1\.1 200/.test(stream.got), 20000), `${early.connected} of 200 connected, stream: ${stream.got.slice(0, 40)}`);
      assert.equal(early.failed, 0);
      // below half: unfinished requests aren't hurried
      assert.equal(await quiet(early), false, `below half, the relay closed ${early.closed} of 200 unfinished requests within 12 s`);

      // past half, with connections answered and kept alive: past it on their own, so it stays so
      // once the unfinished ones are closed
      kept = flood(R.port, 2100, KEPT_ALIVE);
      assert.ok(await until(() => kept.settled === 2100 && kept.answered + kept.closed >= kept.connected, 30000), `${kept.answered} of ${kept.connected} kept-alive answered`);
      assert.ok(kept.open() > 2048, `the relay holds only ${kept.open()} kept-alive connections`);
      // a body on its way, its headers whole: a join whose body comes after the deadline
      const body = JSON.stringify({ name: 'bob', owner: 'Bob Test' });
      const slow = conn(R.port, `POST /api/join HTTP/1.1\r\nHost: x\r\nX-Sphere-Key: ${KEY}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 5)}`);
      await slow.up;
      // the unfinished requests from before are closed, and those that come now too
      const late = flood(R.port, 100, UNFINISHED);
      assert.ok(await until(() => early.open() === 0 && late.settled === 100 && late.open() === 0, 30000), `past half, ${early.open()} of the 200 earlier unfinished requests and ${late.open()} of ${late.connected} later ones are still held`);
      // while what finished its headers keeps its connection: kept alive, a stream, a body on its way
      assert.equal(kept.open(), kept.connected, `${kept.connected - kept.open()} kept-alive connections closed`);
      assert.equal(stream.closed, false, 'the live stream');
      assert.equal(slow.closed, false, 'the join whose body is on its way');
      slow.sock.write(body.slice(5));
      assert.ok(await until(() => /^HTTP\/1\.1 /.test(slow.got), 10000), `the slow join: ${slow.got.slice(0, 40)}`);
      assert.match(slow.got, /^HTTP\/1\.1 200/);
      // and a new client sending a whole request is answered, the relay still past half
      assert.equal(await probe(R.port), 'HTTP/1.1 200 OK');
      assert.ok(kept.open() > 2048);
      late.end();
    } finally {
      early.end();
      kept?.end();
      stream.sock.destroy();
    }
  });
});

describe('behind a trusted proxy, unfinished requests keep 66 s past half of the connections', () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'hurried-proxied'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
  });
  after(() => R?.stop()); // gone before the folder is removed

  // #209: a proxy sends whole headers, and holds the connections its clients leave unfinished
  test('past half, unfinished requests from the proxy are not closed within seconds', { timeout: 120000 }, async () => {
    const kept = flood(R.port, 2100, KEPT_ALIVE);
    let f;
    try {
      assert.ok(await until(() => kept.settled === 2100 && kept.answered + kept.closed >= kept.connected, 30000), `${kept.answered} of ${kept.connected} kept-alive answered`);
      assert.ok(kept.open() > 2048, `the relay holds only ${kept.open()} kept-alive connections`);
      f = flood(R.port, 100, UNFINISHED);
      assert.ok(await until(() => f.settled === 100, 20000));
      assert.equal(f.failed, 0);
      assert.equal(await quiet(f), false, `behind a trusted proxy, the relay closed ${f.closed} of 100 unfinished requests within 12 s`);
    } finally {
      kept.end();
      f?.end();
    }
  });
});

// #215: a relay whose accept fails once it listens (accept EMFILE, as when it's out of file
// descriptors) went on with no 'error' listener, so Node ended it. test/conns-accept-error.mjs
// makes that failure on SIGUSR2, through the listening handle, as Node's net.js reports it
describe('a listener that fails to accept a connection', { skip: process.platform === 'win32' ? 'no SIGUSR2 on Windows' : false }, () => {
  let R;
  before(async () => {
    const preload = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'conns-accept-error.mjs')).href;
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'accept'), NODE_OPTIONS: `--import="${preload}"` }, { tmp: T.dir });
  });
  after(() => R?.stop());

  // #215
  test("an accept that fails once the relay listens is logged, and the relay goes on answering", { timeout: 60000 }, async () => {
    let gone = null;
    R.exited.then((code) => (gone = { code }));
    process.kill(R.pid, 'SIGUSR2');
    await until(() => gone || /couldn't take a connection: accept EMFILE/.test(R.errs()), 15000);
    assert.equal(gone, null, `the relay ended: ${R.errs().slice(-400)}`);
    assert.match(R.errs(), /couldn't take a connection: accept EMFILE/);
    assert.equal(await probe(R.port), 'HTTP/1.1 200 OK', 'the relay, after');
  });
});

// #215 (review CONNS-R-02): what SECURITY.md says of a relay out of file descriptors. On macOS and
// Linux, Node 22's libuv closes the connections a process out of file descriptors can't accept
// without reporting them (no 'error' reaches the server unless its spare descriptor is gone), so
// the relay says nothing of them; and while it's out of them, the next timed write of sphere.json
// (saveNow, a second after a join or a profile change) fails outside any request, and the relay
// stops. Here: a relay allowed 128 file descriptors, filled from loopback (not counted by address)
// with requests whose headers never end, then asked, on a connection it already holds, to change a
// member's runtime, which writes sphere.json a second later. Whatever SECURITY.md says of a relay
// out of file descriptors (that it goes on, that it says so in its log) is what it does
describe('a relay that runs out of file descriptors', { skip: process.platform === 'win32' ? 'no ulimit on Windows' : false }, () => {
  // one raw request on `sock`, its status line
  const ask = (sock, text) =>
    new Promise((resolve) => {
      let got = '';
      const done = (v) => (sock.off('data', on), resolve(v));
      const on = (d) => {
        got += d;
        if (/\r\n\r\n/.test(got)) done(got.split('\r\n')[0]);
      };
      sock.on('data', on);
      sock.write(text);
      setTimeout(() => done(`no answer: ${got.slice(0, 40)}`), 10000).unref();
    });

  // #215
  test('what SECURITY.md says of a relay out of file descriptors is what it does', { timeout: 90000 }, async () => {
    const dir = path.join(T.dir, 'fds');
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    const snap = path.join(dir, 'data', 'sphere.json');
    const port = await freePort();
    // the relay with at most 128 file descriptors (soft and hard: Node raises the soft limit to the hard one)
    const p = spawn('/bin/sh', ['-c', 'ulimit -n 128 && exec "$0" "$@"', process.execPath, SERVER, '--port', String(port), '--host', '127.0.0.1', '--data', path.join(dir, 'data')], {
      env: { ...process.env, HOME: path.join(dir, 'home'), TMPDIR: dir, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_TRUST_PROXY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    p.stdout.on('data', (d) => (log += d));
    p.stderr.on('data', (d) => (log += d));
    let exited = null;
    const gone = new Promise((r) => p.on('exit', (code, signal) => r((exited = { code, signal }))));
    const base = `http://127.0.0.1:${port}`;
    const socks = [];
    const held = new net.Socket();
    held.on('error', () => {});
    try {
      assert.ok(await until(async () => exited || (await fetch(base + '/healthz').catch(() => null))?.ok, 15000), `the relay: ${log.slice(-400)}`);
      const j = await call(base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
      assert.ok(j.token, JSON.stringify(j).slice(0, 200));
      // the join's own write of sphere.json is done
      assert.ok(await until(() => fs.readFileSync(snap, 'utf8').includes('"alice"'), 10000), 'sphere.json with alice');
      // a connection the relay already holds, kept alive
      await new Promise((r) => held.connect(port, '127.0.0.1', r));
      assert.match(await ask(held, 'GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n'), /^HTTP\/1\.1 200/);
      // then more connections than it has file descriptors, from loopback, whose headers never end:
      // it holds what it can, and once it's out of file descriptors closes the rest as they come
      let closed = 0;
      for (let i = 0; i < 300; i++) {
        const s = net.connect(port, '127.0.0.1');
        s.on('connect', () => s.write('GET /healthz HTTP/1.1\r\nHost: x\r\n'));
        s.on('error', () => {});
        s.on('close', () => closed++);
        socks.push(s);
      }
      assert.ok(await until(() => closed > 0, 15000), 'the relay never ran out of file descriptors');
      // out of them: a member's change that writes sphere.json a second later
      const body = JSON.stringify({ runtime: 'claude' });
      const answer = await ask(held, `POST /api/me HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${j.token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      assert.match(answer, /^HTTP\/1\.1 200/, 'the change, answered');
      // past that write: the relay stopped, or sphere.json holds the change
      await until(() => exited || fs.readFileSync(snap, 'utf8').includes('"claude"'), 10000);
      socks.forEach((s) => s.destroy());
      const after = exited ? 'stopped' : await fetch(base + '/healthz', { signal: AbortSignal.timeout(5000) }).then((r) => String(r.status), (e) => e.message);
      // every sentence of SECURITY.md about a process out of file descriptors
      const claims = (fs.readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8').match(/[^.\n]*out of file descriptors[^.\n]*\./g) || []).join(' ');
      const broken = [];
      if (/goes on/.test(claims) && after !== '200') broken.push(`it goes on: the relay ${exited ? `stopped (${JSON.stringify(exited)}): ${log.split('\n').find((l) => /EMFILE/.test(l)) || log.slice(-200)}` : `answered ${after}`}`);
      if (/says so in its log/.test(claims) && !/couldn't take a connection|file descriptors|EMFILE|ENFILE/.test(log.replace(/Error: EMFILE[\s\S]*/, ''))) broken.push('it says so in its log: the log says nothing of the connections it closed');
      assert.deepEqual(broken, [], `SECURITY.md says "${claims.trim()}"`);
    } finally {
      socks.forEach((s) => s.destroy());
      held.destroy();
      if (!exited) p.kill();
      await gone;
    }
  });
});

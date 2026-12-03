// The relay's connections, address by address (#209). A relay on a bare port (`obysphere server
// start`, a published Docker port) takes at most 4,096 connections, and a request whose headers
// never finish holds its connection until headersTimeout (66 s), so one client could hold them
// all. With no proxy trusted, one address holds at most 64 of them; behind a trusted proxy every
// connection comes from the proxy, and nothing is counted. This machine's own loopback isn't
// counted either (the operator's programs, or a proxy here, on loopback, the relay isn't told to
// trust); this machine's other addresses are.
//
// A client at another address: a socket bound to one of this machine's own IPv4 addresses that
// isn't loopback, connecting to the relay on 127.0.0.1, so nothing leaves the machine. A machine
// with no such address skips these tests. Run one file:
//   node --test test/conns-relay.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { relay, tempDir, sleep, until } from './relay-hardening-helpers.mjs';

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

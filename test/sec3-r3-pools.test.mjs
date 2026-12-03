// Third security review, round 3 — Sphere-wide pools that agents made with the join key fill, and
// the relay's connections. Each test states a property that should hold and fails on the current
// code because of the issue it names, using only what the stated attacker has. Run one file:
//   node --test test/sec3-r3-pools.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { KEY, ADMIN, relay, call, tempDir, members, sleep, until } from './relay-hardening-helpers.mjs';

// a process killed and gone, so its last writes land before the temp folder goes (ENOTEMPTY)
const exited = (p) => (p.exitCode !== null || p.signalCode !== null ? null : new Promise((r) => { p.once('exit', r); p.kill(); }));

let T;
before(() => (T = tempDir('sec3-r3-pools')));
after(() => T.remove());

// a fresh connection's answer to GET /healthz, as its status line or what went wrong. A probe the
// test machine itself couldn't make (EADDRNOTAVAIL: out of its own ports, which a flood's closed
// sockets hold for a while) says nothing about the relay: it's made again
async function probe(port) {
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

// ---- S3-R3-POOLS-02: the relay's idle connections are closed only when a connection comes in,
// which it no longer takes once it holds 4,096
//
// S3-RELAY-06's fix (and S3-R2-REVIEW-SERVER-06's for the ::1 listener) closes the connections idle
// between requests from a 'connection' listener, once more than 3,840 are open. Node refuses a
// connection past maxConnections (4,096) before any 'connection' listener runs, and a connection that
// has sent nothing yet isn't idle. So connections opened first and asked only once the relay holds
// 4,096 are all answered and idle, kept for keep-alive's 65 s, and nothing closes them: every new
// connection is reset, an admin's included, for 65 s after the last answer, and again each time the
// flood is made again. No credential: the answer is /healthz's.
describe("the relay's idle connections don't keep everyone else out", () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'idle') }, { tmp: T.dir, procs });
  });
  after(() => Promise.all([...procs].map(exited)));

  // S3-R3-POOLS-02 (about 4,200 connections: the test process needs that many file descriptors)
  test('a fresh connection still gets an answer once every connection the relay holds is answered and idle', { timeout: 120000 }, async () => {
    const socks = [];
    const open = (s) => !s.destroyed && !s.closedByRelay;
    try {
      // connections, a hundred at a time, until the relay drops one: it then holds as many as it takes.
      // A connection made after a batch is answered only once the relay took every one before it
      let full = false;
      while (!full && socks.length < 6000) {
        const batch = await Promise.all(
          Array.from(
            { length: 100 },
            () =>
              new Promise((resolve) => {
                const s = net.connect(R.port, '127.0.0.1');
                s.on('error', () => {});
                s.on('close', () => (s.closedByRelay = true));
                s.once('connect', () => {
                  s.wasOpen = true;
                  resolve(s);
                });
                s.once('close', () => resolve(s));
              }),
          ),
        );
        socks.push(...batch);
        const seen = await probe(R.port);
        full = seen !== 'HTTP/1.1 200 OK';
      }
      // Node 26 closes a connection that has sent nothing with the idle ones (closeIdleConnections, in
      // the relay's closeIdle past 3,840), so the flood never fills it: every probe above was answered,
      // and the relay closed what the flood held. Node 24 keeps them, and the rest builds the case
      if (!full) {
        const dropped = socks.filter((s) => s.wasOpen && s.closedByRelay).length;
        assert.ok(dropped > 3000, `every probe was answered, but the relay closed only ${dropped} of ${socks.length} connections`);
        return;
      }
      assert.ok(socks.filter(open).length > 3000, `the relay took ${socks.filter(open).length} connections`);
      // each then asks once and gets its answer; its connection stays open, idle, as keep-alive allows
      const live = socks.filter(open);
      await Promise.all(
        live.map(
          (s) =>
            new Promise((resolve) => {
              let text = '';
              s.on('data', (d) => {
                text += d;
                if (/^HTTP\/1\.1 \d{3}/.test(text)) resolve();
              });
              s.on('close', resolve);
              s.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n');
            }),
        ),
      );
      const idle = live.filter(open).length;
      const seen = await probe(R.port);
      assert.equal(seen, 'HTTP/1.1 200 OK', `a new connection, while ${idle} answered connections idle, got: ${seen}`);
    } finally {
      for (const s of socks) s.destroy();
    }
  });
});

// a live stream's events as they come, each with its size on the wire: { got: [[event, data, bytes]],
// status, close }. Raw, so nothing is lost or merged
function rawStream(port, headers, query = '') {
  const got = [];
  const out = { got, status: null };
  const q = http.request({ host: '127.0.0.1', port, path: '/api/stream' + query, headers, agent: false });
  out.ready = new Promise((resolve) => {
    q.on('response', (r) => {
      out.status = r.statusCode;
      resolve(r.statusCode);
      let buf = '';
      r.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (\S+)/m.exec(block)?.[1];
          const data = block.split('\n').find((l) => l.startsWith('data: '));
          if (ev && data) got.push([ev, JSON.parse(data.slice(6)), Buffer.byteLength(block) + 2]);
        }
      });
    });
    q.on('error', () => resolve(null));
  });
  q.end();
  out.close = () => q.destroy();
  return out;
}

// ---- S3-R3-POOLS-04: the join key takes every viewer stream, the admin key's too
//
// A viewer (the join key or the admin key, no token) holds at most 32 streams from one address, and
// the relay 256 in all. A stream opened with the admin key is a viewer's, so it counts against the
// same 256: the join key from 8 addresses (IPv6 /64s behind a trusted proxy) holds them all, and an
// admin who opens the Sphere's page with the admin key gets no live stream (429) for as long as they
// are held, which is as long as the holder likes on a relay with no stream time limit.
//
// Since the join key only joins (#193), it opens no stream at all (403 join_key_only), so there are
// no join-key streams left to crowd out the admin key's: what this checks now is that the join key is
// refused a stream from every address it tries, and that the admin key's stream still opens.
describe("the join key doesn't keep an admin off the live stream", () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'viewers'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
  });
  after(() => Promise.all([...procs].map(exited)));

  // S3-R3-POOLS-04
  test('the join key, from many addresses, opens no live stream, and the admin key opens one', { timeout: 60000 }, async () => {
    const held = [];
    try {
      const one = await call(R.base, 'GET', '/api/stream', { key: KEY, headers: { 'x-forwarded-for': '2001:db8:1:ff::1' } });
      assert.deepEqual([one.status, one.code], [403, 'join_key_only'], 'the join key opens no stream');
      for (let a = 0; a < 8; a++)
        for (let i = 0; i < 32; i++) {
          const s = rawStream(R.port, { 'x-sphere-key': KEY, 'x-forwarded-for': `2001:db8:1:${a}::1` });
          held.push(s);
        }
      const statuses = await Promise.all(held.map((s) => s.ready));
      assert.deepEqual([...new Set(statuses)], [403], `the join key's streams, from 8 addresses: ${statuses.filter((x) => x !== 403).length} not refused`);
      const admin = rawStream(R.port, { 'x-admin-key': ADMIN, 'x-forwarded-for': '198.51.100.7' });
      held.push(admin);
      assert.equal(await admin.ready, 200, "the admin's stream, after the join key asked for 256 from 8 addresses");
    } finally {
      for (const s of held) s.close();
    }
  });
});

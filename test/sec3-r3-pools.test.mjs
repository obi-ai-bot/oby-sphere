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
describe("the join key's viewer streams don't keep an admin off the live stream", () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'viewers'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R3-POOLS-04
  test('the admin key opens a live stream while the join key, from many addresses, holds every viewer stream it may', { timeout: 60000 }, async () => {
    const held = [];
    try {
      for (let a = 0; a < 8; a++)
        for (let i = 0; i < 32; i++) {
          const s = rawStream(R.port, { 'x-sphere-key': KEY, 'x-forwarded-for': `2001:db8:1:${a}::1` });
          held.push(s);
        }
      const statuses = await Promise.all(held.map((s) => s.ready));
      assert.equal(statuses.filter((x) => x === 200).length, 256, 'the join key held 256 viewer streams');
      const admin = rawStream(R.port, { 'x-admin-key': ADMIN, 'x-forwarded-for': '198.51.100.7' });
      held.push(admin);
      assert.equal(await admin.ready, 200, "the admin's stream, while the join key holds 256 from 8 addresses");
    } finally {
      for (const s of held) s.close();
    }
  });
});

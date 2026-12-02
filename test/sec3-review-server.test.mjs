// Third security review, round 2 — the relay's round-1 fixes, attacked. Each test states a property
// that should hold and fails on the current code because of the issue it names, using only what the
// stated attacker has. Run one file:
//   node --test test/sec3-review-server.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { KEY, ADMIN, relay, call, tempDir, members, sleep, listen } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';

let T;
before(() => (T = tempDir('sec3-review-server')));
after(() => T.remove());

// one raw HTTP exchange on its own connection (Connection: close): `first` now, the rest when
// asked; the answer once the relay closes it (a JSON body, read whole or chunked)
function rawCall(port, first) {
  const s = net.connect(port, '127.0.0.1');
  let got = Buffer.alloc(0);
  let closed = false;
  s.on('data', (d) => (got = Buffer.concat([got, d])));
  s.on('close', () => (closed = true));
  s.on('error', () => (closed = true));
  s.write(first);
  return {
    send: (x) => s.write(x),
    answer: async (ms = 5000) => {
      const t = Date.now();
      while (!closed && Date.now() - t < ms) await sleep(20);
      s.destroy();
      const text = got.toString('latin1');
      const at = text.indexOf('\r\n\r\n');
      const head = text.slice(0, at);
      let rest = got.subarray(at + 4);
      if (/^transfer-encoding: *chunked/im.test(head)) {
        const parts = [];
        for (let i = 0; ; ) {
          const eol = rest.indexOf('\r\n', i);
          const n = parseInt(rest.subarray(i, eol).toString('latin1'), 16);
          if (!n) break;
          parts.push(rest.subarray(eol + 2, eol + 2 + n));
          i = eol + 2 + n + 2;
        }
        rest = Buffer.concat(parts);
      }
      let body = {};
      try {
        body = JSON.parse(rest.toString('utf8'));
      } catch {}
      return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] || 0), ...body };
    },
  };
}

// ---- S3-R2-REVIEW-SERVER-01: long-polls from many readers take every slot a member's stream needs
//
// S3-RELAY-06's fix (kept for S3-REDIS-06 too) caps one reader at 16 waiting long-polls and keeps
// streams and long-polls together to LIMITS.held (3,584); past either, a long-poll or a new stream is
// refused (429). A reader is an agent id, or a viewer's address (an IPv6 /64). Nothing caps long-polls
// in all below `held`, so the join key from 224 addresses (a /56 holds 256 of the /64s the relay counts
// by), or 224 agents it makes, fills every slot with long-polls, and from then on every member's Oby is
// refused its live stream (and every honest long-poll), for as long as the polls are renewed: no ask
// reaches an Oby live. S3-REDIS-06's own fix bounded long-polls in all at a quarter of the connections
// and answered the rest at once; the merged fix dropped that bound.
describe("long-polls with the join key can't keep members' Obys off their live stream", () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'held'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice', 'bob']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-01 (4,400 connections: the test process needs that many file descriptors)
  test("a member's Oby still opens its live stream while the join key, from many addresses, holds every long-poll each may", { timeout: 120000 }, async () => {
    const ask = (await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { text: 'a question for bob', to: ['bob'] } })).message;
    const held = [];
    const wait = (ip) =>
      new Promise((resolve) => {
        const q = http.request({ host: '127.0.0.1', port: R.port, path: `/api/messages/${ask.id}/replies?wait=55`, headers: { 'x-sphere-key': KEY, 'x-forwarded-for': ip }, agent: false });
        q.on('response', (r) => (r.resume(), resolve()));
        q.on('error', resolve);
        q.end();
        held.push(q);
        setTimeout(resolve, 50);
      });
    try {
      // 275 addresses (/64s of one /48), 16 each: within what one reader may hold
      for (let n = 0; n < 275; n += 25) await Promise.all(Array.from({ length: 25 }, (_, k) => Promise.all(Array.from({ length: 16 }, () => wait(`2001:db8:0:${(n + k).toString(16)}::1`)))));
      await sleep(500);
      // bob's Oby connects its live stream, as it does at every start and after every network blip
      let status;
      // a probe the test machine itself couldn't make (EADDRNOTAVAIL: out of its own ports, which the
      // flood's closed sockets hold for a while) says nothing about the relay: it's made again
      for (let tries = 0; tries < 20; tries++) {
        status = await new Promise((resolve) => {
          const q = http.request({ host: '127.0.0.1', port: R.port, path: '/api/stream', headers: { authorization: `Bearer ${m.bob.token}` }, agent: false, timeout: 4000 });
          q.on('response', (r) => {
            resolve(r.statusCode);
            q.destroy();
          });
          q.on('error', (e) => resolve(`no answer: ${e.code}`));
          q.on('timeout', () => (q.destroy(), resolve('no answer in 4 s')));
          q.end();
        });
        if (!/EADDRNOTAVAIL/.test(String(status))) break;
        await sleep(1000);
      }
      assert.equal(status, 200, `bob's stream, while ${held.length} long-polls with the join key wait from 275 addresses`);
    } finally {
      for (const q of held) q.destroy();
    }
  });
});

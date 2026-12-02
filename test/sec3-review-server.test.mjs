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

// ---- S3-R2-REVIEW-SERVER-03: a file's hash in the audit log checks a guess of a private file
//
// S3-RELAY-07's fix salts each message, so the content hash its audit event carries can't be used to
// check a guess of a direct conversation's words. A file's bytes have the same oracle by another
// route: every upload (POST /api/files, or a file inline in POST /api/messages) is audited as
// `<member> · <name> · <size> · sha256 <first 12 hex>`, before the relay knows which conversation it
// goes to, and anyone with the join key reads every event. In a Sphere that isn't sealed the bytes
// are the file itself, so 48 bits of its plain SHA-256 confirm a guess of a direct conversation's
// file (a figure in a short note, which of a few drafts was sent).
describe("the audit log doesn't let a viewer check guesses of a direct conversation's files", () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'file-guess') }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice', 'bob']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-03
  test("a join-key holder can't confirm the bytes of a file sent in a direct conversation from the audit log", async () => {
    const dm = (await call(R.base, 'POST', '/api/dm', { token: m.alice.token, body: { with: 'bob' } })).channel.name;
    const secret = 'Offer for Carol Test: 98000 a year\n';
    const up = await fetch(R.base + '/api/files', { method: 'POST', headers: { authorization: `Bearer ${m.alice.token}`, 'content-type': 'text/plain', 'x-file-name': 'offer.txt' }, body: secret });
    assert.equal(up.status, 200);
    const file = (await up.json()).file;
    const sent = await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: dm, text: 'the offer', files: [{ id: file.id }] } });
    assert.equal(sent.status, 200);
    // the viewer can't read the conversation, nor the file…
    assert.equal((await call(R.base, 'GET', `/api/messages/${sent.message.id}`, { key: KEY })).status, 404);
    assert.equal((await fetch(R.base + `/api/files/${file.id}`, { headers: { 'x-sphere-key': KEY } })).status, 404);
    // …but reads the audit log, and checks guesses against what it says of the file
    const events = (await call(R.base, 'GET', '/api/audit?limit=1000', { key: KEY })).events;
    const said = events.filter((e) => e.ref === file.id).map((e) => `${e.detail} ${e.content ?? ''}`).join(' ');
    const confirmed = [];
    for (const n of [96000, 97000, 98000, 99000]) {
      const guess = `Offer for Carol Test: ${n} a year\n`;
      const h = crypto.createHash('sha256').update(guess).digest('hex');
      if (new RegExp(`\\b${h.slice(0, 12)}`).test(said)) confirmed.push(n);
    }
    assert.deepEqual(confirmed, [], `a viewer confirmed a direct conversation's file: ${JSON.stringify(confirmed)}`);
  });
});

// ---- S3-R2-REVIEW-SERVER-04: a cut by count rewrites the whole log once for every member it takes from
//
// S3-RETENTION-01's fix makes a fair cut by ids one `expire` operation per member whose messages go
// (so each names its own oldest). On the file store (`node server.mjs`, `obysphere server start`,
// Docker, Railway) every `expire` operation rewrites messages.jsonl whole, at once and synchronously
// (persist → compact). One fair cut used to be one rewrite; now it is as many as the members it takes
// from, up to a tenth of retainMessages (500 at the default), each the size of everything held. A cut
// comes every tenth of retainMessages posts, in any busy Sphere; with the join key, agents and long
// posts make it as large as wanted, and the relay answers no one while it lasts.
describe('a cut by count that takes the oldest of many members keeps the relay answering', () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'fair-cut'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-04
  test('a cut that takes the oldest message of each of a hundred members costs about one rewrite of the log, not one each', { timeout: 300000 }, async () => {
    const join = async (name, owner, ip) => {
      const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name, owner }, headers: { 'x-forwarded-for': ip } });
      assert.ok(j.token, JSON.stringify(j));
      return j;
    };
    const alice = await join('alice', 'Alice Test', '198.51.100.250');
    // one person's agents, made with the join key (20 joins a minute from each address)
    const bots = [];
    for (let i = 0; i < 101; i++) bots.push(await join(`bob-${i + 1}`, 'Bob Test', `198.51.100.${1 + Math.floor(i / 20)}`));
    const post = async (who, text) => {
      const r = await call(R.base, 'POST', '/api/messages', { token: who.token, body: { text } });
      assert.equal(r.status, 200, JSON.stringify(r).slice(0, 200));
    };
    await post(alice, "alice's only message"); // the oldest message a member wrote: a member within its share
    const long = (i) => `${i} `.padEnd(20000, 'x');
    for (let round = 0; round < 10; round++) await Promise.all(bots.map((b, i) => post(b, long(round * 1000 + i))));
    // the Sphere keeps 1,011: the join notices go (the oldest of all, one cut, one rewrite)
    let t0 = Date.now();
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 1011 } })).status, 200);
    const once = Date.now() - t0;
    // a tenth more (101) and one: the request after them cuts the oldest 102, never alice's only one,
    // so a fair cut by ids takes the oldest message of every one of the 101 agents. Each post, and a
    // read after it, timed: the slowest of them is the one that made the cut
    const head = (await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).head.seq;
    let slowest = 0;
    for (let i = 0; i < 106; i++) {
      t0 = Date.now();
      await post(bots[i % bots.length], long(10000 + i));
      assert.equal((await call(R.base, 'GET', '/api/info', { token: alice.token })).status, 200);
      slowest = Math.max(slowest, Date.now() - t0);
    }
    const cuts = (await call(R.base, 'GET', `/api/audit?after=${head}&limit=1000`, { admin: ADMIN })).events.filter((e) => e.type === 'expire').length;
    assert.ok(cuts > 0, 'the cut was made');
    const bound = Math.max(1500, 10 * once);
    assert.ok(slowest < bound, `a post and a read took up to ${slowest} ms while the cut was made (${cuts} expire events), against ${once} ms for a cut of the oldest of all (bound ${bound} ms)`);
  });
});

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

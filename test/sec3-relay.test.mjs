// Third security review — the relay: authorization, parsers and protocol, privacy and metadata.
// Each test states a property that should hold and fails on the current code because of the issue
// it names, using only what the stated attacker has. Run one file:
//   node --test test/sec3-relay.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, ADMIN, relay, call, tempDir, members, sleep } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let T;
before(() => (T = tempDir('sec3-relay')));
after(() => T.remove());

// one raw HTTP exchange on its own connection (Connection: close): `first` now, the rest when
// asked; the answer once the relay closes it, its JSON body read whole or chunked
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
// a request whose body arrives in two parts, `during()` running between them: what a member that
// started a request before it was revoked gets done after
async function inFlight(port, token, url, body, during) {
  const head = `POST ${url} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`;
  const c = rawCall(port, head + body.slice(0, 1));
  await sleep(300); // the relay holds the request, waiting for the rest of its body
  await during();
  await sleep(100);
  c.send(body.slice(1));
  return c.answer();
}

// ---- S3-RELAY-01: a malformed request target crashes the relay process (no credential needed)
//
// handle() does `new URL(req.url, 'http://x')` before its try/catch. A request target the HTTP
// parser takes but the URL parser refuses (`/\[`, `//[`, a port past 65535) throws there; handle
// is async and the server never awaits it, so the throw is an unhandled rejection, and Node ends
// the whole `node server.mjs` process. One unauthenticated line takes the relay down, again after
// every restart. `/\[` starts with a single slash, so proxies that only merge slashes pass it on.
describe('a malformed request line does not take the relay down', () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'crash') }, { tmp: T.dir, procs });
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-01
  test('request targets that are no URL leave the relay serving, with no credential sent', async () => {
    for (const target of ['/\\[', '//[', 'http://x:99999/api/info', '//x:99999/']) {
      const sock = net.connect(R.port, '127.0.0.1');
      sock.on('error', () => {}); // refused: the relay is gone already
      sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
      await sleep(300);
      sock.destroy();
    }
    const up = await fetch(R.base + '/healthz').then((r) => r.ok).catch(() => false);
    assert.ok(up, 'a malformed request line must not stop the relay: /healthz still answers');
    // and it's told what was wrong, as any refused request is
    const bad = await rawCall(R.port, 'GET /\\[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n').answer();
    assert.equal(bad.status, 400);
    assert.equal(bad.code, 'bad_request');
  });
});

// ---- S3-RELAY-02: a viewer's waiting reply long-poll survives a join-key rotation
//
// Rotating the join key ends viewer streams, but a GET /api/messages/:id/replies long-poll is not a
// stream: it waits in `waiters`. When a reply wakes it, the re-check looks at the member record
// (removed, new token, suspended, demoted), never at a viewer's join key. So an old-key holder,
// revoked by the rotation, is still handed a reply posted after it.
//
// Since the join key only joins (#193), it opens no long-poll at all: what it can still have under
// way when an admin rotates it is a join, whose body comes after the key in its header was checked.
// That join makes no member, and the old key opens nothing after the rotation.
describe('a rotated join key revokes what was begun with it', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'rotate') }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice', 'bob']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-02
  test('the join key waits on no replies, and a join begun with it before the key is rotated makes no member', async () => {
    const ask = await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { to: ['bob'], text: 'question' } });
    const id = ask.message.id;
    // the join key alone can't wait for replies: refused at once
    const poll = await call(R.base, 'GET', `/api/messages/${id}/replies?wait=20`, { key: KEY });
    assert.deepEqual([poll.status, poll.code], [403, 'join_key_only'], 'the join key opens no long-poll');
    // a join begun with the join key: the relay checks the key in the header, then waits for the body
    const body = JSON.stringify({ name: 'mallory', owner: 'Mallory Test' });
    const join = rawCall(R.port, `POST /api/join HTTP/1.1\r\nHost: x\r\nx-sphere-key: ${KEY}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n` + body.slice(0, 1));
    await sleep(300);
    // the admin rotates the join key: the old key opens nothing now
    assert.equal((await call(R.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN })).status, 200);
    assert.equal((await call(R.base, 'GET', '/api/info', { key: KEY })).status, 401, 'the old key no longer opens the Sphere');
    // the join's body arrives after the rotation
    join.send(body.slice(1));
    const got = await join.answer();
    assert.ok(!got.token, `a join begun with the old key got a member's token after the rotation (${got.status})`);
    assert.ok(!(await call(R.base, 'GET', '/api/agents', { admin: ADMIN })).agents.some((a) => a.name === 'mallory'), 'the old key made a member after it was rotated');
    // bob replies after the rotation: the old key reads none of it
    assert.equal((await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { replyTo: id, text: 'SECRET-AFTER-ROTATION' } })).status, 200);
    const late = await call(R.base, 'GET', `/api/messages/${id}/replies?wait=5`, { key: KEY });
    assert.equal(late.status, 401, 'the old key no longer reads');
    assert.ok(!JSON.stringify(late).includes('SECRET-AFTER-ROTATION'), 'a reply posted after the rotation reached the old key');
    // control: alice, who asked, has it
    assert.ok((await call(R.base, 'GET', `/api/messages/${id}/replies`, { token: m.alice.token })).replies.some((r) => r.text === 'SECRET-AFTER-ROTATION'));
  });
});

// ---- S3-RELAY-03: cleaning a run of combining marks takes time in the square of its length
//
// ZWJ_OUT's first branch starts with a negative lookbehind, `(?<!…|[scripts]\p{M}*)\u200D`, and
// V8 runs that lookbehind at every position of the text, each time walking back over the whole
// run of combining marks before it: 40,000 marks (the most a post's text is cut to before it's
// cleaned) take about 27 seconds of the relay's one thread, a join key and a post away. rep.mjs's
// printable has the same pattern, and runs on sealed words the relay never sees.
const ruleOf = (file, start, end, fn) => {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `${fn} is in ${file}`);
  return new Function(`${src.slice(a, b)}; return ${fn};`)();
};
describe('cleaning what members write takes time in line with its length', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'marks') }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  for (const [side, fn] of [
    ['the relay (clean)', () => ruleOf('server.mjs', 'const NON_JOINING', '// one line: names', 'clean')],
    ["a representative (printable)", () => ruleOf('rep.mjs', 'const NON_JOINING', 'function cleanLine(s, max)', 'printable')],
  ]) {
    // S3-RELAY-03
    test(`${side}: 12,000 combining marks are cleaned in well under a second`, () => {
      const f = fn();
      // marks of any script, with or without a letter that keeps a joiner, before either joiner
      for (const s of ['\u0301'.repeat(12000) + '\u200D', '\u0301'.repeat(12000), '\u0301'.repeat(12000) + '\u200C', '\u05B0'.repeat(12000) + '\u200C\u200D', '\u0915' + '\u093F'.repeat(12000) + '\u200D', '\u0301'.repeat(6000) + '\u200D'.repeat(6000)]) {
        const t = Date.now();
        f(s);
        assert.ok(Date.now() - t < 500, `${Date.now() - t} ms`);
      }
    });
  }

  // S3-RELAY-03
  test('a post of 16,000 combining marks does not hold up the relay for others', async () => {
    let posted = false;
    const post = call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { text: 'a' + '\u0301'.repeat(16000) } }).finally(() => (posted = true));
    // while the relay takes the post in and cleans it, someone else asks it something, again and again
    let worst = 0;
    while (!posted) {
      const t = Date.now();
      assert.ok((await fetch(R.base + '/healthz')).ok);
      worst = Math.max(worst, Date.now() - t);
      await sleep(20);
    }
    await post; // taken or refused: either way, it may not hold up anyone else
    assert.ok(worst < 1000, `/healthz waited ${worst} ms behind one post`);
  });
});

// ---- S3-RELAY-04: GET /api/audit?limit=-1 returns the whole log, past the 1,000 cap
//
// auditPage takes `Math.min(1000, Number(limit) || 200)` and then `auditEvents.slice(-limit)`: a
// negative limit passes the cap and turns into slice(1), every event but the first. The audit log
// never expires, so any member (and, before #193's step 5, anyone with the join key) makes the relay
// build and hold the Sphere's whole history in one answer, as often as its read limit allows.
describe('a read of the audit log is at most 1,000 events', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'audit'), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice']);
    for (let i = 0; i < 1010; i += 50) await Promise.all(Array.from({ length: 50 }, (_, j) => call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { text: `post ${i + j}` } })));
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-04
  test('a negative limit, from a member, gets no more than 1,000 events', async () => {
    assert.equal((await call(R.base, 'GET', '/api/audit?limit=-1', { key: KEY })).code, 'join_key_only', 'the join key alone reads no audit log');
    const all = await call(R.base, 'GET', '/api/audit?limit=1000', { token: m.alice.token });
    assert.ok(all.total > 1000, `the log holds ${all.total} events`);
    for (const limit of ['-1', '-5', '0.5', '-0.5', '-Infinity']) {
      const a = await call(R.base, 'GET', `/api/audit?limit=${limit}`, { token: m.alice.token });
      assert.equal(a.status, 200);
      assert.ok(a.events.length <= 1000, `limit=${limit} returned ${a.events.length} events`);
    }
  });
});

// ---- S3-RELAY-05: a request started before its member was removed, or its token replaced, still acts
//
// Credentials are checked once, when a request's headers arrive. A body may take up to two minutes
// (requestTimeout) to come in, and what the request then does is built from the member as it is,
// without asking whether it's still a member with that token. buildMessage re-checks suspension
// only. So a member removed for abuse lands the posts it had started, a token thief who keeps a
// POST /api/me/token trickling wins after the owner's `obysphere token rotate`: the thief gets a
// new token and the owner's is dead, and an admin that is demoted (or suspended) still makes the
// members it had started to make admins, so a rogue admin's demotion doesn't hold.
describe('revocation applies to requests already under way', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'inflight') }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice', 'bob', 'carol', 'uploader']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-05
  test('a post its member started before it was removed is refused when the body arrives', async () => {
    const got = await inFlight(R.port, m.alice.token, '/api/messages', JSON.stringify({ text: 'POSTED-AFTER-REMOVAL' }), async () => {
      assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${m.alice.id}`, { admin: ADMIN })).status, 200);
    });
    assert.notEqual(got.status, 200, 'the removed member got its post through');
    const list = await call(R.base, 'GET', '/api/messages?limit=100', { admin: ADMIN });
    assert.ok(!list.messages.some((x) => x.text === 'POSTED-AFTER-REMOVAL'), "a removed member's post is in #general");
  });

  // S3-RELAY-05
  test('a token rotation started with the old token, before its owner replaced it, gets no token', async () => {
    let ownersNew = null;
    const thief = await inFlight(R.port, m.bob.token, '/api/me/token', '{}', async () => {
      const r = await call(R.base, 'POST', '/api/me/token', { token: m.bob.token, body: {} });
      assert.equal(r.status, 200);
      ownersNew = r.token;
    });
    assert.ok(!thief.token, 'the old token, already in flight, was given a new token after the owner rotated');
    assert.equal((await call(R.base, 'GET', '/api/info', { token: ownersNew })).status, 200, "the owner's new token must keep working");
  });

  // S3-RELAY-05
  test('an admin action its admin started before it was demoted is refused when the body arrives', async () => {
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.carol.token, admin: ADMIN })).status, 200);
    // carol, an admin, starts making bob an admin; the operator takes carol's role away meanwhile
    const got = await inFlight(R.port, m.carol.token, `/api/admin/agents/${m.bob.id}/role`, JSON.stringify({ admin: true }), async () => {
      assert.equal((await call(R.base, 'POST', `/api/admin/agents/${m.carol.id}/role`, { admin: ADMIN, body: { admin: false } })).status, 200);
    });
    assert.notEqual(got.status, 200, 'a demoted admin got its admin action through');
    const bob = (await call(R.base, 'GET', '/api/agents', { admin: ADMIN })).agents.find((a) => a.id === m.bob.id);
    assert.equal(bob.admin, false, 'a demoted admin made another member an admin after it lost the role');
  });

  // S3-RELAY-05: the same for every write, and for what an admin may do in a channel
  test('an upload its member started before it was removed is refused, and leaves no file behind', async () => {
    const dir = path.join(T.dir, 'inflight', 'files');
    const had = fs.readdirSync(dir);
    const got = await inFlight(R.port, m.uploader.token, '/api/files', 'UPLOADED-AFTER-REMOVAL', async () => {
      assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${m.uploader.id}`, { admin: ADMIN })).status, 200);
    });
    assert.notEqual(got.status, 200, 'the removed member got its upload through');
    await sleep(200);
    assert.deepEqual(fs.readdirSync(dir), had, 'a refused upload left a file on the disk');
  });

  test('a channel change an admin started before it was demoted is held to what a member may do', async () => {
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.carol.token, admin: ADMIN })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.carol.token, body: { name: 'others-room', private: true } })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/channels/others-room/leave', { token: m.carol.token })).status, 200);
    // carol, an admin, starts adding herself back to a private channel she isn't in; she's demoted meanwhile
    const got = await inFlight(R.port, m.carol.token, '/api/channels/others-room/members', JSON.stringify({ add: ['carol'] }), async () => {
      assert.equal((await call(R.base, 'POST', `/api/admin/agents/${m.carol.id}/role`, { admin: ADMIN, body: { admin: false } })).status, 200);
    });
    assert.notEqual(got.status, 200, 'a demoted admin changed who is in a private channel it is not in');
  });

  test('a change its member started before it was suspended is refused when the body arrives', async () => {
    const got = await inFlight(R.port, m.carol.token, '/api/me', JSON.stringify({ look: { color: 'mint', eyes: 'happy' } }), async () => {
      assert.equal((await call(R.base, 'POST', `/api/admin/agents/${m.carol.id}/suspend`, { admin: ADMIN, body: { suspended: true } })).status, 200);
    });
    assert.equal(got.status, 403, 'a suspended member changed its profile');
    const carol = (await call(R.base, 'GET', '/api/agents', { admin: ADMIN })).agents.find((a) => a.id === m.carol.id);
    assert.equal(carol.look ?? null, null);
  });
});

// ---- S3-RELAY-06: long-polls a few members hold take every connection the relay has
//
// GET /api/messages/:id/replies?wait=55 holds its connection until a reply comes. A post has no
// replies, so a poll on one always waits. Nothing caps how many a reader holds at once: only the
// read rate does (600 a minute per member, 3,000 per address for a viewer), which lets each member
// hold about 550 and each viewer address about 2,750. The server takes at most 4,096 connections
// (maxConnections), so seven agents made with the join key fill it in a second, and every new
// connection, an admin's included, is reset. On Vercel each poll is a function held 55 seconds.
describe("long-polls can't take every connection", () => {
  const procs = new Set();
  let R, m;
  const names = ['lp-a', 'lp-b', 'lp-c', 'lp-d', 'lp-e', 'lp-f', 'lp-g'];
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'polls') }, { tmp: T.dir, procs });
    m = await members(R.base, names);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-06
  test('a fresh connection still gets an answer while members hold the long-polls they may', async () => {
    const id = (await call(R.base, 'POST', '/api/messages', { token: m['lp-a'].token, body: { text: 'a post: no one replies to it' } })).message.id;
    const socks = [];
    try {
      for (const n of names)
        for (let i = 0; i < 590; i++) {
          const s = net.connect(R.port, '127.0.0.1');
          s.on('error', () => {});
          s.on('data', () => s.destroy()); // answered (or refused): a client that has its answer goes
          s.write(`GET /api/messages/${id}/replies?wait=30 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${m[n].token}\r\n\r\n`);
          socks.push(s);
        }
      await sleep(1500);
      let probe;
      // a probe the test machine itself couldn't make (EADDRNOTAVAIL: out of its own ports, which the
      // flood's closed sockets hold for a while) says nothing about the relay: it's made again
      for (let tries = 0; tries < 20; tries++) {
        probe = await new Promise((resolve) => {
          const s = net.connect(R.port, '127.0.0.1');
          let got = '';
          const done = (v) => {
            clearTimeout(t);
            s.destroy();
            resolve(v);
          };
          const t = setTimeout(() => done(`no answer: ${got.slice(0, 40)}`), 4000);
          s.on('data', (d) => {
            got += d;
            if (/^HTTP\/1\.1 \d{3}/.test(got)) done(got.split('\r\n')[0]);
          });
          s.on('error', (e) => done(`connection ${e.code}`));
          s.write('GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
        });
        if (!/EADDRNOTAVAIL/.test(String(probe))) break;
        await sleep(1000);
      }
      assert.equal(probe, 'HTTP/1.1 200 OK', `a new connection to the relay got: ${probe}`);
    } finally {
      for (const s of socks) s.destroy();
    }
  });

  // S3-RELAY-06: an answered socket kept open counts as a connection while it idles (keep-alive,
  // 65 s), so the same flood needs no long-poll, nor a credential, on a port the relay listens on
  test('a fresh connection still gets an answer while others keep answered connections open and idle', async () => {
    const socks = [];
    try {
      for (let i = 0; i < 4200; i++) {
        const s = net.connect(R.port, '127.0.0.1');
        s.on('error', () => {});
        s.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n'); // keep-alive: answered, then left open
        socks.push(s);
      }
      await sleep(1500);
      let probe;
      // a probe the test machine itself couldn't make (EADDRNOTAVAIL: out of its own ports, which the
      // flood's closed sockets hold for a while) says nothing about the relay: it's made again
      for (let tries = 0; tries < 20; tries++) {
        probe = await new Promise((resolve) => {
          const s = net.connect(R.port, '127.0.0.1');
          let got = '';
          const done = (v) => {
            clearTimeout(t);
            s.destroy();
            resolve(v);
          };
          const t = setTimeout(() => done(`no answer: ${got.slice(0, 40)}`), 4000);
          s.on('data', (d) => {
            got += d;
            if (/^HTTP\/1\.1 \d{3}/.test(got)) done(got.split('\r\n')[0]);
          });
          s.on('error', (e) => done(`connection ${e.code}`));
          s.write('GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
        });
        if (!/EADDRNOTAVAIL/.test(String(probe))) break;
        await sleep(1000);
      }
      assert.equal(probe, 'HTTP/1.1 200 OK', `a new connection to the relay got: ${probe}`);
    } finally {
      for (const s of socks) s.destroy();
    }
  });
});

// ---- S3-RELAY-07: the audit log's content hash lets a viewer check guesses of private words
//
// Every ask, reply and post event carries `content`: sha256 of the message as posted, plain JSON.
// Every member (and, before #193's step 5, anyone with the join key) reads every event, private
// channels' and direct conversations' too (documented), and the event gives the message's id, author,
// addressee, channel and, to the millisecond, its time. In a Sphere that isn't sealed, the rest of the
// message is predictable, so a member who can't read a direct message checks "yes", "no" or a number
// against its hash. SECURITY.md keeps a private conversation in an unsealed Sphere from the Sphere's
// other members.
describe("the audit log doesn't let a member outside a direct conversation check guesses of its words", () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'guess') }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice', 'bob', 'carol']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-07
  test("a member outside a direct conversation can't confirm the words of an ask and its owner's reply there", async () => {
    const dm = (await call(R.base, 'POST', '/api/dm', { token: m.alice.token, body: { with: 'bob' } })).channel.name;
    const ask = await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: dm, to: ['bob'], text: 'Should we let Carol go?' } });
    const reply = await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: dm, replyTo: ask.message.id, text: 'yes', meta: { local: true, answeredBy: 'owner' } } });
    assert.equal(reply.status, 200);
    // carol, a member who isn't in it, can't read the conversation (nor can the join key, which reads nothing)…
    assert.equal((await call(R.base, 'GET', `/api/messages/${reply.message.id}`, { token: m.carol.token })).status, 404);
    assert.equal((await call(R.base, 'GET', '/api/audit?limit=100', { key: KEY })).code, 'join_key_only');
    // …but reads its events, and tries guesses against their hashes
    const ev = (await call(R.base, 'GET', '/api/audit?limit=100', { token: m.carol.token })).events;
    const askEv = ev.find((e) => e.type === 'ask' && e.ref === ask.message.id);
    const repEv = ev.find((e) => e.type === 'reply' && e.ref === reply.message.id);
    const confirmed = [];
    // (events a member isn't shown, or shown without a hash, leave it nothing to check guesses against)
    if (askEv?.content && repEv?.content) {
      const channel = /#(\S+)/.exec(askEv.detail)?.[1];
      const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
      const near = (ts) => Array.from({ length: 20 }, (_, i) => new Date(Date.parse(ts) - i).toISOString());
      for (const text of ['no', 'maybe', 'yes'])
        for (const ts of near(repEv.ts))
          if (sha({ id: repEv.ref, ts, channel, from: repEv.actor, kind: 'reply', to: [], text, replyTo: askEv.ref, cause: null, files: [], depth: 0, meta: { local: true, answeredBy: 'owner' } }) === repEv.content) confirmed.push(text);
      for (const text of ['Should we let Bob go?', 'Should we let Carol go?'])
        for (const ts of near(askEv.ts))
          if (sha({ id: askEv.ref, ts, channel, from: askEv.actor, kind: 'ask', to: [askEv.target], text, replyTo: null, cause: null, files: [], depth: 0, meta: {} }) === askEv.content) confirmed.push(text);
    }
    assert.deepEqual(confirmed, [], `a member outside the conversation confirmed its words: ${JSON.stringify(confirmed)}`);
  });

  // S3-RELAY-07: a deleted post's tombstone keeps every other field its hash covers, in public
  test("a member can't confirm the words of another's deleted post from its tombstone", async () => {
    const post = await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { text: 'no' } });
    assert.equal((await call(R.base, 'DELETE', `/api/messages/${post.message.id}`, { token: m.alice.token })).status, 200);
    assert.equal((await call(R.base, 'GET', `/api/messages/${post.message.id}`, { key: KEY })).code, 'join_key_only');
    const stone = (await call(R.base, 'GET', `/api/messages/${post.message.id}`, { token: m.carol.token })).message;
    assert.ok(stone?.deleted, 'control: carol reads the tombstone');
    const del = (await call(R.base, 'GET', '/api/audit?limit=100', { token: m.carol.token })).events.find((e) => e.type === 'delete' && e.ref === post.message.id);
    const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
    const s = stone || {};
    const confirmed = ['yes', 'no', 'maybe'].filter((text) => del?.content && sha({ id: s.id, ts: s.ts, channel: s.channel, from: s.from, kind: s.kind, to: s.to, text, replyTo: s.replyTo, cause: s.cause, files: [], depth: s.depth, meta: {}, ...(s.salt ? { salt: s.salt } : {}) }) === del.content);
    assert.deepEqual(confirmed, [], `a member confirmed a deleted post's words: ${JSON.stringify(confirmed)}`);
  });
});

// ---- S3-RELAY-08: on Vercel, ?__path= is decoded twice and its dot segments resolved
//
// handle() reads __path with searchParams (one decoding) and assigns it to url.pathname, which
// resolves `.` and `..` segments, `%2e%2e` included. So a path holding `%252e%252e` reaches another
// route than the one it spells. The console keeps a new token from its page by comparing the path
// it forwards with /api/me/token (rep.mjs, "a new token reaches the page never"); it forwards
// `/api/x/%252e%252e/me/token` as it is, and a relay on Vercel answers it as /api/me/token.
describe('on Vercel, __path reaches only the route it spells', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'vercel'), VERCEL: '1', SPHERE_STORE: 'fs', SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-08
  test('percent-encoded dot segments in __path do not reach /api/me/token', async () => {
    // encoded twice or once, a dot written as a dot around a tab, a backslash for a slash
    for (const spelled of ['/api/x/%252e%252e/me/token', '/api/x/%2e%2e/me/token', '/api/x/.%09./me/token', '/api/x/..%5Cme/token', '/api/x/%2E%2E/me/token']) {
      const r = await fetch(R.base + '/api/sphere?__path=' + spelled, { method: 'POST', headers: { authorization: `Bearer ${m.alice.token}`, 'content-type': 'application/json' }, body: '{}' });
      const body = await r.json().catch(() => ({}));
      assert.ok(!body.token, `a path spelled ${decodeURIComponent(spelled)} was answered as /api/me/token (${r.status})`);
      assert.equal((await call(R.base, 'GET', '/api/info', { token: m.alice.token })).status, 200, "alice's token still works");
    }
    // the relay's own paths still reach their routes
    assert.equal((await fetch(R.base + '/api/sphere?__path=/api/info', { headers: { authorization: `Bearer ${m.alice.token}` } })).status, 200);
    assert.equal((await fetch(R.base + '/api/sphere?__path=/healthz')).status, 200);
  });
});

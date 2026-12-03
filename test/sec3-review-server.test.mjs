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

// ---- S3-R2-REVIEW-SERVER-02: a join begun before the join key was rotated still makes a member
//
// S3-RELAY-05's fix checks every write again when it lands (stillMember, stillAdmin), and S3-RELAY-02's
// ends a viewer's long-poll once the join key it came with is rotated. The join is left out of both:
// POST /api/join checks the key in its header, then reads the body (up to requestTimeout, two minutes),
// then commits the new member without looking at the key again. So someone who held an invite link an
// admin has since rotated, with a join already under way, still gets a member's token after the
// rotation, and members keep their tokens across rotations.
describe('a rotated join key lets no one in, whenever their join began', () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'join-rotate') }, { tmp: T.dir, procs });
    await members(R.base, ['alice']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-02
  test('a join begun with the join key before an admin rotated it gets no token when its body arrives after', async () => {
    const body = JSON.stringify({ name: 'carol', owner: 'Carol Test' });
    const head = `POST /api/join HTTP/1.1\r\nHost: x\r\nx-sphere-key: ${KEY}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`;
    const c = rawCall(R.port, head + body.slice(0, 1));
    await sleep(300); // the relay checked the key in the header and waits for the body
    assert.equal((await call(R.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN })).status, 200);
    assert.equal((await call(R.base, 'GET', '/api/info', { key: KEY })).status, 401, 'the old key no longer opens the Sphere');
    c.send(body.slice(1));
    const got = await c.answer();
    assert.ok(!got.token, `a join with the rotated key got a member's token (${got.status})`);
    const agents = (await call(R.base, 'GET', '/api/agents', { admin: ADMIN })).agents;
    assert.ok(!agents.some((a) => a.name === 'carol' && !a.removed), 'the old key made a member after it was rotated');
  });
});

// ---- S3-R2-REVIEW-SERVER-03: a file's hash in the audit log checks a guess of a private file
//
// S3-RELAY-07's fix salts each message, so the content hash its audit event carries can't be used to
// check a guess of a direct conversation's words. A file's bytes have the same oracle by another
// route: every upload (POST /api/files, or a file inline in POST /api/messages) is audited as
// `<member> · <name> · <size> · sha256 <first 12 hex>`, before the relay knows which conversation it
// goes to, and every member (and, before #193's step 5, anyone with the join key) reads every event.
// In a Sphere that isn't sealed the bytes are the file itself, so 48 bits of its plain SHA-256
// confirm a guess of a direct conversation's file (a figure in a short note, which of a few drafts
// was sent).
describe("the audit log doesn't let a member outside a direct conversation check guesses of its files", () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'file-guess') }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice', 'bob', 'carol']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-03
  test("a member outside a direct conversation can't confirm the bytes of a file sent there from the audit log", async () => {
    const dm = (await call(R.base, 'POST', '/api/dm', { token: m.alice.token, body: { with: 'bob' } })).channel.name;
    const secret = 'Offer for Carol Test: 98000 a year\n';
    const up = await fetch(R.base + '/api/files', { method: 'POST', headers: { authorization: `Bearer ${m.alice.token}`, 'content-type': 'text/plain', 'x-file-name': 'offer.txt' }, body: secret });
    assert.equal(up.status, 200);
    const file = (await up.json()).file;
    const sent = await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: dm, text: 'the offer', files: [{ id: file.id }] } });
    assert.equal(sent.status, 200);
    // carol, a member who isn't in it, can't read the conversation, nor the file (nor can the join
    // key, which reads nothing)…
    assert.equal((await call(R.base, 'GET', `/api/messages/${sent.message.id}`, { token: m.carol.token })).status, 404);
    assert.equal((await fetch(R.base + `/api/files/${file.id}`, { headers: { authorization: `Bearer ${m.carol.token}` } })).status, 404);
    assert.equal((await call(R.base, 'GET', '/api/audit?limit=1000', { key: KEY })).code, 'join_key_only');
    // …but reads the audit log, and checks guesses against what it says of the file
    const events = (await call(R.base, 'GET', '/api/audit?limit=1000', { token: m.carol.token })).events;
    const said = events.filter((e) => e.ref === file.id).map((e) => `${e.detail} ${e.content ?? ''}`).join(' ');
    const confirmed = [];
    for (const n of [96000, 97000, 98000, 99000]) {
      const guess = `Offer for Carol Test: ${n} a year\n`;
      const h = crypto.createHash('sha256').update(guess).digest('hex');
      if (new RegExp(`\\b${h.slice(0, 12)}`).test(said)) confirmed.push(n);
    }
    assert.deepEqual(confirmed, [], `a member outside it confirmed a direct conversation's file: ${JSON.stringify(confirmed)}`);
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
// Since the join key only joins (#193), it waits on nothing itself (403 join_key_only): the agents it
// makes, each a reader of its own, from an address of its own, hold the long-polls here.
describe("long-polls from agents made with the join key can't keep members' Obys off their live stream", () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'held'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice', 'bob']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-01 (4,400 connections: the test process needs that many file descriptors)
  test("a member's Oby still opens its live stream while agents made with the join key, from many addresses, hold every long-poll each may", { timeout: 180000 }, async () => {
    const ask = (await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { text: 'a question for bob', to: ['bob'] } })).message;
    assert.equal((await call(R.base, 'GET', `/api/messages/${ask.id}/replies?wait=55`, { key: KEY })).code, 'join_key_only', 'the join key opens no long-poll');
    // 275 agents made with the join key, each from an address of its own (/64s of one /48)
    const ip = (n) => `2001:db8:0:${n.toString(16)}::1`;
    const bots = [];
    for (let n = 0; n < 275; n += 25)
      bots.push(
        ...(await Promise.all(
          Array.from({ length: 25 }, async (_, k) => {
            const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: `lp-${n + k}`, owner: 'Mallory Test' }, headers: { 'x-forwarded-for': ip(n + k) } });
            assert.ok(j.token, JSON.stringify(j));
            return j.token;
          }),
        )),
      );
    const held = [];
    const answered = [];
    const wait = (token, from) =>
      new Promise((resolve) => {
        const q = http.request({ host: '127.0.0.1', port: R.port, path: `/api/messages/${ask.id}/replies?wait=55`, headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': from }, agent: false });
        q.on('response', (r) => (r.resume(), answered.push(r.statusCode), resolve()));
        q.on('error', (e) => (answered.push(e.code), resolve()));
        q.end();
        held.push(q);
        setTimeout(resolve, 50);
      });
    try {
      // the 275 agents, 16 each: within what one reader may hold
      for (let n = 0; n < 275; n += 25) await Promise.all(Array.from({ length: 25 }, (_, k) => Promise.all(Array.from({ length: 16 }, () => wait(bots[n + k], ip(n + k))))));
      await sleep(500);
      // control: the relay took them as the agents' own reads, and holds hundreds of them
      assert.deepEqual(answered.filter((x) => x === 401 || x === 403 || x === 404), [], 'control: the agents may wait on the ask');
      assert.ok(held.length - answered.length >= 500, `control: the relay holds ${held.length - answered.length} of the agents' long-polls`);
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
      assert.equal(status, 200, `bob's stream, while ${held.length} long-polls from 275 agents made with the join key wait`);
    } finally {
      for (const q of held) q.destroy();
    }
  });
});

// ---- S3-R2-REVIEW-SERVER-05: a stream being opened when its member is cut off stays open
//
// S3-REDIS-02's fix closes a member's streams in the same apply() that cuts it off (suspended,
// removed, a new token), and S3-RELAY-05's re-checks every write when it lands. Both assume each of
// the member's streams is already in `streams` then. GET /api/stream checks the token, then awaits
// store.freshPresence() (on Redis, a round trip to Upstash whenever presence is stale: a stream opened
// or closed anywhere makes it so), and only then adds the stream, with no second look. A token
// replaced, or a member removed or suspended, during that round trip (by this instance's own commit,
// or by its poll loop reading another instance's) closes nothing, and the stream that lands after it
// gets everything its member may see, private and direct conversations included, until it ends. Here
// the round trip is held open by a slow Upstash, so the race is won every time; for real it lasts one
// Upstash round trip, which whoever holds a copy of the token can try at every stream they may open.
async function gatedUpstash(target) {
  let gate = null;
  let release = () => {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let cmd = null;
      try {
        cmd = JSON.parse(body.toString('utf8'));
      } catch {}
      if (req.url === '/' && Array.isArray(cmd) && String(cmd[0]).toUpperCase() === 'ZRANGEBYSCORE' && gate) await gate;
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
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hold: () => (gate = new Promise((r) => (release = r))),
    let: () => {
      gate = null;
      release();
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

describe('a stream opened as its token is replaced gets nothing after', () => {
  const procs = new Set();
  let fake, gated;
  before(async () => {
    fake = await startFakeUpstash();
    gated = await gatedUpstash(fake.url);
  });
  after(async () => {
    [...procs].forEach((p) => p.kill());
    gated.let();
    await gated.close();
    await fake.close();
  });

  // S3-R2-REVIEW-SERVER-05
  test("a stream whose request began with a token its owner then replaced gets none of the owner's direct conversation", async () => {
    gated.hold(); // Upstash answers presence reads slowly
    const A = await relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: gated.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'race:', SPHERE_POLL_MS: '100' }, { tmp: T.dir, procs });
    const m = await members(A.base, ['alice', 'bob']);
    const dm = (await call(A.base, 'POST', '/api/dm', { token: m.alice.token, body: { with: 'bob' } })).channel.name;
    // whoever holds a copy of bob's token opens a stream with it…
    const thief = listen(A.base, { authorization: `Bearer ${m.bob.token}` }, '?role=client');
    await sleep(400);
    // …and bob replaces his token meanwhile: the old one opens nothing now
    const fresh = await call(A.base, 'POST', '/api/me/token', { token: m.bob.token, body: {} });
    assert.equal(fresh.status, 200);
    gated.let();
    await thief.ready.catch(() => {});
    assert.equal((await call(A.base, 'GET', '/api/info', { token: m.bob.token })).status, 401, 'the old token no longer reads');
    assert.equal((await call(A.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: dm, text: 'HERON-4471: for bob only, said after he replaced his token' } })).status, 200);
    await sleep(600);
    thief.close();
    const got = thief.got.filter(([e]) => e === 'message').map(([, d]) => String(d.text));
    assert.ok(!got.some((x) => x.includes('HERON-4471')), `the old token's stream got: ${JSON.stringify(got)}`);
    await A.stop();
  });
});

// ---- S3-R2-REVIEW-SERVER-06: the second listener (::1) a local relay now holds lost the first's guards
//
// S3-MACHINE-01's fix makes a relay for this machine hold both loopbacks: listen() adds a second
// http.Server on ::1, which http://localhost reaches first. That server is made bare: no
// closeIdleConnections() near maxConnections (S3-RELAY-06's half against sockets left open and
// idle), and none of the .catch S3-RELAY-01 put on the first one's handler. So a program of another
// local user that opens 4,096 keep-alive connections to [::1]:<port> and leaves them idle keeps every
// client of http://localhost (the address the banner and demo.sh give, and members' and admins' Obys
// on this machine) from the relay: each new connection there is accepted and dropped, and clients
// don't fall back to 127.0.0.1 for that. Before, nothing held ::1, a refused ::1 fell back to
// 127.0.0.1, and the IPv4 listener frees idle sockets as it nears its limit.
describe('a relay for this machine keeps answering http://localhost while others hold idle connections', () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'loopbacks') }, { tmp: T.dir, procs });
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-06 (4,200 connections: the test process needs that many file descriptors)
  test('http://localhost still gets an answer while another program keeps answered connections open and idle on ::1', { timeout: 60000 }, async () => {
    const socks = [];
    try {
      // in rounds of 200, each answered before the next (keep-alive: then left open and idle), until
      // the relay takes no more there: one dropped, or refused (nothing listens on ::1)
      let answered = 0;
      let dropped = 0;
      for (let round = 0; round < 25 && !dropped; round++)
        await Promise.all(
          Array.from(
            { length: 200 },
            () =>
              new Promise((resolve) => {
                const s = net.connect(R.port, '::1');
                socks.push(s);
                s.on('data', () => (answered++, resolve()));
                s.on('error', () => (dropped++, resolve()));
                s.on('close', () => (dropped++, resolve()));
                s.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n');
                setTimeout(resolve, 5000);
              }),
          ),
        );
      await sleep(500);
      const probe = await fetch(`http://localhost:${R.port}/healthz`, { signal: AbortSignal.timeout(4000) }).then(
        (r) => r.status,
        (e) => `no answer: ${e.cause?.code || e.message}`,
      );
      assert.equal(probe, 200, `http://localhost:${R.port}/healthz got: ${probe}, with ${answered} connections answered and left idle on ::1`);
    } finally {
      for (const s of socks) s.destroy();
    }
  });
});

// ---- S3-R2-REVIEW-SERVER-07: on Vercel, an encoded slash in __path still reaches /api/me/token
//
// S3-RELAY-08's fix takes __path after its one decoding (searchParams) and allows only [\w./-] with
// no `.` or `..` segment. The finding's model is that Vercel copies the request's path into __path as
// it came (`/api/x/%252e%252e/me/token`), so the relay's decoding is a second one the console never
// made. That same decoding turns `%2F` into `/`, which the allow-list takes: the console reads
// `/api/me%2Ftoken` as an /api/ path of its own, not /api/me/token (WHATWG URLs never decode %2F),
// and forwards it; a relay on Vercel answers it as /api/me/token and hands the
// page a live token. The fix's allow-list is checked after the decoding it means to make harmless.
describe('on Vercel, __path reaches only the route the console reads', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'vercel'), VERCEL: '1', SPHERE_STORE: 'fs', SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-R2-REVIEW-SERVER-07
  test('an encoded slash in __path does not reach /api/me/token', async () => {
    for (const spelled of ['/api/me%2Ftoken', '/api/me%2ftoken']) {
      // what the console reads, and checks against /api/me/token before it forwards: an /api/ path
      // it passes on (rep.mjs: startsWith('/api/')), and not that route
      const seen = new URL(spelled, 'http://127.0.0.1').pathname;
      assert.ok(seen.startsWith('/api/'));
      assert.notEqual(seen.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, ''), '/api/me/token');
      const r = await fetch(R.base + '/api/sphere?__path=' + spelled, { method: 'POST', headers: { authorization: `Bearer ${m.alice.token}`, 'content-type': 'application/json' }, body: '{}' });
      const body = await r.json().catch(() => ({}));
      assert.ok(!body.token, `a path spelled ${spelled} was answered as /api/me/token (${r.status})`);
      if (body.token) m.alice.token = body.token;
    }
    assert.equal((await fetch(R.base + '/api/sphere?__path=/api/info', { headers: { authorization: `Bearer ${m.alice.token}` } })).status, 200, 'the relay still routes its own paths');
  });
});

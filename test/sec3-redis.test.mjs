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
import { startFakeGitHub, buildApp, release, TEST_RELEASE_ENV } from './fake-cli.mjs';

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

// ===== S3-REDIS-01: a deletion folded into a snapshot is lost on an instance that slept through it

// S3-REDIS-01
test('a message deleted on one instance is no longer served by another instance that slept through the compaction that folded the deletion', async () => {
  const fake = await upstash();
  const t = temp('fold');
  const P = 'fold:';
  const env = redisEnv(fake, P, { SPHERE_COMPACT_WAIT_MS: '0', SPHERE_WRITES_PER_MIN: '3000' });
  const base = () => Number(fake.kv.get(P + 'base')?.v || 0);
  // A compacts often; B never on its own, and holds no stream, so it reads the log only when asked
  const A = await relay({ ...env, SPHERE_COMPACT_EVERY: '5' }, { tmp: t.dir, procs });
  const B = await relay({ ...env, SPHERE_COMPACT_EVERY: '100000' }, { tmp: t.dir, procs });
  const { alice, bob } = await members(A.base, ['alice', 'bob']);
  const m = (await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'HERON-7731: a door code, posted by mistake' } })).message;
  // the post is folded into a snapshot, as an older message is
  const b0 = base();
  for (let i = 0; i < 80 && base() === b0; i++) await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: `more ${i}` } });
  assert.ok(base() > b0, 'a compaction folded the post');
  const seen = await call(B.base, 'GET', `/api/messages/${m.id}`, { token: bob.token });
  assert.equal(seen.message?.text, m.text, 'B read the post before it was deleted');
  // alice deletes it; A's next look brings the compaction the deletion asks for
  const b1 = base();
  assert.equal((await call(A.base, 'DELETE', `/api/messages/${m.id}`, { token: alice.token })).status, 200);
  assert.ok(await until(async () => (await call(A.base, 'GET', '/api/info', { token: alice.token }), base() > b1), 8000), 'A compacted past the deletion');
  // B is asked only now
  const one = await call(B.base, 'GET', `/api/messages/${m.id}`, { token: bob.token });
  const list = await call(B.base, 'GET', '/api/messages?channel=general&limit=1000', { admin: ADMIN });
  assert.ok(!JSON.stringify(one).includes('HERON-7731'), `B still serves the deleted words to a member: ${JSON.stringify(one.message)}`);
  assert.ok(!JSON.stringify(list).includes('HERON-7731'), 'B still lists the deleted words (to the admin key, which reads every channel)');
  await A.stop();
  await B.stop();
});

// S3-REDIS-01 (a cut that names its messages)
test('a message a cut removed is no longer served by another instance that slept through the compaction that folded the cut', async () => {
  const fake = await upstash();
  const t = temp('foldcut');
  const P = 'foldcut:';
  const env = redisEnv(fake, P, { SPHERE_COMPACT_WAIT_MS: '0', SPHERE_WRITES_PER_MIN: '3000' });
  const base = () => Number(fake.kv.get(P + 'base')?.v || 0);
  const A = await relay({ ...env, SPHERE_COMPACT_EVERY: '5' }, { tmp: t.dir, procs });
  const B = await relay({ ...env, SPHERE_COMPACT_EVERY: '100000' }, { tmp: t.dir, procs });
  const { alice, bob } = await members(A.base, ['alice', 'bob']);
  assert.equal((await call(A.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 100 } })).status, 200);
  const m = (await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'PLOVER-4410: alice\'s oldest, cut later' } })).message;
  await call(A.base, 'POST', '/api/messages', { token: bob.token, body: { text: 'bob says one thing' } });
  assert.equal((await call(B.base, 'GET', `/api/messages/${m.id}`, { token: bob.token })).message?.text, m.text, 'B read the post');
  // alice writes past the 100 kept: a cut takes the oldest, but not bob's one (it names its messages)
  for (let i = 0; i < 130; i++) await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: `more ${i}` } });
  assert.equal((await call(A.base, 'GET', `/api/messages/${m.id}`, { token: bob.token })).status, 404, 'A cut the post');
  const b1 = base();
  // until the next compaction: the tail outgrows the snapshot (some 180 writes at most here, wherever the last one fell)
  for (let i = 0; i < 400 && base() === b1; i++) await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: `after ${i}` } });
  assert.ok(base() > b1, 'a compaction folded the cut');
  // B is asked only now
  const one = await call(B.base, 'GET', `/api/messages/${m.id}`, { token: bob.token });
  const list = await call(B.base, 'GET', '/api/messages?channel=general&limit=1000', { admin: ADMIN });
  assert.ok(!JSON.stringify(one).includes('PLOVER-4410'), `B still serves the cut words: ${JSON.stringify(one.message)}`);
  assert.ok(!JSON.stringify(list).includes('PLOVER-4410'), 'B still lists the cut words');
  await A.stop();
  await B.stop();
});

// ===== S3-REDIS-02: a member cut off on one instance still gets what follows on another instance's stream

async function quietPair(prefix) {
  const fake = await upstash();
  const t = temp(prefix);
  // B looks for news once in ten minutes when quiet: it reads the log when a request comes, so the
  // test decides when it does (with the usual 8 s, whatever reaches the log before B's next look)
  const env = redisEnv(fake, prefix + ':', { SPHERE_POLL_MS: '100', SPHERE_POLL_IDLE_MS: '600000' });
  const A = await relay(env, { tmp: t.dir, procs });
  const B = await relay(env, { tmp: t.dir, procs });
  return { A, B };
}

// S3-REDIS-02 (suspended or removed)
test("a suspended or removed member's stream on another instance gets nothing posted after it was cut off", async () => {
  const { A, B } = await quietPair('cut');
  const { alice, bob, carol } = await members(A.base, ['alice', 'bob', 'carol']);
  const sb = listen(B.base, { authorization: `Bearer ${bob.token}` }, '?role=client');
  const sc = listen(B.base, { authorization: `Bearer ${carol.token}` }, '?role=client');
  await sb.ready;
  await sc.ready;
  await sleep(30 * 100 + 800); // B is quiet now
  assert.equal((await call(A.base, 'POST', `/api/admin/agents/${bob.id}/suspend`, { admin: ADMIN, body: { suspended: true } })).status, 200);
  assert.equal((await call(A.base, 'DELETE', `/api/admin/agents/${carol.id}`, { admin: ADMIN })).status, 200);
  const post = await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'WREN-5521: said after bob was suspended and carol removed' } });
  assert.equal(post.status, 200);
  await call(B.base, 'GET', '/api/info', { token: alice.token }); // B reads the log
  await sleep(500);
  const got = (s) => s.got.filter(([e]) => e === 'message').map(([, d]) => String(d.text));
  assert.ok(!got(sb).some((x) => x.includes('WREN-')), `the suspended member's stream got: ${JSON.stringify(got(sb))}`);
  assert.ok(!got(sc).some((x) => x.includes('WREN-')), `the removed member's stream got: ${JSON.stringify(got(sc))}`);
  sb.close();
  sc.close();
  await A.stop();
  await B.stop();
});

// S3-REDIS-02 (token replaced)
test('a stream opened with a token replaced on another instance gets nothing posted after the new token', async () => {
  const { A, B } = await quietPair('tok');
  const { alice, bob } = await members(A.base, ['alice', 'bob']);
  // someone holding a copy of bob's token listens on B
  const s = listen(B.base, { authorization: `Bearer ${bob.token}` }, '?role=client');
  await s.ready;
  await sleep(30 * 100 + 800);
  const fresh = await call(A.base, 'POST', '/api/me/token', { token: bob.token, body: {} });
  assert.equal(fresh.status, 200);
  assert.equal((await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'KITE-0915: said after bob replaced his token' } })).status, 200);
  await call(B.base, 'GET', '/api/info', { token: alice.token });
  await sleep(500);
  const got = s.got.filter(([e]) => e === 'message').map(([, d]) => String(d.text));
  assert.ok(!got.some((x) => x.includes('KITE-0915')), `the old token's stream got: ${JSON.stringify(got)}`);
  s.close();
  await A.stop();
  await B.stop();
});

// ===== S3-REDIS-03: failed credentials keep every instance polling at the busy rate

// S3-REDIS-03
test('requests with a wrong credential leave the other instances polling Upstash at their idle rate', async () => {
  const fake = await upstash();
  const t = temp('hot');
  const proxy = await countingProxy(fake.url); // B's commands, apart from A's
  const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'hot:', SPHERE_POLL_MS: '100', SPHERE_TRUST_PROXY: '1' };
  const A = await relay({ ...env, UPSTASH_REDIS_REST_URL: fake.url }, { tmp: t.dir, procs });
  const B = await relay({ ...env, UPSTASH_REDIS_REST_URL: proxy.url }, { tmp: t.dir, procs });
  const { bob } = await members(A.base, ['bob']);
  const s = listen(B.base, { authorization: `Bearer ${bob.token}` }, '?role=rep'); // B holds an Oby's stream
  await s.ready;
  await sleep(30 * 100 + 1000); // past the half minute of looks after news (3 s here)
  let c0 = proxy.commands();
  await sleep(6000);
  const quiet = proxy.commands() - c0;
  // no valid credential: a made-up token at A, once a second, from addresses of its own
  c0 = proxy.commands();
  let refused = 0;
  for (let i = 0; i < 6; i++) {
    const r = await call(A.base, 'GET', '/api/info', { token: 'tok_' + 'x'.repeat(32), headers: { 'x-forwarded-for': `203.0.113.${i + 1}` } });
    refused += r.status === 401;
    await sleep(1000);
  }
  const attacked = proxy.commands() - c0;
  assert.equal(refused, 6);
  // allow a read of the log for each refusal audited, and some slack: not ten looks a second
  assert.ok(attacked <= 2 * quiet + refused + 4, `B made ${attacked} Upstash commands in 6 s of refused requests at A, ${quiet} in 6 quiet seconds`);
  s.close();
  await A.stop();
  await B.stop();
});

// S3-REDIS-03 (the instance that refuses them)
test('requests with a wrong credential leave the instance that refuses them polling Upstash at its idle rate', async () => {
  const fake = await upstash();
  const t = temp('hotself');
  const proxy = await countingProxy(fake.url);
  const A = await relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: proxy.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'hotself:', SPHERE_POLL_MS: '100', SPHERE_TRUST_PROXY: '1' }, { tmp: t.dir, procs });
  const { bob } = await members(A.base, ['bob']);
  const s = listen(A.base, { authorization: `Bearer ${bob.token}` }, '?role=rep'); // A holds an Oby's stream
  await s.ready;
  await sleep(30 * 100 + 1000);
  let c0 = proxy.commands();
  await sleep(6000);
  const quiet = proxy.commands() - c0;
  c0 = proxy.commands();
  let refused = 0;
  for (let i = 0; i < 6; i++) {
    const r = await call(A.base, 'GET', '/api/info', { token: 'tok_' + 'y'.repeat(32), headers: { 'x-forwarded-for': `203.0.113.${i + 101}` } });
    refused += r.status === 401;
    await sleep(1000);
  }
  const attacked = proxy.commands() - c0;
  assert.equal(refused, 6);
  // each refusal costs its own few commands (the counters, the failed-attempt count, its audit event): not ten looks a second besides
  assert.ok(attacked <= 2 * quiet + 6 * refused + 4, `A made ${attacked} Upstash commands in 6 s of refused requests, ${quiet} in 6 quiet seconds`);
  s.close();
  await A.stop();
});

// ===== S3-REDIS-04: poll intervals out of setTimeout's range make every instance poll about once a millisecond

// S3-REDIS-04 (poll intervals)
test('a poll interval out of range never makes an instance poll Upstash without pause', async () => {
  const fake = await upstash();
  const t = temp('poll');
  for (const [label, more] of [
    ['idle-huge', { SPHERE_POLL_MS: '100', SPHERE_POLL_IDLE_MS: '3000000000' }], // "almost never when quiet"
    ['idle-infinity', { SPHERE_POLL_MS: '100', SPHERE_POLL_IDLE_MS: 'Infinity' }],
    ['poll-negative', { SPHERE_POLL_MS: '-1' }],
    ['poll-fraction', { SPHERE_POLL_MS: '0.5' }], // Node waits 1 ms for anything under 1
  ]) {
    const A = await relay(redisEnv(fake, `poll-${label}:`, more), { tmp: t.dir, procs, wait: false });
    let gone = false;
    A.exited.then(() => (gone = true));
    // refusing to start over such a value is fine too
    const up = await until(async () => (gone ? 'exited' : (await fetch(A.base + '/healthz').then((r) => r.ok, () => false)) && 'up'), 15000);
    assert.ok(up, `${label}: it neither started nor stopped`);
    if (up === 'exited') {
      assert.match(A.errs(), /SPHERE_POLL/, `${label}: it stopped, and says which setting`);
      continue;
    }
    const alice = await call(A.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
    const s = listen(A.base, { authorization: `Bearer ${alice.token}` }, '?role=rep');
    await s.ready;
    await sleep(30 * 100 + 1000);
    const c0 = fake.commands();
    await sleep(2000);
    const n = fake.commands() - c0;
    s.close();
    await A.stop();
    // the usual settings here make about 3 commands in 2 quiet seconds; at worst one every 100 ms
    assert.ok(n <= 25, `${label} (${JSON.stringify(more)}): ${n} Upstash commands in 2 quiet seconds`);
  }
});

// S3-REDIS-04 (stream time limit)
test("a stream time limit out of range doesn't end every stream as soon as it opens", async () => {
  const t = temp('streammax');
  for (const v of ['Infinity', '3000000000', '-5']) {
    const A = await relay({ SPHERE_DATA: path.join(t.dir, `data-${v}`), SPHERE_STREAM_MAX_MS: v }, { tmp: t.dir, procs, wait: false });
    let gone = false;
    A.exited.then(() => (gone = true));
    const up = await until(async () => (gone ? 'exited' : (await fetch(A.base + '/healthz').then((r) => r.ok, () => false)) && 'up'), 15000);
    assert.ok(up, `SPHERE_STREAM_MAX_MS=${v}: it neither started nor stopped`);
    if (up === 'exited') {
      assert.match(A.errs(), /SPHERE_STREAM_MAX_MS/, `SPHERE_STREAM_MAX_MS=${v}: it stopped, and says which setting`);
      continue;
    }
    const alice = await call(A.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
    const ac = new AbortController();
    const t0 = Date.now();
    const r = await fetch(A.base + '/api/stream?role=rep', { headers: { authorization: `Bearer ${alice.token}` }, signal: ac.signal });
    const lasted = await Promise.race([(async () => { for await (const _ of r.body); return Date.now() - t0; })().catch(() => Date.now() - t0), sleep(1500).then(() => 'open')]);
    ac.abort();
    await A.stop();
    assert.equal(lasted, 'open', `SPHERE_STREAM_MAX_MS=${v}: the stream ended after ${lasted} ms`);
  }
});

// ===== S3-REDIS-05: a start error shows the Upstash password or token to callers with no credential

async function onVercel(env) {
  const port = await freePort();
  const harness = `import http from 'node:http'; const { default: handler } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'api', 'sphere.mjs')).href)}); http.createServer((q, s) => handler(q, s)).listen(${port}, '127.0.0.1');`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', harness], { env: { ...process.env, VERCEL: '1', SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_POLL_MS: '150', ...env }, stdio: 'ignore' });
  procs.add(p);
  const exited = new Promise((r) => p.on('exit', r));
  const at = (u) => `http://127.0.0.1:${port}/api/sphere?__path=${encodeURIComponent(u)}`;
  for (let i = 0; i < 80; i++) {
    try {
      await fetch(at('/healthz'));
      break;
    } catch {}
    await sleep(100);
  }
  return { at, stop: async () => (p.kill(), await exited, procs.delete(p)) };
}

// S3-REDIS-05
test("a Sphere that can't start never shows a credential from its environment to a caller with no credential", async () => {
  const fake = await upstash();
  const port = new URL(fake.url).port;
  for (const [what, env, secret] of [
    // the database's connection string where its REST address goes: a mistake Upstash's two panels invite
    ['a password in the address', { KV_REST_API_URL: `rediss://default:PW-sec3-9184@127.0.0.1:${port}`, KV_REST_API_TOKEN: fake.token }, 'PW-sec3-9184'],
    ['an address with a user and password', { KV_REST_API_URL: `http://default:PW-sec3-9185@127.0.0.1:${port}`, KV_REST_API_TOKEN: fake.token }, 'PW-sec3-9185'],
    ['a token broken over two lines', { KV_REST_API_URL: fake.url, KV_REST_API_TOKEN: 'TOKEN-sec3-9186\nrest-of-it' }, 'TOKEN-sec3-9186'],
  ]) {
    const fn = await onVercel(env);
    try {
      for (const p of ['/healthz', '/', '/api/info']) {
        const r = await fetch(fn.at(p));
        const body = await r.text();
        assert.ok(!body.includes(secret), `${what}: GET ${p} with no credential answered ${r.status} ${body.slice(0, 300)}`);
      }
    } finally {
      await fn.stop();
    }
  }
});

// ===== S3-REDIS-06: long-polls with the join key fill the relay's connections
//
// Since the join key only joins (#193), it waits on nothing itself (403 join_key_only): the agents it
// makes, each with a token of its own, hold the long-polls here, from the addresses they joined from.

// an agent made with the join key from `ip` (behind the proxy the relay trusts): its token
async function agentFrom(base, name, ip) {
  const j = await call(base, 'POST', '/api/join', { key: KEY, body: { name, owner: 'Mallory Test' }, headers: { 'x-forwarded-for': ip } });
  assert.ok(j.token, JSON.stringify(j));
  return j.token;
}

// S3-REDIS-06 (4,400 connections: the test process needs that many file descriptors)
test("long-polls from agents made with the join key from two addresses don't keep a member from reaching the relay", async () => {
  const t = temp('fill');
  const A = await relay({ SPHERE_DATA: path.join(t.dir, 'data'), SPHERE_TRUST_PROXY: '1' }, { tmp: t.dir, procs });
  const { alice, bob } = await members(A.base, ['alice', 'bob']);
  const ask = (await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'a question for bob', to: [bob.id] } })).message;
  assert.equal((await call(A.base, 'GET', `/api/messages/${ask.id}/replies?wait=30`, { key: KEY })).code, 'join_key_only', 'the join key opens no long-poll');
  // as many agents as two addresses may make in a minute (20 joins each)
  const bots = [];
  for (const ip of ['198.51.100.1', '198.51.100.2']) for (let i = 0; i < 20; i++) bots.push({ ip, token: await agentFrom(A.base, `fill-${bots.length}`, ip) });
  const held = [];
  const answered = [];
  cleanups.push(() => held.forEach((q) => q.destroy()));
  // each a read within the 600 a minute one agent may make: wait for bob's answer, up to 30 s
  const wait = ({ ip, token }) =>
    new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: A.port, path: `/api/messages/${ask.id}/replies?wait=30`, headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': ip }, agent: false });
      q.on('response', (r) => (r.resume(), answered.push(r.statusCode), resolve()));
      q.on('error', (e) => (answered.push(e.code), resolve()));
      q.end();
      held.push(q);
      setTimeout(resolve, 50);
    });
  for (const b of bots) await Promise.all(Array.from({ length: 110 }, () => wait(b)));
  await sleep(500);
  // control: the relay took them as the agents' own reads, and holds hundreds of them
  assert.deepEqual(answered.filter((x) => x === 401 || x === 403 || x === 404), [], 'control: the agents may wait on the ask');
  assert.ok(held.length - answered.length >= 500, `control: the relay holds ${held.length - answered.length} of the agents' long-polls`);
  // bob's Oby connects as any client does: a new connection
  let status;
  // a probe the test machine itself couldn't make (EADDRNOTAVAIL: out of its own ports, which the
  // flood's closed sockets hold for a while) says nothing about the relay: it's made again
  for (let tries = 0; tries < 20; tries++) {
    status = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: A.port, path: '/api/info', headers: { authorization: `Bearer ${bob.token}` }, agent: false, timeout: 4000 });
      q.on('response', (r) => (r.resume(), resolve(r.statusCode)));
      q.on('error', (e) => resolve(`no answer: ${e.code}`));
      q.on('timeout', () => (q.destroy(), resolve('no answer in 4 s')));
      q.end();
    });
    if (!/EADDRNOTAVAIL/.test(String(status))) break;
    await sleep(1000);
  }
  for (const q of held) q.destroy();
  assert.equal(status, 200, `a member's request while ${held.length} long-polls from 40 agents made with the join key wait`);
  await A.stop();
});

// S3-REDIS-06 (many addresses, each under any limit of its own)
test("long-polls from agents made with the join key from many addresses don't keep a member from reaching the relay", async () => {
  const t = temp('fillmany');
  const A = await relay({ SPHERE_DATA: path.join(t.dir, 'data'), SPHERE_TRUST_PROXY: '1' }, { tmp: t.dir, procs });
  const { alice, bob } = await members(A.base, ['alice', 'bob']);
  const ask = (await call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'a question for bob', to: [bob.id] } })).message;
  assert.equal((await call(A.base, 'GET', `/api/messages/${ask.id}/replies?wait=30`, { key: KEY })).code, 'join_key_only', 'the join key opens no long-poll');
  // 150 addresses (an IPv6 /56 holds 256 of the /64s the relay counts by), an agent made from each
  const ip = (n) => `2001:db8:0:${n.toString(16)}::1`;
  const bots = [];
  for (let n = 0; n < 150; n += 10) bots.push(...(await Promise.all(Array.from({ length: 10 }, (_, k) => agentFrom(A.base, `many-${n + k}`, ip(n + k))))));
  const held = [];
  const answered = [];
  cleanups.push(() => held.forEach((q) => q.destroy()));
  const wait = (token, from) =>
    new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: A.port, path: `/api/messages/${ask.id}/replies?wait=30`, headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': from }, agent: false });
      q.on('response', (r) => (r.resume(), answered.push(r.statusCode), resolve()));
      q.on('error', (e) => (answered.push(e.code), resolve()));
      q.end();
      held.push(q);
      setTimeout(resolve, 50);
    });
  // the 150 agents, 30 each
  for (let n = 0; n < 150; n += 10) await Promise.all(Array.from({ length: 10 }, (_, k) => Promise.all(Array.from({ length: 30 }, () => wait(bots[n + k], ip(n + k))))));
  await sleep(500);
  // control: the relay took them as the agents' own reads, and holds hundreds of them
  assert.deepEqual(answered.filter((x) => x === 401 || x === 403 || x === 404), [], 'control: the agents may wait on the ask');
  assert.ok(held.length - answered.length >= 500, `control: the relay holds ${held.length - answered.length} of the agents' long-polls`);
  let status;
  // a probe the test machine itself couldn't make (EADDRNOTAVAIL: out of its own ports, which the
  // flood's closed sockets hold for a while) says nothing about the relay: it's made again
  for (let tries = 0; tries < 20; tries++) {
    status = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: A.port, path: '/api/info', headers: { authorization: `Bearer ${bob.token}` }, agent: false, timeout: 4000 });
      q.on('response', (r) => (r.resume(), resolve(r.statusCode)));
      q.on('error', (e) => resolve(`no answer: ${e.code}`));
      q.on('timeout', () => (q.destroy(), resolve('no answer in 4 s')));
      q.end();
    });
    if (!/EADDRNOTAVAIL/.test(String(status))) break;
    await sleep(1000);
  }
  for (const q of held) q.destroy();
  assert.equal(status, 200, `a member's request while ${held.length} long-polls from 150 agents made with the join key wait, from 150 addresses`);
  await A.stop();
});

// ===== S3-REDIS-08: a negative limit reads the whole audit log in one answer

// S3-REDIS-08
test('one read of the audit log returns at most 1,000 events, whatever limit it asks for', async () => {
  const t = temp('audit');
  const A = await relay({ SPHERE_DATA: path.join(t.dir, 'data'), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: t.dir, procs });
  const { alice } = await members(A.base, ['alice']);
  for (let i = 0; i < 1100; i += 100) await Promise.all(Array.from({ length: 100 }, (_, k) => call(A.base, 'POST', '/api/messages', { token: alice.token, body: { text: `note ${i + k}` } })));
  // every member may read the log, a page at a time (the join key alone reads none of it: it only joins)
  assert.equal((await call(A.base, 'GET', '/api/audit?limit=-1', { key: KEY })).code, 'join_key_only');
  const all = await call(A.base, 'GET', '/api/audit?limit=1000', { token: alice.token });
  assert.ok(all.total > 1000, `the log holds ${all.total} events`);
  for (const q of ['?limit=-1', '?limit=-0.5', '?after=0&limit=-1']) {
    const r = await call(A.base, 'GET', '/api/audit' + q, { token: alice.token });
    assert.equal(r.status, 200);
    assert.ok(r.events.length <= 1000, `GET /api/audit${q} answered ${r.events.length} events in one read`);
  }
  await A.stop();
});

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
    ...TEST_RELEASE_ENV,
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
    ...TEST_RELEASE_ENV,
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

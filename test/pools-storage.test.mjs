// Sphere-wide pools (#202), step 4: a storage quota for the whole Sphere, as a policy setting. Redis
// storage had no Sphere-wide bound: Upstash refuses writes once its plan is full, with an error the
// relay doesn't explain, and agents made with the join key could get it there. An admin sets
// `maxSphereBytes` (0, the default: none) under what the store holds, and past it the relay refuses a
// new message, file, channel or direct conversation itself, in plain words (507 storage_full), first:
// uploads under way count against it, someone added to a channel and a profile change are held to it
// too, and on Redis it's measured against what the store holds, the snapshots it still keeps included.
// Run one file:
//   node --test test/pools-storage.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMIN, KEY, relay, call, audit, tempDir, members, until, listen, stopAll, sealKeys } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import * as pq from './pq-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MB = 1024 * 1024;
const GB = 1024 * MB;

let T;
before(() => (T = tempDir('pools-storage')));
after(() => T.remove());

for (const kind of ['fs', 'redis']) {
  describe(`a storage quota for the whole Sphere, on the ${kind} store`, () => {
    const procs = new Set();
    let fake, R, m;
    before(async () => {
      if (kind === 'redis') fake = await startFakeUpstash();
      const env = kind === 'fs' ? { SPHERE_DATA: path.join(T.dir, `quota-${kind}`) } : { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'quota:' };
      R = await relay({ ...env, SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000' }, { tmp: T.dir, procs });
      m = await members(R.base, ['alice', 'bob']);
      assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    });
    after(async () => {
      await R?.stop();
      await stopAll(procs);
      await fake?.close();
    });
    const policy = async () => (await call(R.base, 'GET', '/api/info', { admin: ADMIN })).sphere.policy;
    const stored = async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;

    // #202 step 4
    test('none by default; 0 or 1 MB to 1 TB, checked, and audited with who set it', async () => {
      assert.equal((await policy()).maxSphereBytes, 0, 'no quota until an admin sets one');
      for (const v of [MB - 1, 1024 * GB + 1, -1, 2.5, '1048576', null]) {
        const r = await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: v } });
        assert.equal(r.status, 400, JSON.stringify(v));
        assert.match(r.error, /maxSphereBytes is 0 \(no limit\) or a whole number of bytes from 1\.0 MB to 1024\.0 GB/);
      }
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.bob.token, body: { maxSphereBytes: GB } })).status, 403, 'only an admin');
      const r = await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: 1024 * GB } });
      assert.equal(r.status, 200, JSON.stringify(r));
      assert.equal(r.policy.maxSphereBytes, 1024 * GB);
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: 0 } })).policy.maxSphereBytes, 0);
      const said = (await audit(R.base)).filter((e) => e.type === 'policy').map((e) => e.detail);
      assert.deepEqual(said.slice(-2), ['storage for the Sphere no limit → 1024.0 GB · by alice', 'storage for the Sphere 1024.0 GB → no limit · by alice']);
    });

    // #202 step 4
    test('past it, a message, a file, a channel and a direct conversation are refused in plain words, before the store holds more; a deletion still goes, and more room lets writes in', { timeout: 120000 }, async () => {
      const quota = (await stored()) + 2 * MB;
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: quota } })).status, 200);
      const words = 'x'.repeat(8000);
      let refused = null;
      let kept = null;
      for (let i = 0; i < 400 && !refused; i++) {
        const r = await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: `${i} ${words}` } });
        if (r.status === 200) kept = r.message;
        else refused = r;
      }
      assert.ok(refused, 'refused before 400 posts of 8 KB (3.2 MB)');
      assert.equal(refused.status, 507, JSON.stringify(refused));
      assert.equal(refused.code, 'storage_full');
      assert.match(refused.error, /This Sphere's storage is full: it holds [\d.]+ [KM]B, and its admins set [\d.]+ MB for it\. New messages, files, channels, members of a channel and profile changes are refused until an admin keeps fewer messages or raises that limit in Policy\./);
      assert.ok((await stored()) <= quota + 32 * 1024, `held ${await stored()} with a quota of ${quota}`);
      // with what it holds now as the quota, nothing more goes in, whoever writes it, whatever it is
      const full = await stored();
      assert.ok(full >= MB);
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: full } })).status, 200, 'a policy change still goes');
      assert.equal((await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { text: 'an admin too' } })).code, 'storage_full');
      const up = await fetch(R.base + '/api/files', { method: 'POST', headers: { authorization: `Bearer ${m.bob.token}`, 'x-file-name': 'notes.txt', 'content-type': 'text/plain' }, body: 'some notes' });
      assert.equal(up.status, 507);
      assert.equal((await up.json()).code, 'storage_full');
      assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'more' } })).code, 'storage_full');
      assert.equal((await call(R.base, 'POST', '/api/dm', { token: m.bob.token, body: { with: 'alice' } })).code, 'storage_full');
      assert.equal((await audit(R.base)).filter((e) => e.type === 'deny' && /storage_full/.test(e.detail) && e.actor === m.bob.id).length, 1, 'refused, and audited once a minute');
      // taking something back still goes; a join adds no bytes worth counting
      assert.equal((await call(R.base, 'DELETE', `/api/messages/${kept.id}`, { token: m.bob.token })).status, 200);
      const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'carol', owner: 'Carol Test' } });
      assert.ok(j.token, JSON.stringify(j));
      // more room: writes go in again; none: no quota at all
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: quota + 4 * MB } })).status, 200);
      assert.equal((await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: 'room again' } })).status, 200);
      assert.equal((await call(R.base, 'POST', '/api/dm', { token: m.bob.token, body: { with: 'alice' } })).status, 200);
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: 0 } })).status, 200);
      assert.equal((await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true);
    });
  });
}

// #202 step 4: the CLI sets it too
test('obysphere admin policy --max-storage sets it, says it, and 0 takes it away', { timeout: 120000 }, async () => {
  const procs = new Set();
  const home = path.join(T.dir, 'cli-reps');
  const work = path.join(T.dir, 'cli-work');
  for (const d of [home, work, path.join(T.dir, 'home')]) fs.mkdirSync(d, { recursive: true });
  let R;
  const env = { ...process.env, HOME: path.join(T.dir, 'home'), OBYSPHERE_HOME: home };
  delete env.OBYSPHERE_ADMIN_KEY;
  delete env.OBYSPHERE_PROFILE;
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      p.stdin.end();
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), 30000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ out, code });
      });
    });
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'cli') }, { tmp: T.dir, procs });
    const joined = await rep(['join', `${R.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', work]);
    assert.match(joined.out, /joined/, joined.out);
    const token = JSON.parse(fs.readFileSync(path.join(home, 'alice', 'profile.json'), 'utf8')).token;
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token, admin: ADMIN })).status, 200);
    let r = await rep(['admin', 'policy', '--profile', 'alice', '--max-storage', '200MB']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /storage at most 200\.0 MB/);
    assert.equal((await call(R.base, 'GET', '/api/info', { token })).sphere.policy.maxSphereBytes, 200 * MB);
    r = await rep(['admin', 'policy', '--profile', 'alice', '--max-storage', 'lots']);
    assert.equal(r.code, 1);
    assert.match(r.out, /--max-storage is 0 \(no limit\) or a size of at least 1MB/);
    r = await rep(['admin', 'policy', '--profile', 'alice', '--max-storage', '0']);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /storage at most/);
    assert.equal((await call(R.base, 'GET', '/api/info', { token })).sphere.policy.maxSphereBytes, 0);
  } finally {
    await R?.stop();
    await stopAll(procs);
  }
});

// what a fake Redis holds under a prefix, in bytes: every string, every list entry and every
// sorted-set member (the store's log, its snapshots, its files and counters)
function heldIn(fake, prefix) {
  let n = 0;
  for (const [k, e] of fake.kv) {
    if (!k.startsWith(prefix)) continue;
    if (e.type === 'string') n += String(e.v).length;
    else if (e.type === 'list') for (const x of e.v) n += String(x).length;
    else if (e.type === 'zset') for (const [x] of e.v) n += String(x).length;
  }
  return n;
}

// what the log holds now in a fake Redis: its snapshot (the one the pointer names; an older one is
// kept 15 minutes for readers still on it) and its tail
function liveLog(fake, prefix) {
  const ptr = JSON.parse(fake.kv.get(prefix + 'snap')?.v || '{}');
  let n = 0;
  for (const k of [prefix + 'tail', prefix + 'snap:' + ptr.id]) for (const x of fake.kv.get(k)?.v || []) n += String(x).length;
  return n;
}

// an upload whose headers go now (Expect: 100-continue) and whose body goes on send(): `ready` once
// the relay answered its headers with 100 Continue, `done` its answer. Node sends that 100 as the
// request comes in, then runs the relay's handler in the same turn; on the fs store nothing the
// handler awaits before the body does any I/O, so by the time the 100 reaches this client the
// relay has made the checks it makes before reading a body. No upload can be stored before its
// body is sent, so none is stored before every upload was checked
function heldUpload(base, token, size) {
  const u = new URL('/api/files', base);
  let asked;
  const ready = new Promise((r) => (asked = r));
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'content-length': String(size), 'x-file-name': 'part.bin', expect: '100-continue' } });
  const done = new Promise((resolve) => {
    req.on('continue', () => asked('continue'));
    req.on('response', (res) => {
      asked('answered');
      let s = '';
      res.on('data', (d) => (s += d));
      res.on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    req.on('error', (e) => {
      asked('error');
      resolve({ status: 0, error: e.message });
    });
  });
  req.flushHeaders();
  return { ready, done, send: () => req.end(Buffer.alloc(size, 0x61)) };
}

// #202 step 4 (review POOLS-R-02): the quota was checked when an upload's headers came, not with
// the uploads under way: uploads sent together all passed it, so the store passed the quota by as
// much as every member's own storage quota let them upload at once
test('uploads sent at the same moment take the store past its quota by one upload at most', { timeout: 60000 }, async () => {
  const procs = new Set();
  let R;
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'burst'), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob']);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    const stored = async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
    const quota = (await stored()) + MB;
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: quota } })).status, 200);
    const SIZE = 600 * 1024;
    const ups = Array.from({ length: 8 }, () => heldUpload(R.base, m.bob.token, SIZE));
    await Promise.all(ups.map((u) => u.ready));
    for (const u of ups) u.send();
    const answers = await Promise.all(ups.map((u) => u.done));
    const took = answers.filter((a) => a.status === 200).length;
    const now = await stored();
    assert.ok(now <= quota + SIZE + 64 * 1024, `the quota is ${quota} bytes; ${took} of 8 uploads of ${SIZE} went in, and the store holds ${now}`);
    assert.ok(took >= 1, 'one fits');
    const refused = answers.find((a) => a.status === 507);
    if (refused) assert.equal(JSON.parse(refused.body).code, 'storage_full');
  } finally {
    await R?.stop();
    await stopAll(procs);
  }
});

// #202 step 4 (review POOLS-R-03): on Redis, what an instance counted was a running sum of what it
// applied, made right again only by its own compaction: a deletion overwrites its message's entry in
// place with a small tombstone, and the instance kept counting the words. Once the quota was
// reached, members deleting their messages freed nothing it counted, and it refused every new write
// while the store held far less than the quota
test('on Redis, an instance that deleted messages takes writes the store has room for', { timeout: 120000 }, async () => {
  const procs = new Set();
  let fake, R;
  try {
    fake = await startFakeUpstash();
    R = await relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'drift:', SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob']);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    // about 1.5 MB of words, each taken back
    const words = 'x'.repeat(15000);
    for (let i = 0; i < 100; i++) {
      const r = await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: `${i} ${words}` } });
      assert.equal(r.status, 200, JSON.stringify(r));
      assert.equal((await call(R.base, 'DELETE', `/api/messages/${r.message.id}`, { token: m.bob.token })).status, 200);
    }
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: MB } })).status, 200);
    const held = heldIn(fake, 'drift:');
    assert.ok(held < MB - 128 * 1024, `the store holds ${held} bytes, well under the 1 MB quota`);
    const r = await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: 'a short one' } });
    assert.equal(r.status, 200, `the store holds ${held} bytes of a 1 MB quota, and the relay says: ${JSON.stringify(r)}`);
  } finally {
    await R?.stop();
    await stopAll(procs);
    await fake?.close();
  }
});

// #202 step 4 (review POOLS-R-03), on another instance: one that applied the log before another
// instance compacted it kept counting every entry the compaction folded away, until it compacted
// the log itself. Here B takes the writes, so it is never behind, and only A compacts (B never
// does), so which instance compacts isn't left to timing; on Vercel, B is whichever instance didn't
test('on Redis, an instance counts what the store holds after another instance compacts the log', { timeout: 180000 }, async () => {
  const procs = new Set();
  let fake, A, B, hears;
  try {
    fake = await startFakeUpstash();
    const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'fold:', SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_WAIT_MS: '0' };
    A = await relay({ ...env, SPHERE_COMPACT_EVERY: '50' }, { tmp: T.dir, procs });
    B = await relay({ ...env, SPHERE_COMPACT_EVERY: '0' }, { tmp: T.dir, procs });
    const m = await members(B.base, ['alice', 'bob']);
    assert.equal((await call(B.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    assert.equal((await call(B.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { rate: { mePerMin: 600 } } })).status, 200);
    // A follows the log (a console holds a stream there), and compacts it as it grows
    hears = listen(A.base, { authorization: `Bearer ${m.alice.token}` }, '?role=console');
    await hears.ready;
    // profile changes through B: each is the whole member record again, and a compaction keeps the last
    const declared = { folder: 'work', folders: Array.from({ length: 20 }, (_, i) => `folder-${i}-`.padEnd(80, 'f')), tools: Array.from({ length: 20 }, (_, i) => `tool.${i}.`.padEnd(64, 't')), runtime: 'claude', runtimes: ['claude'] };
    let sent = 0;
    for (let i = 0; i < 300; i++)
      for (const who of ['alice', 'bob']) {
        const body = { declared: { ...declared, folder: `work-${i}` } };
        sent += JSON.stringify(body).length;
        const r = await call(B.base, 'POST', '/api/me', { token: m[who].token, body });
        assert.equal(r.status, 200, JSON.stringify(r));
      }
    const written = liveLog(fake, 'fold:'); // what the log holds until A folds it
    const counted = async (R) => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
    // A folds the 600 records as it follows the log: fewer than SPHERE_COMPACT_EVERY of them are left
    // in its tail (by count: with keys v2 a record is about 9 KB, so 49 are more than 256 KB)
    const tail = () => fake.kv.get('fold:tail')?.v?.length ?? 0; // Redis drops an empty list
    assert.ok(await until(() => !!fake.kv.get('fold:snap') && tail() < 64, 60000), `A compacted: the log holds ${liveLog(fake, 'fold:')} in ${tail()} entries after the snapshot (it held ${written})`);
    const live = liveLog(fake, 'fold:');
    const quota = Math.ceil(live + MB);
    assert.ok(sent > quota, `enough was written for this test to say something: ${sent} against a quota of ${quota}`);
    assert.equal((await call(B.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: quota } })).status, 200);
    const onB = await counted(B);
    const r = await call(B.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: 'a short one' } });
    assert.equal(r.status, 200, `the log holds ${live} bytes, A counts ${await counted(A)}, B counts ${onB}, the quota is ${quota}, and B says: ${JSON.stringify(r)}`);
  } finally {
    hears?.close();
    await A?.stop();
    await B?.stop();
    await stopAll(procs);
    await fake?.close();
  }
});

// The same, when A's compaction lands between B's look at the log's change counter and B's next
// write: the write still goes at its position (a compaction moves the base, not the end), and the
// counter it gives back counts A's compaction too. B took it as only its own, saw nothing new until
// its next full read (5 minutes), and kept counting the tail A folded away. The fake Upstash holds
// A's compaction until B's next write comes in, and that write until the compaction ran
test('on Redis, an instance that writes just after another compacted counts what the store holds', { timeout: 120000 }, async () => {
  const procs = new Set();
  let fake, A, B, hears;
  try {
    let armed = false;
    let compacted = false;
    let writeCame = null;
    const hold = async (cmd) => {
      if (cmd[0] !== 'EVAL') return;
      if (armed && String(cmd[1]).startsWith('-- obysphere:compact')) {
        armed = false;
        await new Promise((r) => (writeCame = r));
        compacted = true;
      } else if (writeCame && String(cmd[1]).startsWith('-- obysphere:append')) {
        writeCame();
        writeCame = null;
        await new Promise((r) => setImmediate(r)); // the compaction runs first
      }
    };
    fake = await startFakeUpstash({ hold: (cmd) => hold(cmd) });
    const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'race:', SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_WAIT_MS: '0' };
    A = await relay({ ...env, SPHERE_COMPACT_EVERY: '50' }, { tmp: T.dir, procs });
    B = await relay({ ...env, SPHERE_COMPACT_EVERY: '0' }, { tmp: T.dir, procs });
    const m = await members(B.base, ['alice', 'bob']);
    assert.equal((await call(B.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    assert.equal((await call(B.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { rate: { mePerMin: 600 } } })).status, 200);
    hears = listen(A.base, { authorization: `Bearer ${m.alice.token}` }, '?role=console');
    await hears.ready;
    assert.ok(await until(() => hears.got.some(([ev, d]) => ev === 'audit' && d?.type === 'session'), 10000), 'A recorded the console');
    armed = true;
    // profile changes through B until A's compaction has landed between two of them, then a few more
    let after = 0;
    for (let i = 0; i < 400 && after < 5; i++) {
      const r = await call(B.base, 'POST', '/api/me', { token: m[i % 2 ? 'bob' : 'alice'].token, body: { declared: { folder: `work-${i}`, folders: Array.from({ length: 20 }, (_, k) => `folder-${k}-`.padEnd(80, 'f')) } } });
      assert.equal(r.status, 200, JSON.stringify(r));
      if (compacted) after++;
    }
    assert.ok(compacted, "control: A's compaction landed between B's writes");
    const counted = async (R) => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
    const [onA, onB] = [await counted(A), await counted(B)];
    assert.ok(Math.abs(onB - onA) < 64 * 1024, `B counts ${onB} bytes, A ${onA}: B still counts the tail A folded away`);
  } finally {
    hears?.close();
    await A?.stop();
    await B?.stop();
    await stopAll(procs);
    await fake?.close();
  }
});

// #202 step 4 (review POOLS-R-04): past the quota, a channel's members changed who is in it as often
// as their write rate let them, and each change stored a system message in the channel, an audit
// event that never expires and (on Redis) the channel's whole record again
test('past the quota, changing who is in a channel over and over takes the store no further past it', { timeout: 120000 }, async () => {
  const procs = new Set();
  let R;
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'members'), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob', 'carol']);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'team', private: true, members: ['carol'] } })).status, 200);
    const stored = async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: (await stored()) + MB } })).status, 200);
    const words = 'q'.repeat(8000);
    let refused = null;
    for (let i = 0; i < 200 && !refused; i++) {
      const r = await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: `${i} ${words}` } });
      if (r.status !== 200) refused = r;
    }
    assert.equal(refused?.code, 'storage_full', JSON.stringify(refused));
    // taking someone out still goes (it adds nobody), once
    const out = await call(R.base, 'POST', '/api/channels/team/members', { token: m.bob.token, body: { remove: ['carol'] } });
    assert.equal(out.status, 200, JSON.stringify(out));
    const before = await stored();
    let add;
    for (let i = 0; i < 60; i++) {
      add = await call(R.base, 'POST', '/api/channels/team/members', { token: m.bob.token, body: { add: ['carol'] } });
      await call(R.base, 'POST', '/api/channels/team/members', { token: m.bob.token, body: { remove: ['carol'] } });
    }
    assert.equal(add.code, 'storage_full', JSON.stringify(add));
    const said = (await call(R.base, 'GET', '/api/messages?channel=team&limit=500', { token: m.bob.token })).messages.length;
    const grew = (await stored()) - before;
    assert.ok(grew <= 16 * 1024, `the Sphere was past its quota, and 60 adds and 60 take-outs stored ${grew} bytes more (#team holds ${said} system messages)`);
  } finally {
    await R?.stop();
    await stopAll(procs);
  }
});

// #202 step 4 (review POOLS-R-04), on Redis: past the quota, a member's profile (POST /api/me, its
// declared folders, tools and instruments: up to 16 KB, 30 a minute) kept adding the whole record
// to the log until a compaction, which waits for a tail as long as the whole snapshot
test("on Redis, past the quota a member's own profile changes don't take the store further past it", { timeout: 120000 }, async () => {
  const procs = new Set();
  let fake, R;
  try {
    fake = await startFakeUpstash();
    R = await relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'me:', SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob']);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { maxSphereBytes: MB } })).status, 200);
    const words = 'z'.repeat(8000);
    let refused = null;
    for (let i = 0; i < 300 && !refused; i++) {
      const r = await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: `${i} ${words}` } });
      if (r.status !== 200) refused = r;
    }
    assert.equal(refused?.code, 'storage_full', JSON.stringify(refused));
    const before = heldIn(fake, 'me:');
    // what bob's Oby says it offers, as large as POST /api/me takes
    const field = (i) => ({ type: 'string', description: `field ${i} `.padEnd(160, 'd'), enum: Array.from({ length: 20 }, (_, j) => `choice-${i}-${j}`.padEnd(40, 'e')) });
    const instruments = [{ name: 'tool_0', description: 'tool 0 '.padEnd(200, 'c'), inputSchema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 8 }, (_, j) => [`f${j}`, field(j)])) } }];
    const declared = { folder: 'work', folders: Array.from({ length: 20 }, (_, i) => `folder-${i}-`.padEnd(80, 'f')), tools: Array.from({ length: 20 }, (_, i) => `tool.${i}.`.padEnd(64, 't')), runtime: 'claude', runtimes: ['claude'], instruments };
    assert.ok(JSON.stringify({ declared }).length < 16 * 1024);
    for (let i = 0; i < 25; i++) await call(R.base, 'POST', '/api/me', { token: m.bob.token, body: { declared: { ...declared, folder: `work-${i}` } } });
    assert.equal((await call(R.base, 'POST', '/api/me', { token: m.bob.token, body: { declared } })).code, 'storage_full');
    assert.ok(heldIn(fake, 'me:') - before <= 32 * 1024, `the Sphere was past its 1 MB quota, and 25 profile changes added ${heldIn(fake, 'me:') - before} bytes to the store`);
    // what keeps the Sphere safe still goes: a new token, a member's first keys, and new keys in
    // place of ones that leaked, sent alone (with anything else, they're a profile change)
    assert.equal((await call(R.base, 'POST', '/api/me/token', { token: m.bob.token, body: {} })).status, 200);
    const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'carol', owner: 'Carol Test' } });
    const made = { 1: (await sealKeys()).pub, 3: (await sealKeys()).pub, 5: (await sealKeys()).pub };
    const keysOf = (n) => made[n];
    const pub = await call(R.base, 'POST', '/api/me', { token: j.token, body: { keys: keysOf(1) } });
    assert.equal(pub.status, 200, JSON.stringify(pub));
    const rekey = await call(R.base, 'POST', '/api/me', { token: j.token, body: { keys: keysOf(3) } });
    assert.equal(rekey.status, 200, `carol's new keys: ${JSON.stringify(rekey)}`);
    assert.equal(rekey.agent.keyHash, pq.keyHash(keysOf(3)));
    // (keys v2 are about 6 KB, so beside a small change: with the largest one they'd pass POST /api/me's 16 KB)
    assert.equal((await call(R.base, 'POST', '/api/me', { token: j.token, body: { keys: keysOf(5), declared: { folder: 'work' } } })).code, 'storage_full');
  } finally {
    await R?.stop();
    await stopAll(procs);
    await fake?.close();
  }
});

// #202 step 4 (review POOLS-R-07): a compaction on Redis writes the new snapshot beside the old one,
// and keeps the old one 15 minutes for readers still on it. The relay counted neither, so right after
// a compaction the store held up to about twice what the quota was measured against
test('on Redis, the storage a quota is measured against includes the snapshots the store still keeps', { timeout: 120000 }, async () => {
  const procs = new Set();
  let fake, R;
  try {
    fake = await startFakeUpstash();
    R = await relay({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'snaps:', SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_EVERY: '50', SPHERE_COMPACT_WAIT_MS: '0' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob']);
    const lists = () => [...fake.kv.keys()].filter((k) => k.startsWith('snaps:snap:'));
    const words = 'w'.repeat(8000);
    for (let i = 0; i < 400 && lists().length < 3; i++) assert.equal((await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: `${i} ${words}` } })).status, 200);
    assert.ok(lists().length >= 3, 'compacted, and an older snapshot is still kept');
    const counted = (await call(R.base, 'GET', '/api/stats', { admin: ADMIN })).storageBytes;
    const held = heldIn(fake, 'snaps:');
    assert.ok(counted >= 0.9 * held, `the store holds ${held} bytes (${lists().length} snapshot lists), and the relay counts ${counted}`);
  } finally {
    await R?.stop();
    await stopAll(procs);
    await fake?.close();
  }
});

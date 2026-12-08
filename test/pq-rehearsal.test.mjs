// The purge's rehearsal tool (test/purge-rehearsal.mjs, #256), on a SYNTHETIC snapshot only: a
// Sphere this relay made on test/fake-upstash.mjs, made to hold what a store of 0.7.0 holds (300
// messages sealed v2, most folded into a snapshot, the rest in its tail; the floor at 0.7.0), written
// out as a read-only dump over Upstash's REST API writes one. The tool says what the purge did, never
// prints a key, writes nothing, and says when the admin key isn't the Sphere's. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, tempDir, until, stopAll } from './relay-hardening-helpers.mjs';
import { templateOf, growLog, relabelRedis, v2Envelope } from './pq-purge-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'purge-rehearsal.mjs');
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
let T, file, sum;
const procs = new Set();

// the tool, as the coordinator runs it: the keys in its environment only
function rehearse(args, env = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [TOOL, ...args], { env: { ...process.env, HOME: path.join(T.dir, 'home'), TMPDIR: T.dir, SPHERE_ADMIN_KEY: ADMIN, SPHERE_KEY: KEY, ...env } });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (code) => resolve({ code, out }));
  });
}

before(async () => {
  T = tempDir('pq-rehearsal');
  if (!pq.pqReady()) return;
  const up = await startFakeUpstash();
  const prefix = 'sphere:'; // the default, as on Vercel
  const env = (more) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: up.url, UPSTASH_REDIS_REST_TOKEN: up.token, SPHERE_WRITES_PER_MIN: '100000', ...more });
  const R0 = await relay(env({ SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
  const m = {};
  for (const n of ['alice', 'bob', 'carol']) m[n] = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: n, owner: `${n[0].toUpperCase()}${n.slice(1)} Test`, keys: (await pq.memberKeys()).pub } });
  const id = (await call(R0.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: 'general', text: 'a post' } })).message.id;
  await R0.stop();
  const template = templateOf(up, prefix, id);
  const senders = Object.values(m).map((x) => x.agent.id);
  const from = (i) => senders[i % 3];
  const head = growLog(up, prefix, 'log', { n: 300, template, classical: () => false, from });
  const R1 = await relay(env({ SPHERE_COMPACT_EVERY: '100', SPHERE_COMPACT_WAIT_MS: '0' }), { tmp: T.dir, procs });
  assert.ok(await until(() => up.kv.has(prefix + 'snap') && JSON.parse(up.kv.get(prefix + 'snap').v).count > 500, 15000), 'folded into a snapshot');
  await R1.stop();
  const toSeal = new Set(head.ids.filter((_, i) => i % 6 !== 5));
  const sealed = relabelRedis(up, prefix, (x) => (toSeal.has(x.id) ? v2Envelope(senders.slice(0, 2), '', 600) : null));
  const tail = growLog(up, prefix, 'tail', { n: 60, template, classical: (i) => i % 6 !== 5, readers: senders.slice(0, 2), ctBytes: 600, from });
  assert.equal(sealed.length + tail.old.length, 300);
  up.kv.set(prefix + 'floor', { type: 'list', v: ['0.7.0'], exp: 0 }); // as 0.7.0 left it
  up.kv.set('other:cache', { type: 'hash', v: ['a', '1'], exp: 0 }); // not the relay's
  // the dump: every key with its type, its TTL in ms (-1: none) and its value, as upstash-dump.mjs writes it
  const keys = {};
  for (const [k, e] of up.kv) keys[k] = { type: e.type, ttl: e.exp ? Math.max(1, e.exp - Date.now()) : -1, value: e.type === 'zset' ? [...e.v].flatMap(([mm, s]) => [mm, String(s)]) : Array.isArray(e.v) ? [...e.v] : e.v };
  file = path.join(T.dir, 'synthetic-dump.json');
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), keys }), { mode: 0o600 });
  sum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  await up.close();
});
after(async () => {
  await stopAll(procs);
  T.remove();
});

describe('the purge rehearsal tool, on a synthetic snapshot (#256)', () => {
  test('it purges the copy and says so: 300 purged, the floor at 0.9.0 (as this relay raises it: 0.8.0 or later, as the purge needs), the chain verified both ways, nothing classical left; no key printed, the snapshot untouched', { timeout: 120000 }, async () => {
    need();
    const r = await rehearse([file]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /before {4}\S+ keys; 300 messages sealed before v3; floor 0\.7\.0/);
    assert.match(r.out, /purge {5}300 messages, one purge event \(#\d+\)/);
    assert.match(r.out, /floor {5}0\.9\.0/);
    assert.match(r.out, /chain {5}verified by the relay; verified here under the admin key/);
    assert.match(r.out, /left {6}nothing classical/);
    assert.match(r.out, /not loaded \(not the relay's\): 1 hash/);
    assert.match(r.out, /All as it should be\./);
    for (const secret of [ADMIN, KEY]) assert.ok(!r.out.includes(secret), 'no key in what it prints');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), sum, 'the snapshot file is as it was');
  });

  test('--json gives the same, for a script', { timeout: 120000 }, async () => {
    need();
    const r = await rehearse([file, '--json']);
    assert.equal(r.code, 0, r.out);
    const j = JSON.parse(r.out);
    assert.equal(j.before.classical, 300);
    assert.deepEqual(j.purge.events, 1);
    assert.equal(j.purge.purged, 300);
    assert.equal(j.floor, '0.9.0');
    assert.deepEqual([j.chain.relay, j.chain.here], [true, true]);
    assert.deepEqual(j.left.lasting, []);
    assert.deepEqual(j.problems, []);
    assert.ok(j.start.largestRequestBytes <= 1024 * 1024);
  });

  test("with an admin key that isn't the Sphere's, the relay doesn't start on the copy, and it says why", { timeout: 120000 }, async () => {
    need();
    const wrong = 'not-this-spheres-admin-key-0123456789';
    const r = await rehearse([file], { SPHERE_ADMIN_KEY: wrong });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /the relay didn't start on the copy[\s\S]*That admin key isn't this Sphere's/);
    assert.ok(!r.out.includes(wrong), 'not even a wrong key is printed');
  });

  test('it takes no key on the command line, and says where a Sphere is when the prefix is wrong', async () => {
    need();
    const argvKey = await rehearse([file, '--admin-key', ADMIN]);
    assert.equal(argvKey.code, 2);
    assert.match(argvKey.out, /never go on the command line/);
    const wrong = await rehearse([file, '--prefix', 'elsewhere:']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.out, /no Sphere at the prefix "elsewhere:".*"sphere:"/);
  });
});

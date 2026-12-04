// A relay's catch-up doesn't burst more than a stream can hold (#255). An instance on Redis applies
// what other instances wrote in reads of up to 200 entries, and sends each to its live streams at
// once. A member's record with a full profile (the instruments it offers, its folders and tools; with
// keys v2 before listings named them by hash, #276) is about 10 KB as an event, so one read of profile
// changes was 2 MB, past the 1 MB a stream may have waiting: a console that read as fast as it
// could was dropped, and an instance with no stream left stopped following the log. Now a stream
// that falls behind holds what comes next and takes it as its reader reads; a reader that takes
// nothing for LIMITS.stallMs is still dropped.
// Run one file:
//   node --test test/stream-catchup.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, relay, call, tempDir, members, until, listen, stopAll } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';

let T;
before(() => (T = tempDir('stream-catchup')));
after(() => T.remove());

test("on Redis, a console following one instance gets every event of a catch-up past 1 MB, and isn't dropped", { timeout: 180000 }, async () => {
  const procs = new Set();
  let fake, A, B, hears;
  try {
    fake = await startFakeUpstash();
    const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'catchup:', SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_EVERY: '0' };
    // A reads the log only when asked (its poll is ten minutes), so it catches up on everything at once
    A = await relay({ ...env, SPHERE_POLL_MS: '600000', SPHERE_POLL_IDLE_MS: '600000' }, { tmp: T.dir, procs });
    B = await relay(env, { tmp: T.dir, procs });
    const m = await members(B.base, ['alice', 'bob']);
    assert.equal((await call(B.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    assert.equal((await call(B.base, 'POST', '/api/admin/policy', { token: m.alice.token, body: { rate: { mePerMin: 600 } } })).status, 200);
    hears = listen(A.base, { authorization: `Bearer ${m.alice.token}` }, '?role=console');
    await hears.ready;
    // A writes that alice's console connected: once that's in, it has nothing of its own to write
    assert.ok(await until(() => hears.got.some(([ev, d]) => ev === 'audit' && d?.type === 'session'), 10000), 'A recorded the console');
    // profile changes through B: each is a member's whole record, the instruments it offers included
    const instruments = Array.from({ length: 6 }, (_, i) => ({ name: `inst-${i}`, description: `instrument ${i} `.padEnd(200, 'd'), kind: 'prompt', inputSchema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 4 }, (_, j) => [`in_${j}`, { type: 'string', description: `input ${j} `.padEnd(160, 'x') }])), required: [] } }));
    const declared = { folders: Array.from({ length: 20 }, (_, i) => `folder-${i}-`.padEnd(80, 'f')), tools: Array.from({ length: 20 }, (_, i) => `tool.${i}.`.padEnd(64, 't')), runtime: 'claude', runtimes: ['claude'], instruments };
    const want = new Set();
    for (let i = 0; i < 150; i++)
      for (const who of ['alice', 'bob']) {
        const r = await call(B.base, 'POST', '/api/me', { token: m[who].token, body: { declared: { ...declared, folder: `work-${i}` } } });
        assert.equal(r.status, 200, JSON.stringify(r));
        want.add(`${m[who].id} work-${i}`);
      }
    const seen = () => new Set(hears.got.filter(([ev, d]) => ev === 'agent' && /^work-/.test(String(d?.declared?.folder))).map(([, d]) => `${d.id} ${d.declared.folder}`));
    assert.equal(seen().size, 0, 'control: A had read none of them yet');
    // what A will send: each change an event of the member's whole record
    const record = JSON.stringify((await call(B.base, 'GET', '/api/agents', { admin: ADMIN })).agents.find((a) => a.id === m.alice.id)).length;
    assert.ok(record * 200 > 1024 * 1024, `control: one read of 200 is past what a stream may have waiting (${record} bytes a record)`);
    // a request makes A read the log: 300 records in reads of 200
    assert.equal((await call(A.base, 'GET', '/api/agents', { admin: ADMIN })).status, 200);
    const all = await until(() => seen().size === want.size, 30000);
    assert.ok(all, `the console got ${seen().size} of ${want.size} changes: it was dropped mid-way`);
    assert.deepEqual([...want].filter((k) => !seen().has(k)), []);
    // and it's still there: the next change reaches it
    assert.equal((await call(B.base, 'POST', '/api/me', { token: m.bob.token, body: { declared: { ...declared, folder: 'work-after' } } })).status, 200);
    assert.equal((await call(A.base, 'GET', '/api/agents', { admin: ADMIN })).status, 200);
    assert.ok(await until(() => hears.got.some(([ev, d]) => ev === 'agent' && d?.declared?.folder === 'work-after'), 10000), 'the console still follows A');
  } finally {
    hears?.close();
    await A?.stop();
    await B?.stop();
    await stopAll(procs);
    await fake?.close();
  }
});

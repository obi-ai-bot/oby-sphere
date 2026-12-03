// Reads with the join key alone, or with an invite (#203): since the join key only joins, such a
// read shows the front door or is refused (join_key_only), and it answers from what the instance
// holds when it read the store within pollMs, instead of costing an Upstash command each. Members'
// and admins' reads, and an invite the instance doesn't know, still read the store first. Relays on
// the fake Upstash; nothing reaches an outside service.
//   node --test test/store-viewer-reads.test.mjs
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { relay, call, sleep, tempDir, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';

const procs = new Set();
const cleanups = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of cleanups.reverse()) await c();
});
function temp(name) {
  const t = tempDir(`store-viewer-${name}`);
  cleanups.push(() => t.remove());
  return t;
}
async function upstash() {
  const fake = await startFakeUpstash();
  cleanups.push(() => fake.close());
  return fake;
}
const redisEnv = (fake, prefix, more = {}) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, ...more });
const join = async (base, name) => {
  const j = await call(base, 'POST', '/api/join', { key: KEY, body: { name, owner: `${name[0].toUpperCase()}${name.slice(1)} Test` } });
  assert.equal(j.status, 200, JSON.stringify(j));
  return j;
};
const names = (r) => (r.agents || []).map((a) => a.name);
// an invite an admin makes: the code its link carries (inv_….<secret>), and its id
const invite = async (base) => {
  const made = await call(base, 'POST', '/api/admin/invites', { admin: ADMIN, body: {} });
  assert.equal(made.status, 200, JSON.stringify(made));
  const m = /#invite=(inv_[A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{22,128})$/.exec(String(made.link));
  assert.ok(m, `an invite link: ${made.link}`);
  return { code: `${m[1]}.${m[2]}`, id: m[1] };
};
const frontDoor = (base, code) => call(base, 'GET', '/api/info', { headers: { 'x-sphere-invite': code } });

describe('reads of the front door, with the join key alone or an invite, answer from the instance within pollMs of its last look at the store', () => {
  // #203: every request with a credential read the store's change counters first (one MGET), the
  // join key's too, though it opens only the front door: one address at its 3,000 reads a minute
  // cost about 4.3 million commands a day, and a write with the join key, refused, cost one too
  test('100 requests with the join key cost no Upstash command when the instance read the store within pollMs', { timeout: 60000 }, async () => {
    const t = temp('hundred');
    const fake = await upstash();
    const POLL = 60000; // so the hundred come well within it, however loaded the machine
    const A = await relay(redisEnv(fake, 'hundred:', { SPHERE_POLL_MS: String(POLL) }), { tmp: t.dir, procs });
    await join(A.base, 'alice'); // a write: the instance looks at the store first (and leaves nothing running after)
    const c0 = fake.commands();
    const t0 = Date.now();
    const seen = {};
    for (let i = 0; i < 100; i++) {
      // the front door, and what the join key is refused: a read and a write
      const r = i % 4 === 0 ? await call(A.base, 'POST', '/api/messages', { key: KEY, body: { channel: 'general', text: 'hi' } }) : i % 4 === 1 ? await call(A.base, 'GET', '/api/agents', { key: KEY }) : await call(A.base, 'GET', '/api/info', { key: KEY });
      seen[r.status] = (seen[r.status] || 0) + 1;
      if (r.status === 200) assert.deepEqual(Object.keys(r.sphere).sort(), ['name', 'policy'], 'the front door, nothing more');
      else assert.equal(r.code, 'join_key_only');
    }
    const n = fake.commands() - c0;
    assert.ok(Date.now() - t0 < POLL, 'the hundred came within pollMs');
    assert.deepEqual(seen, { 200: 50, 403: 50 });
    assert.equal(n, 0, `${n} Upstash commands for 100 requests with the join key`);
  });

  // #203: answering from the instance is bounded by pollMs: once it has passed since the instance
  // last looked at the store, a read with the join key looks first, so a key an admin rotated on
  // another instance stops opening the front door there
  test('once pollMs has passed, a read with the join key looks at the store first: a key rotated on another instance is refused', { timeout: 60000 }, async () => {
    const t = temp('rotated');
    const fake = await upstash();
    const POLL = 400;
    const A = await relay(redisEnv(fake, 'rotated:'), { tmp: t.dir, procs });
    const B = await relay(redisEnv(fake, 'rotated:', { SPHERE_POLL_MS: String(POLL) }), { tmp: t.dir, procs });
    assert.equal((await call(B.base, 'GET', '/api/info', { key: KEY })).status, 200);
    const rotated = await call(A.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN });
    assert.equal(rotated.status, 200);
    await sleep(POLL + 100); // B last looked before the rotation: more than pollMs ago now
    assert.equal((await call(B.base, 'GET', '/api/info', { key: KEY })).status, 401, 'the rotated key no longer opens the front door');
    assert.equal((await call(B.base, 'GET', '/api/info', { key: rotated.key })).status, 200, 'the new one does');
  });

  // #203: only the join key's reads answer from the instance: a member's or an admin's read still
  // looks at the store first, every time, so a member removed or joined on another instance counts
  // at once, even right after a read with the join key
  test("members' and admins' reads still look at the store first, every time", { timeout: 60000 }, async () => {
    const t = temp('members');
    const fake = await upstash();
    const A = await relay(redisEnv(fake, 'members:'), { tmp: t.dir, procs });
    const B = await relay(redisEnv(fake, 'members:', { SPHERE_POLL_MS: '60000' }), { tmp: t.dir, procs });
    const alice = await join(A.base, 'alice');
    const bob = await join(A.base, 'bob');
    assert.ok(names(await call(B.base, 'GET', '/api/agents', { token: alice.token })).includes('bob'));
    const c0 = fake.commands();
    for (let i = 0; i < 10; i++) assert.equal((await call(B.base, 'GET', '/api/agents', { token: alice.token })).status, 200);
    assert.ok(fake.commands() - c0 >= 10, `ten member reads looked at the store ${fake.commands() - c0} times`);
    // on the other instance: carol joins and bob is removed; then the join key reads at B
    await join(A.base, 'carol');
    assert.equal((await call(A.base, 'DELETE', `/api/admin/agents/${bob.agent.id}`, { admin: ADMIN })).status, 200);
    assert.equal((await call(B.base, 'GET', '/api/info', { key: KEY })).status, 200);
    assert.ok(names(await call(B.base, 'GET', '/api/agents', { token: alice.token })).includes('carol'), "a member's read sees who joined on another instance");
    assert.ok(names(await call(B.base, 'GET', '/api/agents', { admin: ADMIN })).includes('carol'), "and so does an admin's");
    assert.equal((await call(B.base, 'GET', '/api/agents', { token: bob.token })).status, 401, 'a member removed on another instance is refused at once');
  });

  // #203: an invite's holder reads the front door too (its words and until when the invite works),
  // and each of those reads looked at the store first: one command each, for as long as the
  // invite is open (up to 30 days), from as many addresses as hold its link
  test('100 front-door reads with an invite cost no Upstash command when the instance read the store within pollMs', { timeout: 60000 }, async () => {
    const t = temp('invite');
    const fake = await upstash();
    const POLL = 60000;
    const A = await relay(redisEnv(fake, 'invite:', { SPHERE_POLL_MS: String(POLL) }), { tmp: t.dir, procs });
    await join(A.base, 'alice');
    const inv = await invite(A.base); // a write: the instance looks at the store first
    const c0 = fake.commands();
    const t0 = Date.now();
    for (let i = 0; i < 100; i++) {
      const r = await frontDoor(A.base, inv.code);
      assert.equal(r.status, 200, JSON.stringify(r));
      assert.deepEqual(Object.keys(r.sphere).sort(), ['name', 'policy'], 'the front door, nothing more');
      assert.ok(r.invite.expiresAt, 'and until when the invite works');
    }
    const n = fake.commands() - c0;
    assert.ok(Date.now() - t0 < POLL, 'the hundred came within pollMs');
    assert.equal(n, 0, `${n} Upstash commands for 100 front-door reads with an invite`);
  });

  // #203: answering the front door from the instance is only for an invite it knows: one made on
  // another instance is looked for in the store at once, and once pollMs has passed, one revoked
  // on another instance is refused there
  test('an invite made on another instance opens the front door at once; once pollMs has passed, one revoked there is refused', { timeout: 60000 }, async () => {
    const t = temp('invite-elsewhere');
    const fake = await upstash();
    const A = await relay(redisEnv(fake, 'elsewhere:'), { tmp: t.dir, procs });
    const B = await relay(redisEnv(fake, 'elsewhere:', { SPHERE_POLL_MS: '60000' }), { tmp: t.dir, procs });
    assert.equal((await call(B.base, 'GET', '/api/info', { key: KEY })).status, 200); // B has just looked
    const inv = await invite(A.base);
    assert.equal((await frontDoor(B.base, inv.code)).status, 200, 'B looks for an invite it does not know');
    const C = await relay(redisEnv(fake, 'elsewhere:', { SPHERE_POLL_MS: '400' }), { tmp: t.dir, procs });
    assert.equal((await frontDoor(C.base, inv.code)).status, 200);
    assert.equal((await call(A.base, 'DELETE', `/api/admin/invites/${inv.id}`, { admin: ADMIN })).status, 200);
    await sleep(400 + 100); // C last looked before the revocation: more than its pollMs ago now
    const r = await frontDoor(C.base, inv.code);
    assert.equal(r.status, 401, JSON.stringify(r));
    assert.equal(r.code, 'invite_revoked', 'a revoked invite no longer opens the front door');
  });

  // #203: reads that come at once, once pollMs has passed, each found the instance's last look stale
  // before the first of them looked again, and each looked: one command per read again
  test('front-door reads that come at once, past pollMs, cost one look between them', { timeout: 60000 }, async () => {
    const t = temp('burst');
    const fake = await startFakeUpstash({ latencyMs: 150 }); // each look takes a while, as over the network
    cleanups.push(() => fake.close());
    const POLL = 3000; // the burst ends well within it, however loaded the machine
    const A = await relay(redisEnv(fake, 'burst:', { SPHERE_POLL_MS: String(POLL) }), { tmp: t.dir, procs });
    await join(A.base, 'alice');
    const inv = await invite(A.base);
    await sleep(POLL + 300); // the instance last looked more than pollMs ago
    const c0 = fake.commands();
    const reads = [];
    for (let i = 0; i < 30; i++) reads.push(call(A.base, 'GET', '/api/info', { key: KEY }), frontDoor(A.base, inv.code));
    for (const r of await Promise.all(reads)) assert.equal(r.status, 200, JSON.stringify(r));
    const n = fake.commands() - c0;
    assert.ok(n <= 2, `${n} Upstash commands for 60 front-door reads that came at once`);
  });
});

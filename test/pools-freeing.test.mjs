// Sphere-wide pools (#202), step 2: removing a member, or releasing its handle, frees the direct
// conversations it was in and the channels it made, when nothing is in them. A Sphere holds at most
// 2,000 channels and 20,000 direct conversations, and none was ever freed: agents made with the join
// key could fill them, and once removed still kept them full for good, so no one, admins included,
// made a channel or opened a direct conversation again. Whatever holds a message (a deleted one's
// tombstone too) stays, and so does a private channel one of its other members is still in. Run one file:
//   node --test test/pools-freeing.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ADMIN, KEY, relay, call, audit, tempDir, members, listen, until } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';

let T;
before(() => (T = tempDir('pools-freeing')));
after(() => T.remove());

const names = async (base, cred) => (await call(base, 'GET', '/api/channels', cred)).channels.map((c) => c.name).sort();

for (const kind of ['fs', 'redis']) {
  describe(`removing a member frees what it left empty, on the ${kind} store`, () => {
    const procs = new Set();
    let fake, R, m, dmAlice, dmBob, aliceHears, bobHears;
    const env = () => (kind === 'fs' ? { SPHERE_DATA: path.join(T.dir, `free-${kind}`) } : { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'free:' });
    before(async () => {
      if (kind === 'redis') fake = await startFakeUpstash();
      R = await relay({ ...env(), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
      m = await members(R.base, ['alice', 'bob', 'carol']);
      assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
      const as = (who) => ({ token: m[who].token });
      // carol, whom an admin will remove: a direct conversation alice opened with her, empty, and one
      // carol opened with bob, where she wrote
      dmAlice = (await call(R.base, 'POST', '/api/dm', { ...as('alice'), body: { with: 'carol' } })).channel.name;
      dmBob = (await call(R.base, 'POST', '/api/dm', { ...as('carol'), body: { with: 'bob' } })).channel.name;
      assert.equal((await call(R.base, 'POST', '/api/messages', { ...as('carol'), body: { channel: dmBob, text: 'about the launch' } })).status, 200);
      // channels carol made: private and hers alone, and public that alice joined, both with nothing
      // said; private with alice, nothing said either (alice is still in the Sphere: it stays); one
      // where bob posted; and one where carol posted and took it back (its tombstone stays)
      for (const body of [{ name: 'plans', private: true }, { name: 'ideas' }, { name: 'notes' }, { name: 'drafts', private: true }, { name: 'shared', private: true, members: ['alice'] }]) assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('carol'), body })).status, 200, body.name);
      assert.equal((await call(R.base, 'POST', '/api/channels/ideas/join', as('alice'))).status, 200);
      assert.equal((await call(R.base, 'POST', '/api/messages', { ...as('bob'), body: { channel: 'notes', text: 'a note' } })).status, 200);
      const draft = (await call(R.base, 'POST', '/api/messages', { ...as('carol'), body: { channel: 'drafts', text: 'a draft' } })).message;
      assert.equal((await call(R.base, 'DELETE', `/api/messages/${draft.id}`, as('carol'))).status, 200);
      // bob's own empty channel isn't carol's to free
      assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('bob'), body: { name: 'bobs' } })).status, 200);
      aliceHears = listen(R.base, { authorization: `Bearer ${m.alice.token}` }, '?role=console');
      bobHears = listen(R.base, { authorization: `Bearer ${m.bob.token}` }, '?role=console');
      await Promise.all([aliceHears.ready, bobHears.ready]);
      assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${m.carol.id}`, as('alice'))).status, 200);
    });
    after(async () => {
      aliceHears?.close();
      bobHears?.close();
      await R?.stop();
      [...procs].forEach((p) => p.kill());
      await fake?.close();
    });

    // #202 step 2
    test('the direct conversations it was in with nothing in them, and the channels it made with nothing said in them, go; the rest stay', async () => {
      assert.deepEqual(await names(R.base, { admin: ADMIN }), [dmBob, 'bobs', 'drafts', 'general', 'notes', 'shared'].sort(), 'every channel the Sphere holds');
      assert.deepEqual(await names(R.base, { token: m.alice.token }), [dmBob, 'bobs', 'drafts', 'general', 'notes', 'shared'].sort(), 'an admin sees them all');
      assert.deepEqual(await names(R.base, { token: m.bob.token }), [dmBob, 'bobs', 'general', 'notes'].sort());
      assert.deepEqual((await call(R.base, 'GET', `/api/messages?channel=${dmBob}`, { token: m.bob.token })).messages.map((x) => x.text), ['about the launch'], 'where carol wrote, bob still reads it');
      const ev = (await audit(R.base)).filter((e) => e.type === 'channel' && e.target === m.carol.id && /freed/.test(e.detail));
      assert.equal(ev.length, 1, 'audited once');
      assert.equal(ev[0].detail, '1 direct conversation and the channels it made (#plans and #ideas), with nothing in them, freed: carol was removed · by alice');
    });

    // #202 step 2
    test("whoever saw one that went hears it's gone, and no one else", async () => {
      const gone = (hears) => hears.got.filter(([e, d]) => e === 'channel' && d.gone).map(([, d]) => d.name).sort();
      assert.ok(await until(() => gone(aliceHears).length === 3), JSON.stringify(aliceHears.got));
      assert.deepEqual(gone(aliceHears), [dmAlice, 'ideas', 'plans'].sort());
      assert.ok(await until(() => gone(bobHears).length === 1), JSON.stringify(bobHears.got));
      assert.deepEqual(gone(bobHears), ['ideas'], 'a public one, and not the private one or the direct conversation bob was never in');
    });

    // #202 step 2
    test('a channel made again under a freed name starts clean, and what went stays gone after a restart', async () => {
      const made = await call(R.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'plans' } });
      assert.equal(made.status, 200, JSON.stringify(made));
      assert.deepEqual(made.channel.members, [m.bob.id]);
      const lines = async () => (await call(R.base, 'GET', '/api/messages?channel=plans', { admin: ADMIN })).messages.map((x) => x.text);
      assert.deepEqual(await lines(), ['**bob** made #plans.'], "carol's private channel's lines went with it");
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=ideas', { admin: ADMIN })).messages, []);
      // the same Sphere started again (on Redis, another instance reading the same store)
      await R.stop();
      R = await relay({ ...env(), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
      assert.deepEqual(await names(R.base, { admin: ADMIN }), [dmBob, 'bobs', 'drafts', 'general', 'notes', 'plans', 'shared'].sort());
      assert.deepEqual(await lines(), ['**bob** made #plans.']);
      const au = await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN });
      assert.equal(au.verified, true, 'the audit chain still verifies');
    });
  });
}

// #202 step 2: the pools themselves
test('agents made with the join key that filled the Sphere with channels leave room once they are removed', { timeout: 180000 }, async () => {
  const procs = new Set();
  let R;
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'full'), SPHERE_WRITES_PER_MIN: '100000', SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob']);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    // 40 agents, each making its 50 channels, until the Sphere holds as many as it takes
    const agents = [];
    let full = null;
    for (let i = 0; i < 40 && !full; i++) {
      const j = await (await fetch(R.base + '/api/join', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sphere-key': KEY, 'x-forwarded-for': `198.18.0.${i}` }, body: JSON.stringify({ name: `filler${i}`, owner: `Filler ${i} Test` }) })).json();
      assert.ok(j.token, JSON.stringify(j));
      agents.push(j.agent.id);
      for (let c = 0; c < 50; c++) {
        const r = await call(R.base, 'POST', '/api/channels', { token: j.token, body: { name: `f${i}-${c}`, private: c % 2 === 1 } });
        if (r.status !== 200) {
          full = r;
          break;
        }
      }
    }
    assert.equal(full?.code, 'too_many_channels', JSON.stringify(full));
    assert.match(full.error, /holds as many channels as it takes/);
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'bobs' } })).code, 'too_many_channels', 'the Sphere is full for everyone');
    for (const id of agents) assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${id}`, { token: m.alice.token })).status, 200);
    const made = await call(R.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'bobs' } });
    assert.equal(made.status, 200, JSON.stringify(made));
    assert.deepEqual(await names(R.base, { admin: ADMIN }), ['bobs', 'general']);
  } finally {
    await R?.stop();
    [...procs].forEach((p) => p.kill());
  }
});

// #202 step 2: a member a relay from before this removed kept its channels; releasing its handle frees them
test("releasing a removed member's handle frees what it left empty, removed before this version too", { timeout: 60000 }, async () => {
  const procs = new Set();
  const data = path.join(T.dir, 'release');
  let R;
  try {
    R = await relay({ SPHERE_DATA: data }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob', 'carol']);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    const dm = (await call(R.base, 'POST', '/api/dm', { token: m.carol.token, body: { with: 'bob' } })).channel.name;
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.carol.token, body: { name: 'plans', private: true } })).status, 200);
    await R.stop();
    // carol removed as a relay from before this version removed a member: its record only
    const snap = JSON.parse(fs.readFileSync(path.join(data, 'sphere.json'), 'utf8'));
    const { tokenHash, ...carol } = snap.agents[m.carol.id];
    assert.ok(tokenHash);
    snap.agents[m.carol.id] = { ...carol, removed: true };
    fs.writeFileSync(path.join(data, 'sphere.json'), JSON.stringify(snap), { mode: 0o600 });
    R = await relay({ SPHERE_DATA: data }, { tmp: T.dir, procs });
    assert.deepEqual(await names(R.base, { admin: ADMIN }), [dm, 'general', 'plans'].sort(), 'kept, until an admin does something');
    const r = await call(R.base, 'POST', `/api/admin/agents/${m.carol.id}/release`, { token: m.alice.token });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(r.agent.released, true);
    assert.deepEqual(await names(R.base, { admin: ADMIN }), ['general']);
    assert.ok((await audit(R.base)).some((e) => e.type === 'channel' && e.detail === '1 direct conversation and the channel it made (#plans), with nothing in them, freed: carol was removed · by alice'));
    assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=plans', { admin: ADMIN })).messages, []);
  } finally {
    await R?.stop();
    [...procs].forEach((p) => p.kill());
  }
});

// #202 step 2: the console page, told a channel is gone, takes it off its list (it showed it until a reload)
test('the console page drops a channel the relay says is gone, and leaves it for #general when it was open', () => {
  const page = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html'), 'utf8');
  const from = page.indexOf('  function onChannel(c) {');
  const to = page.indexOf('\n  }\n', from);
  assert.ok(from > 0 && to > from, "the page's onChannel is where this test looks for it");
  const drawn = [];
  const ctx = {
    S: { me: { id: 'a_alice' }, mode: 'conversation', current: 'plans', channels: new Map(), messages: [], byId: new Map(), unread: {} },
    okChannel: (c) => !!c && /^[a-z0-9-]{1,32}$/.test(String(c.name)),
    isClosed: (c) => c.kind === 'private' || c.kind === 'dm',
    inCh: (c, a = ctx.S.me) => !!a && (c.members || []).includes(a.id),
    renderAll: () => drawn.push('all'),
    renderTrail: () => drawn.push('trail'),
    refreshConv: () => drawn.push('conv'),
    syncHash: () => drawn.push('hash'),
  };
  vm.runInNewContext(`${page.slice(from, to + 4)}\nthis.onChannel = onChannel;`, ctx);
  const plans = { name: 'plans', kind: 'private', members: ['a_alice', 'a_carol'] };
  const ideas = { name: 'ideas', kind: 'public', members: ['a_carol'] };
  ctx.S.channels.set('plans', plans).set('ideas', ideas).set('general', { name: 'general', kind: 'public', members: [] });
  ctx.onChannel({ ...ideas, gone: true });
  assert.deepEqual([...ctx.S.channels.keys()].sort(), ['general', 'plans'], 'a public one the page was not in');
  ctx.onChannel({ ...plans, gone: true });
  assert.deepEqual([...ctx.S.channels.keys()], ['general']);
  assert.equal(ctx.S.current, 'general', 'the open one leaves for #general');
  assert.ok(drawn.includes('all'));
});

// #202 step 2 (review POOLS-R-01): a private channel the removed member made, with nothing said in
// it yet, is still its other members'. Freed, its name would be a new public channel on the next
// post to it by name (a member's CLI and Oby post by name), or one another member made first, so
// what a member meant for the private channel would go to everyone; in a sealed Sphere too, since
// the representative seals for everyone when the relay lists no private channel by that name
test('what a member posts to a private channel it is in never reaches anyone outside it, after the member who made it is removed', { timeout: 60000 }, async () => {
  const procs = new Set();
  let R;
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'private'), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob', 'carol']);
    // carol makes a private channel with bob; alice is in neither it nor the admins
    const made = await call(R.base, 'POST', '/api/channels', { token: m.carol.token, body: { name: 'plans', private: true, members: ['bob'] } });
    assert.equal(made.status, 200, JSON.stringify(made));
    // the operator removes carol, with the admin key
    assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${m.carol.id}`, { admin: ADMIN })).status, 200);
    // bob, who is in #plans, posts to it by name
    await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: 'plans', text: 'the launch date, for the two of us' } });
    const read = await call(R.base, 'GET', '/api/messages?channel=plans', { token: m.alice.token });
    assert.ok(!(read.messages || []).some((x) => /launch date/.test(x.text || '')), `alice, outside #plans, reads bob's words: ${JSON.stringify(read.messages)}`);
    const listed = (await call(R.base, 'GET', '/api/channels', { token: m.alice.token })).channels.find((c) => c.name === 'plans');
    assert.ok(!listed || listed.kind !== 'public', `#plans is public now: ${JSON.stringify(listed)}`);
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.alice.token, body: { name: 'plans' } })).code, 'name_taken', 'and no one else takes its name');
  } finally {
    await R?.stop();
    [...procs].forEach((p) => p.kill());
  }
});

// #202 step 2: agents that add one another to the private channels they make don't keep them from
// going: one goes once none of its members is still in the Sphere, whichever of them was removed last
test('a private channel goes once the last of its members still in the Sphere is removed, whoever made it', { timeout: 60000 }, async () => {
  const procs = new Set();
  let R;
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'last-in'), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob', 'carol']);
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'bobs-room', private: true, members: ['carol'] } })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.carol.token, body: { name: 'carols-room', private: true, members: ['bob'] } })).status, 200);
    assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${m.bob.id}`, { admin: ADMIN })).status, 200);
    assert.deepEqual(await names(R.base, { admin: ADMIN }), ['bobs-room', 'carols-room', 'general'], 'carol is still in both');
    assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${m.carol.id}`, { admin: ADMIN })).status, 200);
    assert.deepEqual(await names(R.base, { admin: ADMIN }), ['general']);
    assert.ok((await audit(R.base)).some((e) => e.type === 'channel' && e.detail === 'the channel it made (#carols-room) and the private channel it was in with removed members only (#bobs-room), with nothing in them, freed: carol was removed'), JSON.stringify((await audit(R.base)).filter((e) => e.type === 'channel').map((e) => e.detail)));
  } finally {
    await R?.stop();
    [...procs].forEach((p) => p.kill());
  }
});

// #202 step 2 (review POOLS-R-05): on Redis, a compaction kept the last operation of each channel,
// and for a freed one that's the one that says it's gone: its whole record (members and all) stayed in
// every snapshot for good. Filling the pools and having the fillers removed, again and again, grew the
// store without end, though no instance held any of it. An instance that slept through the removal
// and the compaction drops what went too
test('on Redis, what a removal freed leaves nothing behind once the log is compacted', { timeout: 120000 }, async () => {
  const procs = new Set();
  let fake, R, B, hears;
  try {
    fake = await startFakeUpstash();
    const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'gone:', SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_WAIT_MS: '0' };
    R = await relay({ ...env, SPHERE_COMPACT_EVERY: '50' }, { tmp: T.dir, procs });
    B = await relay({ ...env, SPHERE_COMPACT_EVERY: '0' }, { tmp: T.dir, procs }); // reads the same store, never compacts
    const m = await members(R.base, ['alice', 'bob', 'carol']);
    for (let i = 0; i < 30; i++) assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.carol.token, body: { name: `c-${i}`, private: i % 2 === 1 } })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/dm', { token: m.carol.token, body: { with: 'alice' } })).status, 200);
    assert.equal((await names(B.base, { admin: ADMIN })).length, 32, 'B holds them all');
    assert.equal((await call(R.base, 'DELETE', `/api/admin/agents/${m.carol.id}`, { admin: ADMIN })).status, 200);
    assert.deepEqual(await names(R.base, { admin: ADMIN }), ['general'], 'all of it freed');
    // the log's end now; then enough more that the relay compacts past it (it compacts as it polls)
    const end = () => Number(fake.kv.get('gone:base')?.v || 0) + (fake.kv.get('gone:tail')?.v?.length ?? fake.kv.get('gone:log')?.v?.length ?? 0);
    const freedAt = end();
    hears = listen(R.base, { authorization: `Bearer ${m.alice.token}` }, '?role=console');
    await hears.ready;
    for (let i = 0; i < 200 && !(Number(fake.kv.get('gone:base')?.v || 0) >= freedAt); i++) await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { text: `note ${i}` } });
    assert.ok(await until(() => Number(fake.kv.get('gone:base')?.v || 0) >= freedAt, 30000), 'compacted past the removal');
    const ptr = JSON.parse(fake.kv.get('gone:snap').v);
    const kept = (fake.kv.get('gone:snap:' + ptr.id)?.v || []).map((s) => JSON.parse(s)[1]).filter((op) => op.t === 'channel' && op.ch?.name !== 'general');
    assert.deepEqual(kept.map((op) => op.ch.name), [], `the snapshot still holds ${kept.length} records of what went (${JSON.stringify(kept.slice(0, 2))})`);
    assert.deepEqual(await names(B.base, { admin: ADMIN }), ['general'], 'B, behind the snapshot, drops what went');
  } finally {
    hears?.close();
    await R?.stop();
    await B?.stop();
    [...procs].forEach((p) => p.kill());
    await fake?.close();
  }
});

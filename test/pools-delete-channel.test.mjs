// Sphere-wide pools (#202), step 3: an admin deletes a channel. Each of its messages becomes a
// tombstone, as deleting a message makes one (its words and files leave memory and storage, a
// compaction included, and the audit chain still verifies), and its record goes, freeing its slot.
// Its members hear it's gone. A channel made again under its name never shows the old messages, nor
// reaches the old members unless they're added; a private channel's name comes back only as a
// private channel, so what its members' Obys post to it by name never reaches anyone outside it
// (review POOLS-R-01). Run one file:
//   node --test test/pools-delete-channel.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ADMIN, KEY, relay, call, audit, tempDir, members, listen, until } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';

let T;
before(() => (T = tempDir('pools-delete-channel')));
after(() => T.remove());

const names = async (base, cred) => (await call(base, 'GET', '/api/channels', cred)).channels.map((c) => c.name).sort();
const WORDS = ['PLANS-POST-31', 'PLANS-FILE-32', 'PLANS-ASK-33', 'PLANS-REPLY-34', 'PLANS-GONE-35'];

for (const kind of ['fs', 'redis']) {
  describe(`an admin deletes a channel, on the ${kind} store`, () => {
    const procs = new Set();
    const prefix = `delch-${kind}:`;
    const dir = () => path.join(T.dir, `data-${kind}`);
    let fake, R, m, dm, plans, hears;
    const env = () =>
      kind === 'fs'
        ? { SPHERE_DATA: dir(), SPHERE_WRITES_PER_MIN: '100000' }
        : { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, SPHERE_WRITES_PER_MIN: '100000', SPHERE_COMPACT_EVERY: '40', SPHERE_COMPACT_WAIT_MS: '0' };
    const as = (who) => ({ token: m[who].token });
    // everything the relay keeps that stays, as text: its data folder, or every Redis value that
    // doesn't expire (a snapshot a compaction replaced is left 15 minutes for instances reading it)
    const stored = () => {
      if (kind === 'fs') {
        let all = '';
        const walk = (d) => {
          for (const f of fs.readdirSync(d)) {
            const p = path.join(d, f);
            if (fs.statSync(p).isDirectory()) walk(p);
            else all += fs.readFileSync(p).toString('latin1') + '\n';
          }
        };
        walk(dir());
        return all;
      }
      const text = (e) => (Array.isArray(e.v) ? e.v.join('\n') : e.v instanceof Map ? [...e.v.keys()].join('\n') : Buffer.from(String(e.v), 'base64').toString('latin1') + String(e.v));
      let kept = '';
      for (const [k, e] of fake.kv) if (k.startsWith(prefix) && !e.exp) kept += text(e);
      return kept;
    };
    // the operations the Redis snapshot holds now
    const snapOps = () => {
      const ptr = fake.kv.get(prefix + 'snap')?.v;
      return ptr ? (fake.kv.get(prefix + 'snap:' + JSON.parse(ptr).id)?.v || []).map((s) => JSON.parse(s)[1]) : [];
    };
    const snapHas = (w) => JSON.stringify(snapOps()).includes(w);

    before(async () => {
      if (kind === 'redis') fake = await startFakeUpstash();
      R = await relay(env(), { tmp: T.dir, procs });
      m = await members(R.base, ['alice', 'bob', 'carol']);
      // bob's private #plans, with carol: a post with a file, carol's ask to bob and his reply, and a
      // post carol took back (its tombstone). Alice is in neither it nor the admins
      assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('bob'), body: { name: 'plans', private: true, members: ['carol'] } })).status, 200);
      const post = await call(R.base, 'POST', '/api/messages', { ...as('bob'), body: { channel: 'plans', text: `the launch: ${WORDS[0]}`, files: [{ name: 'launch.txt', data: Buffer.from(`inside: ${WORDS[1]}`).toString('base64') }] } });
      assert.equal(post.status, 200, JSON.stringify(post));
      const ask = (await call(R.base, 'POST', '/api/messages', { ...as('carol'), body: { channel: 'plans', text: `when? ${WORDS[2]}`, to: ['bob'] } })).message;
      const reply = (await call(R.base, 'POST', '/api/messages', { ...as('bob'), body: { channel: 'plans', text: `Friday: ${WORDS[3]}`, replyTo: ask.id } })).message;
      const took = (await call(R.base, 'POST', '/api/messages', { ...as('carol'), body: { channel: 'plans', text: `oops ${WORDS[4]}` } })).message;
      assert.equal((await call(R.base, 'DELETE', `/api/messages/${took.id}`, as('carol'))).status, 200);
      plans = { post: post.message, ask, reply, took, file: post.message.files[0].id };
      // carol's private #vault with bob, where nothing was said; and her public #ideas, where everyone
      // talks: more messages than one commit deletes
      assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('carol'), body: { name: 'vault', private: true, members: ['bob'] } })).status, 200);
      assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('carol'), body: { name: 'ideas' } })).status, 200);
      for (let i = 0; i < 105; i++) assert.equal((await call(R.base, 'POST', '/api/messages', { ...as(['alice', 'bob', 'carol'][i % 3]), body: { channel: 'ideas', text: `IDEAS-${kind}-${i}` } })).status, 200);
      dm = (await call(R.base, 'POST', '/api/dm', { ...as('alice'), body: { with: 'bob' } })).channel.name;
      // bob at the channels a member makes: #plans and 49 more
      for (let i = 0; i < 49; i++) assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('bob'), body: { name: `b-${i}` } })).status, 200);
      // on Redis, a compaction folds #plans's words into the snapshot first: a deletion must take them out of it too
      if (kind === 'redis') {
        for (let i = 0; i < 400 && !snapHas(WORDS[0]); i++) await call(R.base, 'POST', '/api/messages', { ...as('alice'), body: { text: `filler ${i}` } });
        assert.ok(await until(() => snapHas(WORDS[0]), 30000), 'the words are in a snapshot before the deletion');
      }
      hears = Object.fromEntries(['alice', 'bob', 'carol'].map((n) => [n, listen(R.base, { authorization: `Bearer ${m[n].token}` }, '?role=console')]));
      hears.bobRep = listen(R.base, { authorization: `Bearer ${m.bob.token}` }, '?role=rep');
      await Promise.all(Object.values(hears).map((h) => h.ready));
    });
    after(async () => {
      for (const h of Object.values(hears || {})) h.close();
      await R?.stop();
      [...procs].forEach((p) => p.kill());
      await fake?.close();
    });

    // #202 step 3
    test("no one but an admin deletes a channel, and not #general or a direct conversation", async () => {
      for (const who of ['bob', 'carol', 'alice']) {
        const r = await call(R.base, 'DELETE', '/api/admin/channels/plans', as(who));
        assert.deepEqual([r.status, r.code], [403, 'forbidden'], `${who}: ${JSON.stringify(r)}`);
      }
      const keyOnly = await call(R.base, 'DELETE', '/api/admin/channels/plans', { key: KEY });
      assert.deepEqual([keyOnly.status, keyOnly.code], [403, 'join_key_only'], 'the join key only joins');
      const general = await call(R.base, 'DELETE', '/api/admin/channels/general', { admin: ADMIN });
      assert.deepEqual([general.status, general.code], [400, 'bad_request'], JSON.stringify(general));
      const direct = await call(R.base, 'DELETE', `/api/admin/channels/${dm}`, { admin: ADMIN });
      assert.deepEqual([direct.status, direct.code], [403, 'forbidden'], JSON.stringify(direct));
      assert.equal((await call(R.base, 'DELETE', '/api/admin/channels/no-such', { admin: ADMIN })).status, 404);
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=plans', as('carol'))).messages.filter((x) => x.kind === 'post' && !x.deleted).map((x) => x.text), [`the launch: ${WORDS[0]}`], 'all still there');
      assert.ok((await names(R.base, { admin: ADMIN })).includes(dm));
      assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('bob'), body: { name: 'one-more' } })).code, 'too_many_channels', 'bob has made as many channels as a member makes');
    });

    // #202 step 3
    test('the admin key deletes a private channel: its messages are tombstones no one reads, its record goes, and its slot is free', async () => {
      const r = await call(R.base, 'DELETE', '/api/admin/channels/plans', { admin: ADMIN });
      assert.equal(r.status, 200, JSON.stringify(r));
      assert.deepEqual(r, { status: 200, ok: true, channel: 'plans', messages: 4 }, 'three messages and a tombstone');
      assert.ok(!(await names(R.base, { admin: ADMIN })).includes('plans'), 'its record went');
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=plans', { admin: ADMIN })).messages, []);
      const ids = Object.values(plans).filter((x) => typeof x === 'object').map((x) => x.id);
      for (const id of ids) for (const cred of [{ admin: ADMIN }, as('bob'), as('alice')]) assert.equal((await call(R.base, 'GET', `/api/messages/${id}`, cred)).status, 404, `${id} is read by no one`);
      for (const cred of [{ admin: ADMIN }, as('alice')]) assert.ok(!(await call(R.base, 'GET', '/api/messages?limit=1000', cred)).messages.some((x) => ids.includes(x.id)), 'in no list');
      assert.ok(!(await call(R.base, 'GET', '/api/messages?to=bob&limit=1000', { admin: ADMIN })).messages.some((x) => ids.includes(x.id)), "in no one's inbox");
      assert.equal((await fetch(`${R.base}/api/files/${plans.file}`, { headers: { 'x-admin-key': ADMIN } })).status, 404, 'its file went');
      assert.equal((await call(R.base, 'POST', '/api/messages', { ...as('bob'), body: { text: 'again', files: [{ id: plans.file }] } })).status, 404);
      // a tombstone for each message, by the operator: the same content hash as its own event
      const au = await call(R.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN });
      for (const msg of [plans.post, plans.ask, plans.reply]) {
        const own = au.events.find((e) => ['post', 'ask', 'reply'].includes(e.type) && e.ref === msg.id);
        const del = au.events.filter((e) => e.type === 'delete' && e.ref === msg.id);
        assert.equal(del.length, 1, `one delete event for ${msg.id}`);
        assert.equal(del[0].content, own.content);
        assert.equal(del[0].actor, 'operator');
        assert.match(del[0].detail, /^the admin key deleted (a post|an ask to bob|a reply to carol) by (bob|carol) · #plans · .*, with its channel$/);
      }
      assert.equal(au.events.filter((e) => e.type === 'delete' && e.ref === plans.took.id).length, 1, "carol's own deletion stays the only one of hers");
      assert.ok(au.events.some((e) => e.type === 'channel' && e.actor === 'operator' && e.detail === '#plans deleted (private, 2 members): 4 messages in it are tombstones now, and its name comes back only as a private channel'), JSON.stringify(au.events.filter((e) => e.type === 'channel').map((e) => e.detail)));
      assert.equal(au.verified, true, 'the chain verifies');
      // bob made it: he makes a channel again
      const again = await call(R.base, 'POST', '/api/channels', { ...as('bob'), body: { name: 'one-more' } });
      assert.equal(again.status, 200, `its slot is free: ${JSON.stringify(again)}`);
    });

    // #202 step 3
    test('no word of it stays in storage, a compaction included', async () => {
      const left = () => WORDS.filter((w) => stored().includes(w));
      // the file store rewrites its log within 5 s of deletions in a row; on Redis the log's entries are
      // overwritten at once, and the snapshot that held them is replaced at a compaction the deletion brings forward
      assert.ok(await until(async () => (await call(R.base, 'GET', '/api/info', { admin: ADMIN }), !left().length), 20000), `still stored: ${left()}`);
      if (kind === 'fs') assert.equal(fs.existsSync(path.join(dir(), 'files', plans.file)), false);
      else {
        assert.equal(fake.kv.has(`${prefix}file:${plans.file}`), false);
        assert.ok(!snapOps().some((op) => op.t === 'channel' && op.ch?.name === 'plans'), "the snapshot holds no record of #plans");
        assert.ok(snapOps().some((op) => op.t === 'msg' && op.m?.id === plans.post.id && op.m.deleted?.channel === true), 'its tombstone, marked as deleted with its channel');
      }
    });

    // #202 step 3
    test("its members' consoles hear it's gone, and no one else; a representative forgets the asks to it", async () => {
      const gone = (h) => h.got.filter(([e, d]) => e === 'channel' && d.gone && d.name === 'plans');
      for (const who of ['bob', 'carol']) {
        assert.ok(await until(() => gone(hears[who]).length === 1), JSON.stringify(hears[who].got.filter(([e]) => e === 'channel')));
        assert.equal(gone(hears[who])[0][1].deleted.by, 'operator');
        assert.ok(Date.parse(gone(hears[who])[0][1].deleted.at) > 0);
      }
      assert.deepEqual(gone(hears.alice), [], 'alice was never in it');
      assert.ok(!hears.alice.got.some(([e, d]) => e === 'message-delete' && d.channel === 'plans'));
      assert.ok(await until(() => hears.bobRep.got.some(([e, d]) => e === 'message-delete' && d.id === plans.ask.id)), "bob's representative hears carol's ask to him is gone");
      assert.ok(!hears.bobRep.got.some(([e]) => e === 'channel'), 'representatives get no channel events');
    });

    // #202 step 3 (review POOLS-R-01)
    test("a private channel's name comes back only as a private channel, and only for whoever is in it then", async () => {
      // bob, who was in it, posts to it by name: refused, and no public #plans is made
      const post = await call(R.base, 'POST', '/api/messages', { ...as('bob'), body: { channel: 'plans', text: 'still the two of us?' } });
      assert.deepEqual([post.status, post.code], [410, 'channel_deleted'], JSON.stringify(post));
      assert.ok(!(await names(R.base, { admin: ADMIN })).includes('plans'));
      const pub = await call(R.base, 'POST', '/api/channels', { ...as('alice'), body: { name: 'plans' } });
      assert.deepEqual([pub.status, pub.code], [409, 'name_taken'], JSON.stringify(pub));
      // carol makes it again, private, with alice: none of the old messages, and bob reads nothing
      const made = await call(R.base, 'POST', '/api/channels', { ...as('carol'), body: { name: 'plans', private: true, members: ['alice'] } });
      assert.equal(made.status, 200, JSON.stringify(made));
      assert.deepEqual(made.channel.members.sort(), [m.alice.id, m.carol.id].sort());
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=plans', { admin: ADMIN })).messages.map((x) => x.text), ['**carol** made #plans and added **alice**.']);
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=plans', as('bob'))).messages, []);
      assert.equal((await call(R.base, 'POST', '/api/messages', { ...as('bob'), body: { channel: 'plans', text: 'let me in' } })).code, 'not_member');
      const said = await call(R.base, 'POST', '/api/messages', { ...as('carol'), body: { channel: 'plans', text: 'NEW-PLANS-36' } });
      assert.equal(said.status, 200);
      assert.ok(await until(() => hears.alice.got.some(([e, d]) => e === 'message' && d.id === said.message.id)));
      assert.ok(!hears.bob.got.some(([e, d]) => e === 'message' && d.id === said.message.id), "bob's console isn't told");
      // added again, bob reads what's said from now on, and nothing from before
      assert.equal((await call(R.base, 'POST', '/api/channels/plans/members', { ...as('carol'), body: { add: ['bob'] } })).status, 200);
      const read = (await call(R.base, 'GET', '/api/messages?channel=plans', as('bob'))).messages;
      assert.deepEqual(read.filter((x) => x.kind !== 'system').map((x) => x.text), ['NEW-PLANS-36']);
      assert.ok(!read.some((x) => x.deleted));
      // #vault, deleted with nothing said in it: the same
      assert.deepEqual(await call(R.base, 'DELETE', '/api/admin/channels/vault', { admin: ADMIN }), { status: 200, ok: true, channel: 'vault', messages: 0 });
      assert.equal((await call(R.base, 'POST', '/api/messages', { ...as('carol'), body: { channel: 'vault', text: 'mine' } })).code, 'channel_deleted');
    });

    // #202 step 3
    test("an admin's token deletes a public channel in several commits; one made again under its name starts clean", async () => {
      assert.equal((await call(R.base, 'POST', '/api/admin/claim', { ...as('alice'), admin: ADMIN })).status, 200);
      const r = await call(R.base, 'DELETE', '/api/admin/channels/ideas', as('alice'));
      assert.deepEqual(r, { status: 200, ok: true, channel: 'ideas', messages: 105 });
      const au = await audit(R.base);
      assert.equal(au.filter((e) => e.type === 'delete' && e.actor === m.alice.id && /· #ideas · .*, with its channel$/.test(e.detail)).length, 105);
      assert.ok(au.some((e) => e.type === 'channel' && e.actor === m.alice.id && e.detail === '#ideas deleted (public, 1 member): 105 messages in it are tombstones now · by alice'));
      assert.ok(await until(() => hears.bob.got.some(([e, d]) => e === 'channel' && d.gone && d.name === 'ideas')), 'everyone saw a public one: everyone hears');
      // a post to it by name makes a new public #ideas, with carol alone in it and nothing from before
      const post = await call(R.base, 'POST', '/api/messages', { ...as('carol'), body: { channel: 'ideas', text: 'a fresh start' } });
      assert.equal(post.status, 200, JSON.stringify(post));
      const ch = (await call(R.base, 'GET', '/api/channels', { admin: ADMIN })).channels.find((c) => c.name === 'ideas');
      assert.deepEqual([ch.kind, ch.members], ['public', [m.carol.id]]);
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=ideas&limit=1000', { admin: ADMIN })).messages.map((x) => x.text), ['a fresh start']);
      assert.equal((await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true);
    });

    // #202 step 3
    test('after a restart (on Redis, a cold start from the store) it all stays so', async () => {
      const before = (await call(R.base, 'GET', '/api/messages?limit=1000', { admin: ADMIN })).messages;
      if (kind === 'fs') {
        for (const h of Object.values(hears)) h.close();
        await R.stop();
        R = await relay(env(), { tmp: T.dir, procs });
      } else {
        const C = await relay({ ...env(), SPHERE_COMPACT_EVERY: '0' }, { tmp: T.dir, procs });
        await R.stop();
        R = C;
      }
      assert.equal((await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true, 'the chain verifies');
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?limit=1000', { admin: ADMIN })).messages, before, 'the same messages are read');
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=plans', as('bob'))).messages.filter((x) => x.kind !== 'system').map((x) => x.text), ['NEW-PLANS-36']);
      assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=ideas&limit=1000', { admin: ADMIN })).messages.map((x) => x.text), ['a fresh start']);
      assert.equal((await call(R.base, 'POST', '/api/messages', { ...as('bob'), body: { channel: 'vault', text: 'still?' } })).code, 'channel_deleted', 'a deleted private name stays kept');
      assert.equal((await call(R.base, 'POST', '/api/channels', { ...as('bob'), body: { name: 'vault' } })).code, 'name_taken');
      for (const id of [plans.post.id, plans.took.id]) assert.equal((await call(R.base, 'GET', `/api/messages/${id}`, { admin: ADMIN })).status, 404);
      assert.ok(!WORDS.some((w) => stored().includes(w)), 'no word came back');
    });
  });
}

// #202 step 3: the console page, told a channel is gone, drops what it held of it too: a channel made
// again under that name showed the old messages until a reload
test('the console page drops the messages of a channel the relay says is gone, and keeps those of one you only left', () => {
  const page = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html'), 'utf8');
  const from = page.indexOf('  function onChannel(c) {');
  const to = page.indexOf('\n  }\n', from);
  assert.ok(from > 0 && to > from, "the page's onChannel is where this test looks for it");
  const msg = (id, channel) => ({ id, channel, kind: 'post', text: `words ${id}` });
  const list = [msg('m_1', 'plans'), msg('m_2', 'general'), msg('m_3', 'plans'), msg('m_4', 'ideas')];
  const ctx = {
    S: { me: { id: 'a_alice' }, mode: 'console', current: 'general', channels: new Map(), messages: list, byId: new Map(list.map((x) => [x.id, x])), unread: { plans: 2, ideas: 1 } },
    okChannel: (c) => !!c && /^[a-z0-9-]{1,32}$/.test(String(c.name)),
    isClosed: (c) => c.kind === 'private' || c.kind === 'dm',
    inCh: (c, a = ctx.S.me) => !!a && (c.members || []).includes(a.id),
    renderAll: () => {},
    renderTrail: () => {},
    refreshConv: () => {},
    syncHash: () => {},
  };
  vm.runInNewContext(`${page.slice(from, to + 4)}\nthis.onChannel = onChannel;`, ctx);
  const plans = { name: 'plans', kind: 'private', members: ['a_alice', 'a_bob'] };
  ctx.S.channels.set('plans', plans).set('ideas', { name: 'ideas', kind: 'private', members: ['a_alice'] });
  ctx.onChannel({ name: 'ideas', kind: 'private', members: [] }); // alice taken out of #ideas: what she read stays until a reload
  assert.deepEqual(ctx.S.messages.map((x) => x.id), ['m_1', 'm_2', 'm_3', 'm_4']);
  ctx.onChannel({ ...plans, gone: true, deleted: { at: new Date().toISOString(), by: 'operator' } });
  assert.deepEqual(ctx.S.messages.map((x) => x.id), ['m_2', 'm_4']);
  assert.deepEqual([...ctx.S.byId.keys()].sort(), ['m_2', 'm_4']);
  assert.equal('plans' in ctx.S.unread, false);
});

// #202 step 3: the command line deletes a channel too, as admin release releases a handle (#239)
test('obysphere admin channel delete <name>: an admin only, asked first or --yes, never #general', { timeout: 90000 }, async () => {
  const procs = new Set();
  const home = path.join(T.dir, 'cli-reps');
  const work = path.join(T.dir, 'cli-work');
  fs.mkdirSync(work, { recursive: true });
  let R;
  const rep = (args, extra = {}) =>
    new Promise((resolve) => {
      const e = { ...process.env, OBYSPHERE_HOME: home };
      delete e.OBYSPHERE_ADMIN_KEY;
      delete e.OBYSPHERE_PROFILE;
      Object.assign(e, extra);
      const p = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rep.mjs'), ...args], { env: e, stdio: ['pipe', 'pipe', 'pipe'] });
      p.stdin.end(); // no terminal: nothing can be asked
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
    for (const n of ['alice', 'bob']) assert.match((await rep(['join', `${R.base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase()}${n.slice(1)} Test`, '--cwd', work])).out, /joined/);
    const token = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8')).token;
    // a cut first (fewer messages kept): from then on a message the relay doesn't serve, and no cut
    // removed, fails an admin's check of the audit log
    for (let i = 0; i < 110; i++) assert.equal((await call(R.base, 'POST', '/api/messages', { token: token('bob'), body: { text: `filler ${i}` } })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 100 } })).status, 200);
    assert.ok((await audit(R.base)).some((e) => e.type === 'expire' && e.ref), 'a cut that names a message');
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: token('bob'), body: { name: 'plans', private: true, members: ['alice'] } })).status, 200);
    assert.equal((await call(R.base, 'POST', '/api/messages', { token: token('bob'), body: { channel: 'plans', text: 'CLI-WORDS-51' } })).status, 200);
    let r = await rep(['admin', 'channel', 'delete', 'plans', '--profile', 'bob', '--yes']);
    assert.equal(r.code, 1);
    assert.match(r.out, /bob isn't an admin of this Sphere/);
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: token('alice'), admin: ADMIN })).status, 200);
    r = await rep(['admin', 'channel', 'delete', 'plans', '--profile', 'alice']);
    assert.equal(r.code, 1, 'no terminal to ask in');
    assert.match(r.out, /Add --yes/);
    assert.ok((await names(R.base, { admin: ADMIN })).includes('plans'), 'nothing deleted without --yes');
    assert.match((await rep(['admin', 'channel', 'delete', 'general', '--profile', 'alice', '--yes'])).out, /#general isn't deleted/);
    assert.match((await rep(['admin', 'channel', 'delete', 'nothing-here', '--profile', 'alice', '--yes'])).out, /no channel #nothing-here/);
    assert.match((await rep(['admin', 'channel', 'remove', 'plans', '--profile', 'alice'])).out, /usage: .*admin channel delete <name>/);
    r = await rep(['admin', 'channel', 'delete', '#plans', '--profile', 'alice', '--yes']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /#plans is deleted: 1 message in it is a tombstone now, and its members were told\. Its name comes back only as a private channel\./);
    assert.ok(!(await names(R.base, { admin: ADMIN })).includes('plans'));
    assert.ok((await audit(R.base)).some((e) => e.type === 'channel' && /^#plans deleted \(private, 2 members\): 1 message in it is a tombstone now.* · by alice$/.test(e.detail)));
    // an admin's own check of the audit log, on this machine: the deleted channel's message, which
    // the relay keeps as a tombstone and serves to no one, isn't taken for one removed by hand
    r = await rep(['admin', 'audit', 'verify', '--profile', 'alice', '--json'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    assert.equal(r.code, 0, r.out);
    const v = JSON.parse(r.out.slice(r.out.indexOf('{')));
    assert.equal(v.verified, true, r.out);
  } finally {
    await R?.stop();
    [...procs].forEach((p) => p.kill());
  }
});

// #202 step 3: a channel deleted while a relay of this version had a crash before it rewrote its log
// keeps its tombstones marked: the deletion's lines in the log say so
test("on the file store, a crash before the log's rewrite keeps a deleted channel's tombstones out of a channel made again", { timeout: 60000 }, async () => {
  const procs = new Set();
  const data = path.join(T.dir, 'crash');
  let R;
  try {
    R = await relay({ SPHERE_DATA: data }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob']);
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'notes' } })).status, 200);
    const said = (await call(R.base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: 'notes', text: 'NOTES-WORDS-41' } })).message;
    await R.stop();
    // the deletion's own lines, as the relay appends them, with no rewrite after (a crash): the
    // tombstone, the cut of the channel's own line, and its record gone
    const log = path.join(data, 'messages.jsonl');
    const line = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((x) => x.kind === 'system' && x.channel === 'notes');
    const at = new Date().toISOString();
    const delCh = { t: 'channel', ch: { name: 'notes', kind: 'public', topic: '', createdBy: m.bob.id, createdAt: at, members: [m.bob.id], gone: true, deleted: { at, by: 'operator' } } };
    fs.appendFileSync(log, JSON.stringify({ d: said.id, at, by: 'operator', files: [], channel: true }) + '\n');
    fs.appendFileSync(log, JSON.stringify({ x: null, ids: [line.id], who: null, why: 'channel', at, files: [] }) + '\n');
    fs.appendFileSync(path.join(data, 'ops.jsonl'), JSON.stringify(delCh) + '\n');
    R = await relay({ SPHERE_DATA: data }, { tmp: T.dir, procs });
    assert.ok(!(await names(R.base, { admin: ADMIN })).includes('notes'));
    assert.equal((await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: 'notes', text: 'new' } })).status, 200);
    assert.deepEqual((await call(R.base, 'GET', '/api/messages?channel=notes', { admin: ADMIN })).messages.map((x) => x.text), ['new']);
    assert.ok(!fs.readFileSync(path.join(data, 'messages.jsonl'), 'utf8').includes('NOTES-WORDS-41'), 'the start rewrote the log without the words');
  } finally {
    await R?.stop();
    [...procs].forEach((p) => p.kill());
  }
});

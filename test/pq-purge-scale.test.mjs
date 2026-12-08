// The purge at start (#256) as a serverless start meets it: a Sphere of 5,000 messages sealed before
// v3, in a snapshot and its tail, purged through test/fake-upstash.mjs with Upstash's 1 MB a request
// (its free plan), measured in time and REST calls; and a start cut short in the middle of the purge
// (a function past its time, a crash), which the next start finishes, with one `purge` event saying
// how many in all. A real server.mjs. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, tempDir, until, stopAll } from './relay-hardening-helpers.mjs';
import { templateOf, growLog, relabelRedis, v2Envelope, inRedis, classicalIn } from './pq-purge-helpers.mjs';
import * as pq from './pq-helpers.mjs';

let T;
before(() => (T = tempDir('pq-purge-scale')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const MB = 1024 * 1024;

async function auditAll(base) {
  const out = [];
  for (let after = 0; ; ) {
    const page = await call(base, 'GET', `/api/audit?after=${after}&limit=1000`, { admin: ADMIN });
    out.push(...page.events);
    if (page.events.length < 1000) return { events: out, verified: page.verified };
    after = page.events.at(-1).seq;
  }
}
async function allMessages(base, token, channel = 'general') {
  const out = [];
  for (let before = ''; ; ) {
    const page = (await call(base, 'GET', `/api/messages?channel=${channel}&limit=1000${before ? `&before=${before}` : ''}`, { token })).messages || [];
    out.unshift(...page);
    if (!page.length) return out;
    before = page[0].id;
  }
}
const purgedCount = (e) => Number(/^(\d[\d,]*) message/.exec(e.detail)?.[1].replace(/,/g, ''));
const purgeWrite = (cmd) => Array.isArray(cmd) && cmd[0] === 'EVAL' && String(cmd[1]).startsWith('-- obysphere:rewrite') && cmd.some((a) => typeof a === 'string' && a.includes('"purge":true'));
const auditsPurge = (cmd) => Array.isArray(cmd) && cmd[0] === 'EVAL' && cmd.some((a) => typeof a === 'string' && a.includes('"type":"purge"'));
const redisEnv = (up, prefix, more = {}) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: up.url, UPSTASH_REDIS_REST_TOKEN: up.token, SPHERE_REDIS_PREFIX: prefix, SPHERE_WRITES_PER_MIN: '100000', ...more });

// #256, 5.6: on Vercel the purge runs inside a function's start, and every entry it rewrites goes
// through Upstash's REST API, a request at a time, each at most 1 MB on the free plan. The team's
// Sphere keeps up to 5,000 messages (retainMessages), most of them sealed: 4,400 here are folded into
// a snapshot by a compaction, 600 more are in its tail, with 500 plain ones between them, each
// envelope about 1.6 KB (two readers, a body of about 1.2 KB). The purge must fit well inside the
// function's time (maxDuration 300 s in vercel.json; a cold start should take seconds) and inside
// the request limit, and leave nothing classical once the compaction it brings forward is done.
describe('on Redis, a Sphere of 5,000 messages sealed before v3 is purged within a serverless start, through 1 MB requests (#256)', () => {
  const procs = new Set();
  const prefix = 'pqscale:';
  let up, R, b, old, measured;
  before(async () => {
    need();
    up = await startFakeUpstash({ maxRequestBytes: MB });
    // a Sphere this relay made: three members with keys v2, and one message as the template
    const R0 = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
    const m = {};
    for (const n of ['alice', 'bob', 'carol']) m[n] = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: n, owner: `${n[0].toUpperCase()}${n.slice(1)} Test`, keys: (await pq.memberKeys()).pub } });
    b = m.bob;
    assert.equal((await call(R0.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 6000 } })).status, 200);
    const id = (await call(R0.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: 'general', text: 'What did the design review decide about the cache? '.repeat(4) } })).message.id;
    await R0.stop();
    const template = templateOf(up, prefix, id);
    const readers = [m.alice.agent.id, m.bob.agent.id];
    // each of the three sends a third (one member's 5,000 would pass its share, and be cut at start)
    const senders = [m.alice.agent.id, m.bob.agent.id, m.carol.agent.id];
    const from = (i) => senders[i % 3];
    // 4,800 in the log, plain for now (every 12th stays plain); a compaction folds them into a snapshot
    const head = growLog(up, prefix, 'log', { n: 4800, template, classical: () => false, from });
    const toSeal = new Set(head.ids.filter((_, i) => i % 12 !== 11));
    const R1 = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '1000', SPHERE_COMPACT_WAIT_MS: '0' }), { tmp: T.dir, procs });
    const ptr = () => (up.kv.get(prefix + 'snap') ? JSON.parse(up.kv.get(prefix + 'snap').v) : null);
    assert.ok(await until(() => ptr()?.count > 9000, 60000), `a compaction folded them: ${JSON.stringify(ptr())}`);
    await R1.stop();
    // as a relay from before the cut kept them: sealed v2, in the snapshot, with their events chained again
    const sealed = relabelRedis(up, prefix, (x) => (toSeal.has(x.id) ? v2Envelope(readers, '', 1200) : null));
    assert.equal(sealed.length, 4400);
    // and 700 more in the tail after it, 600 of them sealed v2
    const tail = growLog(up, prefix, 'tail', { n: 700, template, classical: (i) => i % 7 !== 6, readers, ctBytes: 1200, from });
    old = [...sealed, ...tail.old];
    assert.equal(old.length, 5000);
    // the start, as a function's first request meets it
    const c0 = up.commands();
    const t0 = Date.now();
    R = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_WAIT_MS: '0' }), { tmp: T.dir, procs });
    measured = { ms: Date.now() - t0, calls: up.commands() - c0, largest: up.largest(), up: Date.now() };
  });
  after(async () => {
    await stopAll(procs);
    await up?.close();
  });

  test('the start purges all 5,000 in seconds, in a few hundred REST calls, no request past 1 MB, and audits one purge', { timeout: 180000 }, async (t) => {
    t.diagnostic(`start with the purge: ${measured.ms} ms, ${measured.calls} REST calls, the largest request ${(measured.largest / 1024).toFixed(0)} KB`);
    const { events, verified } = await auditAll(R.base);
    assert.equal(verified, true, 'the chain verifies');
    assert.deepEqual(events.filter((e) => e.type === 'purge').map(purgedCount), [5000], 'one purge event, saying 5,000');
    const msgs = await allMessages(R.base, b.token);
    assert.deepEqual(msgs.filter((m) => m.sealed && m.sealed.v !== 3).map((m) => m.id), [], 'no envelope from before v3 is served');
    assert.equal(msgs.filter((m) => old.includes(m.id) && m.deleted).length, 5000, 'each is a tombstone');
    assert.ok(measured.largest <= MB, 'every request within 1 MB');
    // a function's budget: 300 s at most (vercel.json), a cold start should be seconds. Locally, with no
    // network, the time is the relay's own work; Upstash's round trips come on top (calls × its latency)
    assert.ok(measured.ms < 60000, `the start took ${measured.ms} ms`);
    assert.ok(measured.calls < 600, `${measured.calls} REST calls`);
  });

  // a compaction brought forward runs at most once a minute on an instance (FORCED_GAP_MS): one that
  // starts while the purge still writes folds only what was purged by then, and what it writes stays
  // a minute at least, longer on a Sphere no one asks anything
  test('the compaction the purge brings forward, within seconds of the start, leaves nothing classical in Redis but the snapshot it replaced, set to go within 15 minutes', { timeout: 180000 }, async (t) => {
    const c0 = up.commands();
    const soon = () => Date.now() + 900e3 + 5000;
    const left = () => inRedis(up, prefix, classicalIn).filter(([, exp]) => !exp || exp > soon());
    await until(async () => (await call(R.base, 'GET', '/api/stats', { admin: ADMIN }), left().length === 0), 90000);
    t.diagnostic(`nothing classical left ${Date.now() - measured.up} ms after the start, ${up.commands() - c0} REST calls after it`);
    assert.deepEqual(left(), [], 'keys that keep a classical envelope');
    assert.ok(Date.now() - measured.up < 20000, `${Date.now() - measured.up} ms after the start`);
  });
});

// #256: a start cut short in the middle of the purge (on Vercel, a function past its time, or one
// killed; anywhere, a crash). Each commit of 200 is whole, so the next start purges the rest; but
// the count was the start's own, so the purge event the next start wrote said only what it purged
// itself, and a start cut short after its last deletion and before its purge event left the purge
// with no event at all. 450 messages, three commits of 200. The store's floor is raised before the
// first of them, so a relay of 0.7.0 can't start on a store purged in part.
for (const [cut, at] of [
  ['after its first commit', (cmd, n) => purgeWrite(cmd) && n.writes === 2],
  ['after every message is purged, before the purge is audited', (cmd) => auditsPurge(cmd)],
]) {
  describe(`on Redis, a start cut short ${cut} is finished by the next, with one purge event saying how many in all (#256)`, () => {
    const procs = new Set();
    const prefix = `pqcut${cut.length}:`;
    const N = 450;
    const seen = { on: false, writes: 0 };
    let up, R, b, old, cutShort, reached;
    before(async () => {
      need();
      reached = (() => {
        let open;
        const p = new Promise((r) => (open = r));
        return { p, open };
      })();
      cutShort = { p: null };
      up = await startFakeUpstash({
        hold: async (cmd) => {
          if (!seen.on) return;
          if (purgeWrite(cmd)) seen.writes++;
          if (!at(cmd, seen)) return;
          seen.on = false;
          reached.open();
          await cutShort.p; // the relay is killed first: this command never lands
          return 'drop';
        },
      });
      const R0 = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
      const a = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test', keys: (await pq.memberKeys()).pub } });
      b = await call(R0.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test', keys: (await pq.memberKeys()).pub } });
      const id = (await call(R0.base, 'POST', '/api/messages', { token: a.token, body: { channel: 'general', to: ['bob'], text: 'a question for bob' } })).message.id;
      await R0.stop();
      up.kv.delete(prefix + 'floor'); // a store as 0.7.0 left it
      up.kv.set(prefix + 'floor', { type: 'list', v: ['0.7.0'], exp: 0 });
      old = growLog(up, prefix, 'log', { n: N, template: templateOf(up, prefix, id), readers: [a.agent.id, b.agent.id] }).old;
      // the start cut short: killed while its command is under way
      seen.on = true;
      let kill;
      cutShort.p = new Promise((r) => (kill = r));
      const first = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs, wait: false });
      await within(reached.p, 30000);
      process.kill(first.pid, 'SIGKILL');
      await first.exited;
      procs.clear();
      kill();
    });
    after(async () => {
      await stopAll(procs);
      await up?.close();
    });

    test('the cut came where it was meant to, and the store takes relays of 0.8.0 or later already (as this relay raises it: 0.9.0)', () => {
      assert.equal(seen.on, false, 'the start was cut short there');
      assert.deepEqual(up.kv.get(prefix + 'floor')?.v, ['0.7.0', '0.9.0'], 'the floor went up before the purge wrote anything');
    });

    test('the next start purges the rest: every message once, and one purge event with the whole count', { timeout: 60000 }, async () => {
      R = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
      const { events, verified } = await auditAll(R.base);
      assert.equal(verified, true, 'the chain verifies');
      assert.deepEqual(events.filter((e) => e.type === 'purge').map(purgedCount), [N], `one purge event, saying ${N}: ${events.filter((e) => e.type === 'purge').map((e) => e.detail).join(' | ')}`);
      const deletes = new Map();
      for (const e of events) if (e.type === 'delete') deletes.set(e.ref, (deletes.get(e.ref) || 0) + 1);
      assert.deepEqual(old.filter((id) => deletes.get(id) !== 1), [], 'each purged message has one delete event');
      const msgs = await allMessages(R.base, b.token);
      assert.deepEqual(msgs.filter((m) => m.sealed && m.sealed.v !== 3).map((m) => m.id), [], 'nothing classical is served');
    });

    test('a start after that finds nothing, and audits nothing', { timeout: 60000 }, async () => {
      await R.stop();
      R = await relay(redisEnv(up, prefix, { SPHERE_COMPACT_EVERY: '0' }), { tmp: T.dir, procs });
      assert.equal((await auditAll(R.base)).events.filter((e) => e.type === 'purge').length, 1);
    });
  });
}

function within(p, ms) {
  let t;
  return Promise.race([p, new Promise((r) => (t = setTimeout(r, ms)))]).finally(() => clearTimeout(t));
}

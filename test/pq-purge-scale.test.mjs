// The purge at start (#256) as a serverless start meets it: a start cut short in the middle of the
// purge (a function past its time, a crash), which the next start finishes, with one `purge` event
// saying how many in all. A real server.mjs on test/fake-upstash.mjs. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, tempDir, stopAll } from './relay-hardening-helpers.mjs';
import { templateOf, growLog } from './pq-purge-helpers.mjs';
import * as pq from './pq-helpers.mjs';

let T;
before(() => (T = tempDir('pq-purge-scale')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');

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

    test('the cut came where it was meant to, and the store takes relays of 0.8.0 or later already', () => {
      assert.equal(seen.on, false, 'the start was cut short there');
      assert.deepEqual(up.kv.get(prefix + 'floor')?.v, ['0.7.0', '0.8.0'], 'the floor went up before the purge wrote anything');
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

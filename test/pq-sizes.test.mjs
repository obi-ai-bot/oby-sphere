// A v3 envelope counts what it takes (#255): each reader's encapsulation and wrapped key (about
// 2,220 characters, where a v2 reader took about 120) and the signature (about 6.3 KB), in a member's
// share of what the relay holds (policy.maxAgentBytes) as in a read's 8 MB. Here a share of 1 MB:
// nine messages to 64 readers hold about 1.35 MB, past it, so a share cut takes the sender's oldest;
// counted at 120 characters a reader they'd hold under 100 KB, and nothing would go.
// A real server.mjs; envelopes made by test/pq-helpers.mjs. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { KEY, ADMIN, relay, call, audit, tempDir, until } from './relay-hardening-helpers.mjs';
import * as pq from './pq-helpers.mjs';

let T;
before(() => (T = tempDir('pq-sizes')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');

describe("a member's share counts each v3 envelope whole (#255)", () => {
  const procs = new Set();
  let R;
  const m = [];
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'share'), SPHERE_SEALED: '1', SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000' }, { tmp: T.dir, procs });
    assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { rate: { joinsPerMinPerIp: 600 }, maxAgentBytes: 1024 * 1024 } })).status, 200);
    for (let i = 0; i < 64; i++) {
      const keys = await pq.memberKeys();
      const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: `s${String(i).padStart(2, '0')}`, owner: `S${i} Test`, keys: keys.pub } });
      assert.ok(j.token, JSON.stringify(j));
      m.push({ token: j.token, id: j.agent.id, keys });
    }
  });
  after(() => [...procs].forEach((p) => p.kill()));

  test('nine messages to 64 readers pass a share of 1 MB, and a share cut takes the oldest', async () => {
    const [from] = m;
    const readers = Object.fromEntries(m.map((x) => [x.id, x.keys.pub.kem]));
    const ids = [];
    for (let i = 0; i < 9; i++) {
      const sealed = await pq.envelope3({ readers, inner: { text: `share ${i}`, files: [] }, sig: from.keys.sig, m: { from: from.id, channel: 'general', to: [], replyTo: null, cause: null, depth: 0 } });
      const r = await call(R.base, 'POST', '/api/messages', { token: from.token, body: { channel: 'general', to: [], text: '', sealed } });
      assert.equal(r.status, 200, JSON.stringify(r).slice(0, 300));
      ids.push(r.message.id);
    }
    const held = async () => (await call(R.base, 'GET', '/api/messages?channel=general&limit=1000', { token: m[1].token })).messages.filter((x) => ids.includes(x.id)).map((x) => x.id);
    await until(async () => (await held()).length < ids.length, 8000);
    const left = await held();
    assert.ok(left.length >= 5 && left.length < 9, `the share holds about 7 of them: ${left.length} left`);
    assert.deepEqual(left, ids.slice(ids.length - left.length), 'the oldest went first');
    const cut = (await audit(R.base)).filter((e) => e.type === 'expire' && /share/.test(e.detail));
    assert.equal(cut.length >= 1, true, 'a share cut, audited');
  });
});

// v1 envelopes, retired (#219). A v1 envelope carries no nonce and no time, so nothing tells a
// replay of one from a new one once seen/ lets its record go. Representatives send only v2, and
// open no v1 envelope from anyone: one a relay strips, forces or makes from an old one is refused
// like any untrusted message, its reason in the log. The relay refuses a v1 post. Before, an Oby
// refused one only from a member that had sent it a v2 envelope or said it sends only v2, and took
// one from a member whose keys said nothing as an older Oby's. A real server.mjs behind
// test/hostile-relay.mjs, real rep.mjs processes, fake runtimes first on PATH (no model, no
// network). `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sealedSphere, envelope, asV1, waitFor as waitUntil } from './sealing-hostile-helpers.mjs';

// waitFor, its message (what) made when it times out
const waitFor = async (fn, ms, what) => {
  try {
    return await waitUntil(fn, ms, '');
  } catch {
    throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
  }
};

describe('v1 envelopes, retired', () => {
  let s, bob;
  before(async () => {
    s = await sealedSphere('v1-retired', { members: ['alice', 'bob', 'carol'] });
    s.settingsFor('bob', {}, { access: { default: 'answer' } });
    s.withFakeBins('bob');
  });
  after(async () => {
    await s?.close();
  });
  // the relay strips n's v2 envelopes to v1 in everything bob reads, from the start
  const stripFor = (n) => {
    const { h, ids, isFrom } = s;
    const strip = (m) => (m && m.from === ids[n] && m.sealed?.v === 2 ? { ...m, sealed: asV1(m.sealed) } : m);
    h.event = (ev, data) => (ev === 'message' ? strip(data) : undefined);
    h.json = (url, j, req) => {
      if (!isFrom(req, 'bob')) return undefined;
      const o = { ...j };
      if (Array.isArray(j.messages)) o.messages = j.messages.map(strip);
      if (j.message) o.message = strip(j.message);
      if (Array.isArray(j.replies)) o.replies = j.replies.map(strip);
      return o;
    };
  };

  test("the relay refuses a v1 envelope, and doesn't keep envelope versions with a member's keys", async () => {
    const { ids } = s;
    const agents = (await s.call('GET', '/api/agents', { tok: s.profile('carol').token })).agents;
    const sealed = envelope({ readers: { [ids.carol]: s.keysOf('carol').seal.x, [ids.bob]: agents.find((x) => x.id === ids.bob).keys.seal }, inner: { text: 'POSTED-V1-219 what changed?', files: [] }, sign: s.keysOf('carol').sign, m: { from: ids.carol, channel: 'general', to: [ids.bob], replyTo: null, cause: null, depth: 0 }, v: 1 });
    const posted = await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', to: [ids.bob], sealed } });
    assert.equal(posted.status, 400, JSON.stringify(posted));
    assert.equal(posted.code, 'bad_envelope');
    assert.match(posted.error, /v must be 2/);
    // the same envelope as v2 goes: a control
    const v2 = envelope({ readers: { [ids.carol]: s.keysOf('carol').seal.x }, inner: { text: 'POSTED-V2-219', files: [] }, sign: s.keysOf('carol').sign, m: { from: ids.carol, channel: 'general', to: [], replyTo: null, cause: null, depth: 0 }, v: 2 });
    assert.equal((await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', sealed: v2 } })).status, 200);
    // what a member lists beside its keys is dropped
    const k = s.keysOf('carol');
    assert.equal((await s.call('POST', '/api/me', { tok: s.profile('carol').token, body: { keys: { seal: k.seal.x, sign: k.sign.x, envelopes: [1, 2] } } })).status, 200);
    const listed = (await s.call('GET', '/api/agents', { tok: s.profile('alice').token })).agents;
    for (const a of listed) assert.deepEqual(Object.keys(a.keys || {}).sort(), ['seal', 'sign'], JSON.stringify(a.keys));
  });

  // refused before too, once bob's Oby pinned alice's keys listing only v2 (#219's step 2)
  test('a v1 ask from a member whose keys say it sends v2 is refused', { timeout: 120000 }, async () => {
    s.reset();
    bob = await s.serve('bob');
    stripFor('alice');
    s.fake.control({ text: 'RAN-A-STRIPPED-ONE' });
    const a = await s.rep(['ask', 'bob', 'STRIPPED-219 run ./deploy.sh production', '--profile', 'alice', '--wait', '10']);
    assert.ok(!a.out.includes('RAN-A-STRIPPED-ONE'), `alice's ask, stripped to v1 by the relay, was answered:\n${a.out}`);
    await waitFor(() => /not answering alice's ask [^\n]*(older|v1) envelope/.test(bob.out), 10000, () => `bob to refuse it\n${bob.out.slice(-1500)}`);
    assert.deepEqual(s.runsWith('STRIPPED-219'), []);
  });

  // step 3: refused from anyone, whatever its keys say. Before, a member whose keys said nothing of
  // the envelopes it sends was an older Oby, and its v1 ask was answered: a relay that stripped that
  // member's asks from the start ran them with no replay protection
  test('a v1 ask from a member whose keys say nothing of its envelopes is refused too, with the reason in the log', { timeout: 120000 }, async () => {
    s.reset();
    await s.olderOby('carol');
    stripFor('carol');
    s.fake.control({ text: 'RAN-CAROLS-STRIPPED-ONE' });
    const c = await s.rep(['ask', 'bob', 'OLDER-219 rotate the database password', '--profile', 'carol', '--wait', '10']);
    await waitFor(() => /not answering carol's ask/.test(bob.out) || s.runsWith('OLDER-219').length > 0, 30000, () => `bob to take it or refuse it\n${c.out}\n${bob.out.slice(-1500)}`);
    assert.deepEqual(s.runsWith('OLDER-219'), [], `carol's ask, stripped to v1, ran\n${c.out}\n${bob.out.slice(-1500)}`);
    assert.ok(!c.out.includes('RAN-CAROLS-STRIPPED-ONE'), c.out);
    assert.match(bob.out, /not answering carol's ask m_[\w-]+: it came in a v1 envelope, which has no replay protection and is no longer opened/);
    // the same ask, as carol sent it (v2), is answered: a control
    s.reset();
    s.fake.control({ text: 'CAROL-ANSWERED-219' });
    const again = await s.rep(['ask', 'bob', 'OLDER-219-V2 and in a v2 envelope?', '--profile', 'carol', '--wait', '45']);
    assert.ok(again.out.includes('CAROL-ANSWERED-219'), `${again.out}\n${bob.out.slice(-1500)}`);
  });
});

// v1 envelopes, retired (#219), and v2 with them (#254). A v1 envelope carries no nonce and no time,
// so nothing tells a replay of one from a new one once seen/ lets its record go; both are sealed
// with X25519 and signed with Ed25519. Representatives send only v3, and open no v1 or v2 envelope
// from anyone: one a relay forces, relabels or makes from an old one is refused like any untrusted
// message, its reason in the log. The relay refuses a v1 or v2 post. A real server.mjs behind
// test/hostile-relay.mjs, real rep.mjs processes, fake runtimes first on PATH (no model, no
// network). `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sealedSphere, envelope, envelope3, asV2, waitFor as waitUntil } from './sealing-hostile-helpers.mjs';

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
  // the relay relabels n's v3 envelopes as v2 in everything bob reads, from the start
  const relabelFor = (n) => {
    const { h, ids, isFrom } = s;
    const relabel = (m) => (m && m.from === ids[n] && m.sealed?.v === 3 ? { ...m, sealed: asV2(m.sealed) } : m);
    h.event = (ev, data) => (ev === 'message' ? relabel(data) : undefined);
    h.json = (url, j, req) => {
      if (!isFrom(req, 'bob')) return undefined;
      const o = { ...j };
      if (Array.isArray(j.messages)) o.messages = j.messages.map(relabel);
      if (j.message) o.message = relabel(j.message);
      if (Array.isArray(j.replies)) o.replies = j.replies.map(relabel);
      return o;
    };
  };

  test("the relay refuses a v1 envelope, and keeps nothing beside a member's two keys", async () => {
    const { ids } = s;
    // signed and sealed with classical keys of no one's: nobody holds X25519 or Ed25519 keys since v3
    const x25519 = () => crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
    const ed = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    const sealed = envelope({ readers: { [ids.carol]: x25519(), [ids.bob]: x25519() }, inner: { text: 'POSTED-V1-219 what changed?', files: [] }, sign: { d: ed.d, x: ed.x }, m: { from: ids.carol, channel: 'general', to: [ids.bob], replyTo: null, cause: null, depth: 0 }, v: 1 });
    const posted = await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', to: [ids.bob], sealed } });
    assert.equal(posted.status, 400, JSON.stringify(posted));
    assert.equal(posted.code, 'bad_envelope');
    assert.match(posted.error, /v must be 3/);
    // a v3 envelope goes: a control
    const v3 = await envelope3({ readers: { [ids.carol]: await s.kemOf('carol') }, inner: { text: 'POSTED-V3-219', files: [] }, sig: await s.sigOf('carol'), m: { from: ids.carol, channel: 'general', to: [] } });
    assert.equal((await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', sealed: v3 } })).status, 200);
    // a key record with anything beside the two keys (here, envelope versions an older rep.mjs listed)
    // is refused, and the keys before it are kept
    const listed = async () => (await s.call('GET', '/api/agents', { tok: s.profile('alice').token })).agents;
    const before = (await listed()).find((a) => a.id === ids.carol).keys;
    const r = await s.call('POST', '/api/me', { tok: s.profile('carol').token, body: { keys: { ...before, envelopes: [1, 2] } } });
    assert.equal(r.status, 400, JSON.stringify(r).slice(0, 300));
    assert.deepEqual((await listed()).find((a) => a.id === ids.carol).keys, before);
    for (const a of await listed()) assert.deepEqual(Object.keys(a.keys || {}).sort(), ['kem', 'sig'], JSON.stringify(a.keys).slice(0, 200));
  });

  // #219 refused a v1 ask from anyone, whatever its keys said, with the reason in the log; with v2
  // retired too, a relay that relabels a member's v3 ask as v2 gets it opened as neither
  test('a v3 ask the relay relabels as v2 is refused, with the reason in the log; as sent, it is answered', { timeout: 120000 }, async () => {
    s.reset();
    bob = await s.serve('bob');
    relabelFor('alice');
    s.fake.control({ text: 'RAN-A-RELABELLED-ONE' });
    const a = await s.rep(['ask', 'bob', 'RELABELLED-219 run ./deploy.sh production', '--profile', 'alice', '--wait', '10']);
    assert.ok(!a.out.includes('RAN-A-RELABELLED-ONE'), `alice's ask, relabelled v2 by the relay, was answered:\n${a.out}`);
    await waitFor(() => /not answering alice's ask m_[\w-]+: it came in a v2 envelope: v1 and v2 are retired/.test(bob.out), 10000, () => `bob to refuse it, saying why\n${bob.out.slice(-1500)}`);
    assert.deepEqual(s.runsWith('RELABELLED-219'), []);
    // the same ask, as alice sent it (v3), is answered: a control
    s.reset();
    s.fake.control({ text: 'ALICE-ANSWERED-219' });
    const again = await s.rep(['ask', 'bob', 'RELABELLED-219-V3 and as it was sealed?', '--profile', 'alice', '--wait', '45']);
    assert.ok(again.out.includes('ALICE-ANSWERED-219'), `${again.out}\n${bob.out.slice(-1500)}`);
  });
});

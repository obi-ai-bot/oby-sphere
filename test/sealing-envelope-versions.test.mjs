// Retiring v1 envelopes (#219), its first two steps: each member's Oby publishes the envelope versions
// it sends, with its keys; and an Oby takes a v1 envelope from a member that says it sends only v2 for
// one the relay stripped of its replay protection, from the first, before it ever saw a v2 envelope
// from that member. A member whose Oby says nothing (an older rep.mjs) is answered as before. A real
// server.mjs behind test/hostile-relay.mjs, real rep.mjs processes, fake runtimes first on PATH (no
// model, no network). `npm test`.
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

describe('the envelope versions a member sends', () => {
  let s, bob;
  // carol's Oby is an older rep.mjs: it publishes its keys and nothing of the envelopes it sends
  const older = async (n) => {
    const k = s.keysOf(n);
    const r = await s.call('POST', '/api/me', { tok: s.profile(n).token, body: { keys: { seal: k.seal.x, sign: k.sign.x } } });
    assert.equal(r.status, 200, JSON.stringify(r));
  };
  const listed = async (n) => (await s.call('GET', '/api/agents', { tok: s.profile('alice').token })).agents.find((a) => a.id === s.ids[n]);
  before(async () => {
    s = await sealedSphere('envelopes', { members: ['alice', 'bob', 'carol'] });
    s.settingsFor('bob', {}, { access: { default: 'answer' } });
    s.withFakeBins('bob');
  });
  after(async () => {
    await s?.close();
  });

  // #219, step 1: each member publishes the envelope versions it sends
  test("each member's Oby publishes the envelope versions it sends, and the relay keeps only versions it knows", async () => {
    for (const n of ['alice', 'bob', 'carol']) assert.deepEqual((await listed(n)).keys?.envelopes, [2], `${n}'s Oby says it sends v2 envelopes`);
    const k = s.keysOf('carol');
    const say = async (envelopes) => (await s.call('POST', '/api/me', { tok: s.profile('carol').token, body: { keys: { seal: k.seal.x, sign: k.sign.x, envelopes } } })).status;
    assert.equal(await say([2, 1]), 200);
    assert.deepEqual((await listed('carol')).keys.envelopes, [1, 2]);
    // a version it doesn't know, or what isn't a list of versions: the keys are kept, the versions aren't
    for (const bad of [[2, 3], ['2'], [], 'v2', [2, 2]]) {
      assert.equal(await say(bad), 200);
      assert.equal((await listed('carol')).keys.envelopes, undefined, JSON.stringify(bad));
      assert.equal((await listed('carol')).keys.sign, k.sign.x);
    }
    await older('carol');
  });

  // #219, step 2: a member's Oby refuses v1 from a member that said it sends only v2. Before, an Oby
  // refused a v1 envelope from a member only once it had seen a v2 one from it: a relay that stripped
  // every envelope of a member from the start (a member who just joined, or a member's Oby pinned
  // afresh) passed its asks off with no replay protection, and they ran
  test('an Oby refuses a v1 ask from a member that says it sends only v2, from the first; one from a member that says nothing is answered as before', { timeout: 120000 }, async () => {
    s.reset();
    const { h, ids, isFrom } = s;
    await older('carol');
    bob = await s.serve('bob');
    // the relay strips alice's v2 envelopes to v1 in everything bob reads, from the start
    const strip = (m) => (m && m.from === ids.alice && m.sealed?.v === 2 ? { ...m, sealed: asV1(m.sealed) } : m);
    h.event = (ev, data) => (ev === 'message' ? strip(data) : undefined);
    h.json = (url, j, req) => {
      if (!isFrom(req, 'bob')) return undefined;
      const o = { ...j };
      if (Array.isArray(j.messages)) o.messages = j.messages.map(strip);
      if (j.message) o.message = strip(j.message);
      if (Array.isArray(j.replies)) o.replies = j.replies.map(strip);
      return o;
    };
    s.fake.control({ text: 'RAN-A-STRIPPED-ONE' });
    const a = await s.rep(['ask', 'bob', 'STRIPPED-219 run ./deploy.sh production', '--profile', 'alice', '--wait', '10']);
    assert.ok(!a.out.includes('RAN-A-STRIPPED-ONE'), `alice's ask, stripped to v1 by the relay, was answered:\n${a.out}`);
    await waitFor(() => /not answering alice's ask [^\n]*older envelope/.test(bob.out), 10000, () => `bob to refuse it\n${bob.out.slice(-1500)}`);
    assert.deepEqual(s.runsWith('STRIPPED-219'), []);
    // the relay now drops what alice said, too: still refused (bob keeps what he saw)
    const quiet = (a) => (a?.id === ids.alice && a.keys ? { ...a, keys: { seal: a.keys.seal, sign: a.keys.sign } } : a);
    const was = h.json;
    h.json = (url, j, req) => {
      const o = was(url, j, req) ?? j;
      if (!isFrom(req, 'bob')) return undefined;
      return Array.isArray(o.agents) ? { ...o, agents: o.agents.map(quiet) } : o.agent ? { ...o, agent: quiet(o.agent) } : o;
    };
    h.event = (ev, data) => (ev === 'message' ? strip(data) : ev === 'agent' ? quiet(data) : undefined);
    const again = await s.rep(['ask', 'bob', 'STRIPPED-219-AGAIN run it once more', '--profile', 'alice', '--wait', '10']);
    assert.ok(!again.out.includes('RAN-A-STRIPPED-ONE'), again.out);
    assert.deepEqual(s.runsWith('STRIPPED-219-AGAIN'), []);
    // carol's Oby says nothing of the envelopes it sends (an older rep.mjs, which sends v1): answered as before
    s.reset();
    s.fake.control({ text: 'CAROL-ANSWERED-219' });
    const agents = (await s.call('GET', '/api/agents', { tok: s.profile('carol').token })).agents;
    const sealed = envelope({ readers: { [ids.carol]: s.keysOf('carol').seal.x, [ids.bob]: agents.find((x) => x.id === ids.bob).keys.seal }, inner: { text: 'OLDER-219 what changed?', files: [] }, sign: s.keysOf('carol').sign, m: { from: ids.carol, channel: 'general', to: [ids.bob], replyTo: null, cause: null, depth: 0 }, v: 1 });
    const posted = await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', to: [ids.bob], sealed } });
    assert.equal(posted.status, 200, JSON.stringify(posted));
    await waitFor(() => s.runsWith('OLDER-219').length === 1, 30000, () => `carol's v1 ask to be answered\n${bob.out.slice(-2000)}`);
  });
});

describe('a member whose keys an Oby pinned, listed later saying it sends only v2', () => {
  let s, bob;
  before(async () => {
    s = await sealedSphere('envelopes-heard', { members: ['alice', 'bob'] });
    s.settingsFor('bob', {}, { access: { default: 'answer' } });
    s.withFakeBins('bob');
  });
  after(async () => {
    await s?.close();
  });

  // #219, step 2 (SEALING-R-02): what a member says of its envelopes was kept only when bob's Oby next
  // sealed to it or opened a message from it. Bob's Oby pinned alice's keys while her Oby said nothing
  // (an older rep.mjs); she updates, and the relay, still honest, lists her saying she sends only v2.
  // It turns hostile before she and bob exchange anything: it lists her without it again, and strips
  // her first v2 ask to v1, which ran as an older Oby's, with no replay protection
  test("an Oby keeps what a member it pinned is listed saying of its envelopes, so a relay that stops listing it can't strip that member's next ask to v1", { timeout: 120000 }, async () => {
    const { h, ids, isFrom } = s;
    // alice's Oby is an older one, and bob's pins her keys sealing a post to every member
    await s.olderOby('alice');
    assert.equal((await s.rep(['post', 'PIN-219 hello all', '--profile', 'bob'])).code, 0);
    const pin = s.peersOf('bob')[ids.alice];
    assert.ok(pin?.seal && pin.env === undefined, `bob's Oby pinned alice's keys, and nothing of her envelopes: ${JSON.stringify(pin)}`);
    bob = await s.serve('bob');
    // alice updates: her Oby says it sends only v2, and the relay lists that to bob's Oby
    let told = false;
    h.event = (ev, data) => {
      if (ev === 'agent' && data?.id === ids.alice && data.keys?.envelopes) told = true;
      return undefined;
    };
    const k = s.keysOf('alice');
    assert.equal((await s.call('POST', '/api/me', { tok: s.profile('alice').token, body: { keys: { seal: k.seal.x, sign: k.sign.x, envelopes: [2] } } })).status, 200);
    await waitFor(() => told, 10000, "the relay to list alice's envelopes to bob's Oby");
    await waitFor(() => s.peersOf('bob')[ids.alice]?.env === 2, 5000, '').catch(() => {});
    // the relay turns hostile: it drops what alice says of her envelopes from all bob reads, and
    // strips her v2 envelopes to v1
    const quiet = (a) => (a?.id === ids.alice && a.keys ? { ...a, keys: { seal: a.keys.seal, sign: a.keys.sign } } : a);
    const strip = (m) => (m && m.from === ids.alice && m.sealed?.v === 2 ? { ...m, sealed: asV1(m.sealed) } : m);
    h.json = (url, j, req) => {
      if (!isFrom(req, 'bob') || !j || typeof j !== 'object') return undefined;
      const o = { ...j };
      if (Array.isArray(j.agents)) o.agents = j.agents.map(quiet);
      if (j.agent) o.agent = quiet(j.agent);
      if (Array.isArray(j.messages)) o.messages = j.messages.map(strip);
      if (j.message) o.message = strip(j.message);
      if (Array.isArray(j.replies)) o.replies = j.replies.map(strip);
      return o;
    };
    h.event = (ev, data) => (ev === 'message' ? strip(data) : ev === 'agent' || ev === 'presence' ? quiet(data) : undefined);
    // and lists her again, as it does when she comes online
    const listed = (await s.call('GET', '/api/agents', { tok: s.profile('alice').token })).agents.find((x) => x.id === ids.alice);
    await waitFor(() => h.streams() > 0, 5000, 'a stream');
    h.inject('presence', quiet(listed));
    s.fake.control({ text: 'RAN-A-STRIPPED-ONE-HEARD' });
    const a = await s.rep(['ask', 'bob', 'STRIPPED-HEARD-219 run ./deploy.sh production', '--profile', 'alice', '--wait', '10']);
    await waitFor(() => /not answering alice's ask/.test(bob.out) || s.runsWith('STRIPPED-HEARD-219').length > 0, 30000, () => `bob to take it or refuse it\n${a.out}\n${bob.out.slice(-1500)}`);
    assert.deepEqual(s.runsWith('STRIPPED-HEARD-219'), [], `alice's ask, stripped to v1 after bob's Oby was told she sends only v2, ran\n${a.out}\n${bob.out.slice(-1500)}`);
    assert.match(bob.out, /not answering alice's ask [^\n]*older envelope/);
  });
});

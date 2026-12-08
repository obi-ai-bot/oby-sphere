// Succession records (#278, docs/POST-QUANTUM.md): a member replaces its keys (`keys replace`) with a
// record the keys it replaces sign (the composite) and its hedge key (SLH-DSA-SHAKE-256s), and every
// peer that pinned the old keys moves its pin by itself, under the rule test/pq-helpers.mjs's
// followChain is: the record chains from the pinned keys, both its signatures verify, it moves up a
// suite or stays, under the hedge key pinned with the first record, never back to keys held before,
// never older than one followed, with no second record from the same keys (a fork). The relay checks
// the same before it takes one, keeps them across a restart and a compaction, serves them with the
// keys, and audits each. A real server.mjs behind test/hostile-relay.mjs, real rep.mjs processes, fake
// runtimes (no model, no network). `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { sealedSphere, ADMIN, KEY, freePort, waitFor, stop } from './sealing-hostile-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { fnSource, constSource } from './accessibility-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const need = () => {
  assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
  assert.ok(pq.slhReady(), `needs SLH-DSA-SHAKE-256s in node:crypto (this is ${process.version})`);
};
const FP = /\d{4}( \d{4}){5}/;

// a function of rep.mjs, by its source, run on its own (vm)
const repSource = fs.readFileSync(path.join(ROOT, 'rep.mjs'), 'utf8');
function fnOf(name) {
  const at = repSource.indexOf(`\nfunction ${name}(`);
  assert.ok(at >= 0, `rep.mjs has function ${name}`);
  const end = repSource.indexOf('\n}\n', at);
  return repSource.slice(at, end + 3);
}
// rep.mjs's followChain (and suiteStep), run with the reference's checks of a record: what's checked
// here is its walk; its own checks are checked by the members below, on records the reference made
function repFollowChain() {
  const ctx = {
    keyHash: pq.keyHash,
    successionShape: pq.successionShape,
    successionSigned: (r, sig) => pq.successionVerify(r, pq.unb64(sig)),
    recordHash: pq.recordHash,
    keysParse: () => true,
    KEY_SUITES: [pq.SUITE],
    SEAL_SKEW_MS: pq.SUCCESSION_SKEW_MS,
    SUCCESSION_MAX: 64,
  };
  vm.createContext(ctx);
  vm.runInContext(`${fnOf('suiteStep')}\n${fnOf('followChain')}\nthis.followChain = followChain;`, ctx);
  return ctx.followChain;
}

describe("a peer's rule for succession records (rep.mjs's followChain and the reference's agree)", () => {
  let F;
  const T0 = Date.parse('2026-12-07T12:00:00.000Z');
  const t = (min) => new Date(T0 + min * 60e3).toISOString();
  const now = T0 + 10 * 60e3;
  before(async () => {
    if (!pq.pqReady() || !pq.slhReady()) return;
    const k = [];
    for (let i = 0; i < 6; i++) k.push(await pq.memberKeys());
    const H1 = pq.hedgeKeys();
    const H2 = pq.hedgeKeys();
    const id = 'a_alice00';
    const rec = (from, to, o = {}) => pq.successionRecord({ id: o.id || id, fromKeys: k[from].pub, sig: k[from].sig, to: o.to || k[to].pub, hedge: o.hedge || H1, at: o.at || t(typeof to === 'number' ? to : 1) });
    const r01 = rec(0, 1);
    F = {
      k,
      id,
      H1,
      H2,
      r01,
      // the same record, its composite made again (ECDSA's is new each time): one record, not a fork
      r01b: { ...r01, sig: pq.b64(pq.compositeSign(k[0].sig, pq.successionBytes(r01), pq.SUCCESSION_CTX)) },
      r12: rec(1, 2),
      r03: rec(0, 3),
      down: rec(0, null, { to: { ...k[4].pub, suite: 'LOWER' } }),
      up: rec(0, null, { to: { ...k[4].pub, suite: 'HIGHER' } }),
      nope: rec(0, null, { to: { ...k[4].pub, suite: 'NOPE' } }),
      r12h2: rec(1, 2, { hedge: H2 }),
      r10: rec(1, 0, { at: t(2) }),
      r12old: rec(1, 2, { at: t(0) }),
      ahead: rec(0, 1, { at: t(30) }),
      bobs: rec(0, 1, { id: 'a_bob0000' }),
    };
    assert.notEqual(F.r01b.sig, F.r01.sig);
  });
  // the same case through both: the kind (or ok) each gives
  const both = (pin, records, listed, opts = {}) => {
    const o = { id: F.id, now, ...opts };
    const a = pq.followChain(pin, records, listed, o);
    const b = repFollowChain()(pin, records, listed, o);
    assert.equal(b.ok, a.ok, `rep.mjs and the reference agree: ${JSON.stringify([a.kind, b.kind])}`);
    assert.equal(b.kind, a.kind);
    if (a.ok) {
      assert.deepEqual(Array.from(b.steps, pq.recordHash), a.steps.map(pq.recordHash));
      assert.equal(pq.keyHash(b.keys), pq.keyHash(a.keys));
      assert.equal(b.hedge, a.hedge);
    }
    return a;
  };
  const pin0 = () => ({ ...F.k[0].pub });

  test('a chain is followed, in order, whatever order the relay serves it in; the same record twice is one', () => {
    need();
    const r = both(pin0(), [F.r12, F.r01], F.k[2].pub);
    assert.equal(r.ok, true);
    assert.deepEqual(r.steps.map(pq.recordHash), [F.r01, F.r12].map(pq.recordHash));
    assert.equal(pq.keyHash(r.keys), pq.keyHash(F.k[2].pub));
    assert.equal(r.hedge, pq.b64(F.H1.pub), 'the hedge key the first record named is pinned');
    assert.equal(both(pin0(), [F.r01, F.r01b], F.k[1].pub).ok, true, 'two copies of one record (its composite made again) are no fork');
    assert.equal(both(pin0(), [], F.k[0].pub).ok, true, 'the pinned keys listed: nothing to follow');
  });

  test('a fork (two records from the same keys) is refused, whichever keys are listed', () => {
    need();
    assert.equal(both(pin0(), [F.r01, F.r03], F.k[1].pub).kind, 'fork');
    assert.equal(both(pin0(), [F.r03, F.r01], F.k[3].pub).kind, 'fork');
  });

  test('a record to a suite ranked lower is a downgrade; one ranked higher is followed; one not ranked is refused (a fake ranking)', () => {
    need();
    const ranks = ['LOWER', pq.SUITE, 'HIGHER'];
    assert.equal(both(pin0(), [F.down], F.down.to, { ranks }).kind, 'downgrade');
    assert.equal(both(pin0(), [F.up], F.up.to, { ranks }).ok, true);
    assert.equal(both(pin0(), [F.nope], F.nope.to, { ranks }).kind, 'suite');
    assert.equal(both(pin0(), [F.up], F.up.to).kind, 'suite', "the one suite there is: HIGHER isn't one this rep.mjs takes");
  });

  test("a record that doesn't verify (either half of the composite, the hedge's signature, another member's) is refused; none at all doesn't chain", () => {
    need();
    const mutate = (s) => {
      const b = pq.unb64(s);
      b[200] ^= 1;
      return pq.b64(b);
    };
    assert.equal(both(pin0(), [{ ...F.r01, sig: pq.breakHalf(F.r01.sig, 'mldsa') }], F.k[1].pub).kind, 'unsigned');
    assert.equal(both(pin0(), [{ ...F.r01, sig: pq.breakHalf(F.r01.sig, 'ecdsa') }], F.k[1].pub).kind, 'unsigned');
    assert.equal(both(pin0(), [{ ...F.r01, slh: mutate(F.r01.slh) }], F.k[1].pub).kind, 'unsigned');
    assert.equal(both(pin0(), [{ ...F.r01, at: t(5) }], F.k[1].pub).kind, 'unsigned', 'a field changed after signing');
    assert.equal(both(pin0(), [F.bobs], F.k[1].pub).kind, 'unsigned', "another member's record, from keys this one held");
    assert.equal(both(pin0(), [], F.k[1].pub).kind, 'unchained');
    assert.equal(both(pin0(), [F.r12], F.k[2].pub).kind, 'unchained', "a record from keys the pin never held doesn't chain");
    // a broken record beside the good one is ignored, not a fork
    assert.equal(both(pin0(), [{ ...F.r03, sig: pq.breakHalf(F.r03.sig, 'mldsa') }, F.r01], F.k[1].pub).ok, true);
  });

  test('the hedge key pinned with the first record is required on every later one, in one walk and across walks', () => {
    need();
    assert.equal(both(pin0(), [F.r01, F.r12h2], F.k[2].pub).kind, 'hedge');
    const moved = { ...F.k[1].pub, hedge: pq.b64(F.H1.pub), succession: [F.r01], earlier: [{ ...F.k[0].pub, until: F.r01.at }] };
    assert.equal(both(moved, [F.r01, F.r12h2], F.k[2].pub).kind, 'hedge');
    assert.equal(both(moved, [F.r01, F.r12], F.k[2].pub).ok, true);
    // a pin whose hedge went missing takes the one its first record followed named
    const { hedge: _h, ...lost } = moved;
    assert.equal(both(lost, [F.r01, F.r12h2], F.k[2].pub).kind, 'hedge');
  });

  test('a replay is refused: back to keys the pin held, or a record no newer than one followed; a record dated ahead is refused', () => {
    need();
    const moved = { ...F.k[1].pub, hedge: pq.b64(F.H1.pub), succession: [F.r01], earlier: [{ ...F.k[0].pub, until: F.r01.at }] };
    assert.equal(both(moved, [F.r01, F.r10], F.k[0].pub).kind, 'replay', 'back to keys it held');
    assert.equal(both(moved, [F.r01, F.r12old], F.k[2].pub).kind, 'replay', 'older than the record followed');
    assert.equal(both(pin0(), [F.ahead], F.k[1].pub).kind, 'ahead');
    assert.equal(both(pin0(), [F.ahead], F.k[1].pub, { now: T0 + 25 * 60e3 }).ok, true, 'within ten minutes of this clock');
  });

  test('a chain is read only so far: past `max` records it is refused', () => {
    need();
    assert.equal(both(pin0(), [F.r01, F.r12], F.k[2].pub, { max: 1 }).kind, 'long');
  });
});

test("the console shows a pin succession records moved (when, and the fingerprint before), and why a record wasn't followed; anything else in keysView is dropped", () => {
  const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ctx = { esc, whenWords: (t) => (t === '2026-12-07T12:00:00.000Z' ? 'Dec 7' : ''), ownerName: (a) => a.owner, CONSOLE: {} };
  vm.createContext(ctx);
  vm.runInContext(`${constSource('FP_RE')}\n${constSource('keysOf')}\n${fnSource('keysHtml')}\nthis.keysHtml = keysHtml;`, ctx);
  const fp = '7512 0143 1398 8086 3320 2334';
  const before = '0001 0002 0003 0004 0005 0006';
  const alice = (keysView) => ({ id: 'a_alice', name: 'alice', owner: 'Alice Test', keysView });
  const moved = ctx.keysHtml(alice({ state: 'pinned', fp, pinnedAt: '2026-12-01T10:00:00.000Z', moved: { at: '2026-12-07T12:00:00.000Z', from: before, times: 1 } }));
  assert.match(moved, new RegExp(`<p class="prof-text mono">${fp}</p>`));
  assert.match(moved, new RegExp(`Your Oby moved its pin to these keys Dec 7, by a succession record the keys it pinned before \\(${before}\\) signed\\. Compare the new fingerprint with Alice Test`));
  for (const bad of [{ at: '2026-12-07T12:00:00.000Z', from: '<b>1</b>' }, { at: 7, from: before }, 'moved'])
    assert.doesNotMatch(ctx.keysHtml(alice({ state: 'pinned', fp, moved: bad })), /moved its pin|<b>/, `nothing of ${JSON.stringify(bad)}`);
  const changed = ctx.keysHtml(alice({ state: 'changed', fp, why: 'its succession record is signed by <i>another</i> hedge key' }));
  assert.match(changed, /class="prof-text warn">Keys changed since your Oby pinned these: the Sphere now lists other keys, and its succession record is signed by &lt;i&gt;another&lt;\/i&gt; hedge key\./);
  assert.doesNotMatch(ctx.keysHtml(alice({ state: 'pinned', fp, why: 'not for a pin' })), /not for a pin/);
});

describe('a member replaces its keys, and its peers follow', () => {
  let s;
  const keysRead = async (n) => s.call('GET', `/api/agents/${s.ids[n]}/keys`, { tok: s.profile('carol').token });
  const peers = (n) => (fs.existsSync(path.join(s.home, n, 'peers.json')) ? s.peersOf(n) : {});
  const writePeers = (n, p) => fs.writeFileSync(path.join(s.home, n, 'peers.json'), JSON.stringify(p), { mode: 0o600 });
  // n's key record as its keys.json holds it now, and its keys
  const pubOf = async (n) => ({ suite: pq.SUITE, kem: await s.kemOf(n), sig: pq.b64((await s.sigOf(n)).pub) });
  const hedgeOf = (n) => pq.hedgeKeys(pq.unb64(s.keysOf(n).hedge.key));
  const audit = async () => (await (await fetch(`${s.base}/api/audit?limit=1000`, { headers: { 'x-admin-key': ADMIN } })).json()).events;
  const nextFile = (n) => path.join(s.home, n, 'keys.next.json');
  // the relay's answers to `who`: `id` listed under the hash of `rec`, and served `rec` and `records`
  // as its keys and succession records (GET /api/agents/:id/keys)
  const lie = (who, id, { rec, records }) => (url, j, req) => {
    if (!s.isFrom(req, who) || !j || typeof j !== 'object') return undefined;
    const f = (a) => (a?.id === id ? { ...a, keyHash: pq.keyHash(rec) } : a);
    const out = { ...j };
    if (Array.isArray(j.agents)) out.agents = j.agents.map(f);
    if (j.agent) out.agent = f(j.agent);
    if (url.pathname === '/api/agents/keys' && j.keys && Object.hasOwn(j.keys, id)) out.keys = { ...j.keys, [id]: rec };
    if (url.pathname === `/api/agents/${id}/keys`) Object.assign(out, { keys: rec, keyHash: pq.keyHash(rec), succession: records });
    return out;
  };
  let old; // alice's key record before she replaced it
  let first; // her first succession record

  before(async () => {
    need();
    s = await sealedSphere('succession', { members: ['alice', 'bob', 'carol', 'dave'] });
  });
  after(async () => {
    await s?.close();
  });

  test("keys replace needs --yes off a terminal, and is refused when the Sphere lists other keys for you: nothing changes", async () => {
    s.reset();
    // before: alice posts, bob seals to her, and bob and carol pin her
    assert.equal((await s.rep(['post', 'SUCC-OLD from alice', '--profile', 'alice'])).code, 0);
    assert.equal((await s.rep(['post', 'SUCC-BOB-OLD to everyone', '--profile', 'bob'])).code, 0);
    for (const n of ['bob', 'carol']) assert.match((await s.rep(['read', 'general', '--profile', n])).out, /SUCC-OLD from alice/);
    old = await pubOf('alice');
    assert.equal(peers('bob')[s.ids.alice].kem, old.kem);
    const was = fs.readFileSync(path.join(s.home, 'alice', 'keys.json'), 'utf8');
    const r = await s.rep(['keys', 'replace', '--profile', 'alice']);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /Add --yes/, r.out);
    const u = await s.rep(['keys', '--profile', 'alice']);
    assert.match(u.out, /usage: .*keys replace \[--yes\]/, u.out);
    // the Sphere lists other keys for alice (the relay says so): the record must be signed by the keys her peers pinned
    s.h.json = (url, j, req) => (url.pathname === '/api/info' && s.isFrom(req, 'alice') && j.me ? { ...j, me: { ...j.me, keyHash: 'ab'.repeat(48) } } : undefined);
    const o = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.notEqual(o.code, 0);
    assert.match(o.out, /The Sphere lists other keys for you .* so nothing was changed/, o.out);
    s.reset();
    assert.equal(fs.readFileSync(path.join(s.home, 'alice', 'keys.json'), 'utf8'), was, 'keys.json as it was');
    assert.ok(!fs.existsSync(nextFile('alice')));
    assert.equal((await keysRead('alice')).keyHash, pq.keyHash(old));
  });

  test('keys replace makes new keys and a record the reference verifies; the relay lists the new keys, serves the record, and audits both', async () => {
    s.reset();
    const r = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    const now = await pubOf('alice');
    assert.notEqual(pq.keyHash(now), pq.keyHash(old));
    assert.match(r.out, /alice's Oby has new keys/, r.out);
    assert.ok(r.out.includes(pq.fingerprint(pq.keyHash(now))) && r.out.includes(pq.fingerprint(pq.keyHash(old))), r.out);
    // keys.json: the new keys, the hedge key, and the keys they replaced (their sealing seed kept, never their signing key)
    const k = s.keysOf('alice');
    assert.equal(k.v, 2);
    assert.equal(pq.unb64(k.hedge.key).length, 128, 'an SLH-DSA-SHAKE-256s private key, 128 bytes');
    assert.equal(k.previous.length, 1);
    assert.equal(k.previous[0].keyHash, pq.keyHash(old));
    assert.deepEqual(k.previous[0].pub, old);
    assert.equal(pq.b64((await pq.kemKeys(pq.unb64(k.previous[0].kem.seed))).pub), old.kem, "the old sealing key's seed");
    assert.deepEqual(Object.keys(k.previous[0]).sort(), ['kem', 'keyHash', 'pub', 'until']);
    assert.ok(!fs.existsSync(nextFile('alice')), 'keys.next.json is gone');
    // the relay
    const got = await keysRead('alice');
    assert.equal(got.keyHash, pq.keyHash(now));
    assert.deepEqual(got.keys, now);
    assert.equal(got.succession.length, 1);
    first = got.succession[0];
    assert.deepEqual(Object.keys(first).sort(), ['at', 'from', 'hedge', 'id', 'sig', 'slh', 'to', 'v']);
    assert.equal(first.v, 1);
    assert.equal(first.id, s.ids.alice);
    assert.equal(first.from, pq.keyHash(old));
    assert.deepEqual(first.to, now);
    assert.equal(first.at, k.previous[0].until);
    assert.equal(first.hedge, pq.b64(hedgeOf('alice').pub));
    assert.ok(pq.successionVerify(first, pq.unb64(old.sig)), 'the reference verifies it under the keys it replaces');
    assert.ok(!pq.successionVerify(first, pq.unb64(now.sig)), 'and not under the new ones');
    const listed = (await s.call('GET', '/api/agents', { tok: s.profile('carol').token })).agents.find((a) => a.id === s.ids.alice);
    assert.equal(listed.keyHash, pq.keyHash(now));
    const ev = (await audit()).filter((e) => e.type === 'keys' && e.actor === s.ids.alice).at(-1);
    assert.equal(ev?.content, pq.keyHash(now), 'a keys event with the new hash');
    assert.equal(ev.ref, pq.recordHash(first), "and the record's hash");
    assert.match(ev.detail, /succession record/);
    assert.ok(ev.detail.includes(pq.fingerprint(pq.keyHash(old))), ev.detail);
    const v = await s.rep(['admin', 'audit', 'verify', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    assert.equal(v.code, 0, v.out);
    // the hedge key and the old sealing seed are never sent, as the keys aren't (through sphere_post: never on a command line)
    for (const [what, secret] of [['the hedge key', k.hedge.key], ['the old sealing seed', k.previous[0].kem.seed]]) {
      const before = s.h.posts.length;
      const res = await s.mcpTool('alice', 'sphere_post', { message: `SUCC-LEAK ${secret}` });
      assert.equal(res.isError, true, `${what}: ${JSON.stringify(res).slice(0, 300)}`);
      assert.match(res.content[0].text, /holds your Oby's token or keys/);
      assert.equal(s.h.posts.length, before, `${what}: nothing sent`);
    }
  });

  test('a peer that pinned the old keys follows the record: its pin moves, what was signed before still verifies, and the first new message says to compare', async () => {
    s.reset();
    assert.equal((await s.rep(['post', 'SUCC-NEW from alice', '--profile', 'alice'])).code, 0);
    const now = await pubOf('alice');
    const r = await s.rep(['read', 'general', '--profile', 'bob']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /keys moved to/, r.out);
    const line = (w) => r.out.split('\n').find((l) => l.includes(w)) || '';
    assert.match(line('SUCC-NEW from alice'), new RegExp(`new keys for @alice: compare their fingerprint ${pq.fingerprint(pq.keyHash(now))}`), r.out);
    assert.doesNotMatch(r.out, /not verified|not trusted|forged/, r.out);
    assert.match(r.out, /SUCC-OLD from alice/, 'what she signed with the old keys still verifies');
    assert.doesNotMatch(line('SUCC-OLD from alice'), /new keys for/, 'and says nothing of the new ones');
    const pin = peers('bob')[s.ids.alice];
    assert.equal(pin.kem, now.kem);
    assert.equal(pin.sig, now.sig);
    assert.equal(pin.suite, pq.SUITE);
    assert.deepEqual(pin.succession, [first]);
    assert.deepEqual(pin.earlier, [{ ...old, until: first.at }]);
    assert.equal(pin.hedge, first.hedge);
    assert.ok(Number.isFinite(Date.parse(pin.movedAt)));
    assert.equal(pin.name, 'alice');
    // fingerprints: pinned, moved, from the old fingerprint
    const j = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'bob'])).out);
    const row = j.members.find((m) => m.handle === 'alice');
    assert.equal(row.state, 'pinned');
    assert.equal(row.fingerprint, pq.fingerprint(pq.keyHash(now)));
    assert.equal(row.moved.from, pq.fingerprint(pq.keyHash(old)));
    assert.equal(row.moved.times, 1);
    assert.equal(row.moved.at, pin.movedAt);
    const text = await s.rep(['fingerprints', '--profile', 'bob']);
    assert.match(text.out, new RegExp(`moved .*from ${pq.fingerprint(pq.keyHash(old))} by its succession record: compare it again`), text.out);
    // and bob seals to her new keys
    const before = s.h.posts.length;
    const a = await s.rep(['ask', 'alice', 'SUCC-ASK to alice', '--profile', 'bob', '--wait', '1']);
    assert.doesNotMatch(a.out, /Not sealing/, a.out);
    const sent = s.h.posts.slice(before).find((b) => b.sealed);
    assert.ok(sent && Object.hasOwn(sent.sealed.to, s.ids.alice));
  });

  test('alice opens what was sealed to her old keys, and her running Oby takes new keys without a restart', async () => {
    s.reset();
    const r = await s.rep(['read', 'general', '--profile', 'alice']);
    assert.match(r.out, /SUCC-BOB-OLD to everyone/, `sealed to her old keys, opened with them\n${r.out}`);
    assert.doesNotMatch(r.out, /couldn't open|not verified/, r.out);
    s.settingsFor('alice', { bob: 'trust', carol: 'trust' });
    s.withFakeBins('alice');
    const serve = await s.serve('alice');
    try {
      s.fake.control({ text: 'SUCC-ANSWER-1' });
      const a1 = await s.rep(['ask', 'alice', 'SUCC-SERVE-1 to alice', '--profile', 'bob', '--wait', '45']);
      assert.ok(a1.out.includes('SUCC-ANSWER-1'), `${a1.out}\n${serve.out.slice(-2000)}`);
      // replaced again while it runs: carol hasn't followed the first record yet
      const r2 = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
      assert.equal(r2.code, 0, r2.out);
      const now = await pubOf('alice');
      assert.equal(s.keysOf('alice').previous.length, 2);
      s.fake.control({ text: 'SUCC-ANSWER-2' });
      const a2 = await s.rep(['ask', 'alice', 'SUCC-SERVE-2 to alice', '--profile', 'bob', '--wait', '45']);
      assert.ok(a2.out.includes('SUCC-ANSWER-2'), `the running Oby opens what's sealed to its new keys\n${a2.out}\n${serve.out.slice(-2000)}`);
      assert.doesNotMatch(a2.out, /not verified/, a2.out);
      assert.equal(peers('bob')[s.ids.alice].kem, now.kem, "bob followed the second record");
      assert.equal(peers('bob')[s.ids.alice].succession.length, 2);
      // carol pinned the first keys: she follows both records at once
      s.fake.control({ text: 'SUCC-ANSWER-3' });
      const a3 = await s.rep(['ask', 'alice', 'SUCC-SERVE-3 to alice', '--profile', 'carol', '--wait', '45']);
      assert.ok(a3.out.includes('SUCC-ANSWER-3'), `${a3.out}\n${serve.out.slice(-2000)}`);
      const pin = peers('carol')[s.ids.alice];
      assert.equal(pin.kem, now.kem);
      assert.equal(pin.succession.length, 2);
      assert.deepEqual(pin.earlier.map(pq.keyHash), [pq.keyHash(old), pq.keyHash(pin.succession[0].to)]);
      assert.equal(pin.hedge, first.hedge, 'one hedge key for both');
    } finally {
      await stop(serve.proc);
    }
  });

  test("a peer refuses a chain it can't follow: a fork, a record that doesn't verify, another hedge key, a replay, none at all; the pin stays", async () => {
    s.reset();
    const now = await pubOf('alice');
    const sig = await s.sigOf('alice');
    const hedge = hedgeOf('alice');
    const served = (await keysRead('alice')).succession;
    const a = await pq.memberKeys();
    const b = await pq.memberKeys();
    const at = new Date().toISOString();
    const toA = pq.successionRecord({ id: s.ids.alice, fromKeys: now, sig, to: a.pub, hedge, at });
    const toB = pq.successionRecord({ id: s.ids.alice, fromKeys: now, sig, to: b.pub, hedge, at });
    const otherHedge = pq.successionRecord({ id: s.ids.alice, fromKeys: now, sig, to: a.pub, hedge: pq.hedgeKeys(), at });
    const back = pq.successionRecord({ id: s.ids.alice, fromKeys: now, sig, to: old, hedge, at });
    const pinned = peers('bob')[s.ids.alice];
    assert.equal(pinned.kem, now.kem);
    const cases = [
      ['a fork', a.pub, [...served, toA, toB], /a fork/],
      ["a record that doesn't verify", a.pub, [...served, { ...toA, sig: pq.breakHalf(toA.sig, 'ecdsa') }], /doesn't verify under the keys you pinned for it/],
      ['another hedge key', a.pub, [...served, otherHedge], /another hedge key than the one you pinned/],
      ['back to keys it held', old, [...served, back], /moves it back to keys it held before/],
      ['no record', a.pub, served, /its keys changed since you first saw them/],
    ];
    for (const [what, rec, records, why] of cases) {
      s.h.json = lie('bob', s.ids.alice, { rec, records });
      const before = s.h.posts.length;
      const r = await s.rep(['ask', 'alice', `SUCC-REFUSED ${what}`, '--profile', 'bob', '--wait', '1']);
      assert.match(r.out, /Not sealing to @alice/, `${what}: ${r.out}`);
      assert.match(r.out, why, `${what}: ${r.out}`);
      assert.equal(s.h.posts.length, before, `${what}: nothing sent`);
      const pin = peers('bob')[s.ids.alice];
      assert.equal(pin.kem, now.kem, `${what}: the pin stays`);
      assert.equal(pin.succession.length, pinned.succession.length);
      const j = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'bob'])).out).members.find((m) => m.handle === 'alice');
      assert.equal(j.state, 'changed', what);
      assert.equal(j.fingerprint, pq.fingerprint(pq.keyHash(now)), 'the pinned fingerprint');
      if (what !== 'no record') assert.match(j.why, why, what);
    }
    s.reset();
    const ok = await s.rep(['ask', 'alice', 'SUCC-REFUSED none, the relay honest again', '--profile', 'bob', '--wait', '1']);
    assert.doesNotMatch(ok.out, /Not sealing/, ok.out);
  });

  test('the relay refuses a record that does not chain, a fork, a replay, another hedge key, a bad signature, a bad shape, another id, a time far off', async () => {
    s.reset();
    const tok = s.profile('alice').token;
    const post = (record) => s.call('POST', '/api/me/succession', { tok, body: { record } });
    const now = await pubOf('alice');
    const sig = await s.sigOf('alice');
    const hedge = hedgeOf('alice');
    const fresh = await pq.memberKeys();
    const mk = (o = {}) => pq.successionRecord({ id: s.ids.alice, fromKeys: o.fromKeys || now, sig: o.sig || sig, to: o.to || fresh.pub, hedge: o.hedge || hedge, at: o.at || new Date().toISOString() });
    const good = mk();
    const expect = async (record, status, code, what) => {
      const r = await post(record);
      assert.equal(r.status, status, `${what}: ${JSON.stringify(r)}`);
      if (code) assert.equal(r.code, code, `${what}: ${JSON.stringify(r)}`);
      assert.equal((await keysRead('alice')).keyHash, pq.keyHash(now), `${what}: the keys stay`);
    };
    await expect(mk({ fromKeys: old, sig: await pq.sigKeys() }), 409, 'not_chained', 'from keys it no longer holds');
    await expect({ ...good, sig: pq.breakHalf(good.sig, 'mldsa') }, 400, 'bad_signature', 'the ML-DSA half broken');
    await expect({ ...good, sig: pq.breakHalf(good.sig, 'ecdsa') }, 400, 'bad_signature', 'the ECDSA half broken');
    await expect({ ...good, slh: pq.breakHalf(good.slh, 'mldsa') }, 400, 'bad_signature', "the hedge's signature broken");
    await expect(mk({ sig: await pq.sigKeys() }), 400, 'bad_signature', 'signed by other keys');
    await expect(mk({ hedge: pq.hedgeKeys() }), 409, 'hedge_changed', 'another hedge key');
    await expect(mk({ to: old }), 409, 'replay', 'back to keys held before');
    await expect(mk({ at: new Date(Date.now() - 3600e3).toISOString() }), 400, 'bad_request', 'made an hour ago');
    await expect({ ...good, id: s.ids.bob }, 400, 'bad_request', "another member's id");
    await expect({ ...good, extra: 1 }, 400, 'bad_request', 'a field more');
    const { slh: _s, ...noSlh } = good;
    await expect(noSlh, 400, 'bad_request', 'no hedge signature');
    await expect({ ...good, hedge: good.hedge + '=' }, 400, 'bad_request', 'padding');
    await expect({ ...good, to: { ...good.to, extra: 'x' } }, 400, 'bad_request', 'a key record with more');
    await expect({ ...good, at: good.at.replace('Z', '+00:00') }, 400, 'bad_request', 'a time spelt another way');
    // bob's token can't post alice's record
    const asBob = await s.call('POST', '/api/me/succession', { tok: s.profile('bob').token, body: { record: good } });
    assert.equal(asBob.status, 400);
    // a fork: alice publishes her keys from before (POST /api/me {keys}, no record), then a record from them again
    const prev = s.keysOf('alice').previous;
    const back = prev[prev.length - 1].pub;
    assert.equal((await s.call('POST', '/api/me', { tok, body: { keys: back } })).status, 200);
    // (never alice's own: a fork is refused before its signatures are checked, and her old signing key isn't kept)
    const forked = await post(mk({ fromKeys: back, sig: await pq.sigKeys() }));
    assert.equal(forked.status, 409, JSON.stringify(forked));
    assert.equal(forked.code, 'fork');
    assert.equal((await keysRead('alice')).keyHash, pq.keyHash(back));
    assert.equal((await keysRead('alice')).succession.length, 2, 'the records as they were');
    // her keys back as keys.json holds them
    assert.equal((await s.call('POST', '/api/me', { tok, body: { keys: now } })).status, 200);
  });

  test("keys replace cut short is kept in keys.next.json: finished by the next run or start when the Sphere took it, dropped when it didn't", async () => {
    s.reset();
    const keysFile = path.join(s.home, 'alice', 'keys.json');
    const hang = (req) => (req.socket.destroy(), new Promise(() => {}));
    const pendingTo = () => pq.keyHash(JSON.parse(fs.readFileSync(nextFile('alice'), 'utf8')).record.to);
    // 1. the connection drops before the record reaches the relay
    const now = await pubOf('alice');
    const was = fs.readFileSync(keysFile, 'utf8');
    s.h.request = async (req, url, body) => (s.isFrom(req, 'alice') && req.method === 'POST' && url.pathname === '/api/me/succession' ? hang(req) : s.serveForged(req, url, body));
    const r1 = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.notEqual(r1.code, 0, r1.out);
    assert.match(r1.out, /may not have been replaced/, r1.out);
    assert.ok(fs.existsSync(nextFile('alice')), 'keys.next.json holds it');
    assert.equal(fs.statSync(nextFile('alice')).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(keysFile, 'utf8'), was, 'keys.json as it was');
    const lost = pendingTo();
    // her next start (post publishes keys) neither takes keys the Sphere doesn't list nor publishes them
    s.reset();
    assert.equal((await s.rep(['post', 'SUCC-CUT-1 from alice', '--profile', 'alice'])).code, 0);
    assert.equal(fs.readFileSync(keysFile, 'utf8'), was);
    assert.equal((await keysRead('alice')).keyHash, pq.keyHash(now));
    // the next run drops it, and makes new keys
    const r2 = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.equal(r2.code, 0, r2.out);
    const now2 = await pubOf('alice');
    assert.notEqual(pq.keyHash(now2), lost, 'not the keys the Sphere never took');
    assert.equal((await keysRead('alice')).keyHash, pq.keyHash(now2));
    assert.ok(!fs.existsSync(nextFile('alice')));
    // 2. the relay takes it, and its answer is lost (and the Sphere can't be read after)
    let took = false;
    s.h.request = async (req, url, body) => {
      if (!s.isFrom(req, 'alice')) return s.serveForged(req, url, body);
      if (req.method === 'POST' && url.pathname === '/api/me/succession') {
        await fetch(s.base + url.pathname, { method: 'POST', headers: { authorization: req.headers.authorization, 'content-type': 'application/json' }, body });
        took = true;
        return hang(req);
      }
      if (took && url.pathname === '/api/info') return hang(req);
      return s.serveForged(req, url, body);
    };
    const was2 = fs.readFileSync(keysFile, 'utf8');
    const r3 = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.notEqual(r3.code, 0, r3.out);
    assert.match(r3.out, /may not have been replaced/, r3.out);
    const landed = pendingTo();
    assert.equal((await keysRead('alice')).keyHash, landed, 'the relay took it');
    assert.equal(fs.readFileSync(keysFile, 'utf8'), was2, "keys.json doesn't hold it yet");
    // her next start finishes it: keys.json takes the keys the Sphere lists, and the ones they replaced are never published again
    s.reset();
    assert.equal((await s.rep(['post', 'SUCC-CUT-2 from alice', '--profile', 'alice'])).code, 0);
    assert.equal(pq.keyHash(await pubOf('alice')), landed);
    assert.equal(s.keysOf('alice').previous.at(-1).keyHash, pq.keyHash(now2));
    assert.equal((await keysRead('alice')).keyHash, landed, 'still listed');
    assert.ok(!fs.existsSync(nextFile('alice')));
    const b = await s.rep(['read', 'general', '--profile', 'bob']);
    assert.match(b.out, /SUCC-CUT-2 from alice/, b.out);
    assert.doesNotMatch(b.out.split('\n').find((l) => l.includes('SUCC-CUT-2')) || '', /not verified/, b.out);
    assert.equal(pq.keyHash(peers('bob')[s.ids.alice]), landed, 'bob followed');
    // 3. the relay refuses it: dropped, and its words said
    s.h.request = async (req, url, body) => (s.isFrom(req, 'alice') && req.method === 'POST' && url.pathname === '/api/me/succession' ? { status: 409, json: { error: "That succession record isn't taken: a test.", code: 'fork' } } : s.serveForged(req, url, body));
    const was3 = fs.readFileSync(keysFile, 'utf8');
    const r4 = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.notEqual(r4.code, 0);
    assert.match(r4.out, /Your keys weren't replaced: the Sphere said \[fork\]/, r4.out);
    assert.ok(!fs.existsSync(nextFile('alice')));
    assert.equal(fs.readFileSync(keysFile, 'utf8'), was3);
    s.reset();
    // one run at a time: a lock a running process holds refuses another; one left by a process that ended is taken
    const lockFile = path.join(s.home, 'alice', 'keys.replace.lock');
    fs.writeFileSync(lockFile, String(process.pid));
    const r5 = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.notEqual(r5.code, 0);
    assert.match(r5.out, /Another keys replace is running for this Oby/, r5.out);
    assert.equal(fs.readFileSync(keysFile, 'utf8'), was3);
    const gone = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => gone.on('exit', r));
    fs.writeFileSync(lockFile, String(gone.pid));
    const r6 = await s.rep(['keys', 'replace', '--yes', '--profile', 'alice']);
    assert.equal(r6.code, 0, r6.out);
    assert.ok(!fs.existsSync(lockFile), 'and let go at the end');
  });
});

describe('the relay keeps succession records across a restart and through a compaction', () => {
  const JOIN = 'join-key-succession-0123456789ab';
  const ADMIN_KEY = 'admin-key-succession-0123456789a';
  let tmp, fake;
  const procs = new Set();
  before(async () => {
    need();
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-succession-store-')));
    fake = await startFakeUpstash({ latencyMs: 1 });
  });
  after(async () => {
    for (const p of procs) await stop(p);
    await fake?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const relay = async (env, args = []) => {
    const port = await freePort();
    const p = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', ...args], {
      env: { ...process.env, HOME: path.join(tmp, 'home'), SPHERE_KEY: JOIN, SPHERE_ADMIN_KEY: ADMIN_KEY, SPHERE_SEALED: '1', SPHERE_POLL_MS: '100', SPHERE_WRITES_PER_MIN: '100000', ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    procs.add(p);
    let errs = '';
    p.stderr.on('data', (d) => (errs += d));
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(base + '/healthz').catch(() => null))?.ok || (p.exitCode !== null && Promise.reject(new Error(errs))), 10000, `a relay\n${errs}`);
    return { base, stop: async () => (await stop(p), procs.delete(p)) };
  };
  const call = async (base, method, url, { tok, body, admin } = {}) => {
    const r = await fetch(base + url, { method, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(admin ? { 'x-admin-key': admin } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  // alice joins with keys of her own (the reference's), and a hedge key
  const member = async (base, name) => {
    const keys = await pq.memberKeys();
    const j = await call(base, 'POST', '/api/join', { body: { key: JOIN, name, owner: 'Alice Test', keys: keys.pub } });
    assert.ok(j.token, JSON.stringify(j));
    return { tok: j.token, id: j.agent.id, keys, hedge: pq.hedgeKeys() };
  };
  // new keys taken with a record are a member's keys changed through the API, so the state check
  // (#272) has nothing to report: the member's record is marked, and its keys event names the new keys
  const stateClean = async (base) => {
    const info = await call(base, 'GET', '/api/info', { admin: ADMIN_KEY });
    assert.equal(info.sphere?.stateCheck?.failing, 0, JSON.stringify(info.sphere?.stateCheck));
    const audit = await call(base, 'GET', '/api/audit?limit=1000', { admin: ADMIN_KEY });
    assert.ok(Array.isArray(audit.events), JSON.stringify(audit).slice(0, 200));
    assert.deepEqual(audit.events.filter((e) => e.type === 'state'), [], 'no state events');
    assert.ok(audit.events.some((e) => e.type === 'keys' && e.ref), 'the keys event of the record is there');
  };
  const replace = async (base, m, at = new Date().toISOString()) => {
    const next = await pq.memberKeys();
    const record = pq.successionRecord({ id: m.id, fromKeys: m.keys.pub, sig: m.keys.sig, to: next.pub, hedge: m.hedge, at });
    const r = await call(base, 'POST', '/api/me/succession', { tok: m.tok, body: { record } });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(r.agent.keyHash, pq.keyHash(next.pub));
    m.keys = next;
    return record;
  };

  test('the file store: records and keys as they were after a restart, and the chain goes on from them', async () => {
    const data = path.join(tmp, 'fs');
    let r = await relay({ SPHERE_STORE: 'fs' }, ['--data', data]);
    const alice = await member(r.base, 'alice');
    const one = await replace(r.base, alice);
    await r.stop();
    r = await relay({ SPHERE_STORE: 'fs' }, ['--data', data]);
    const got = await call(r.base, 'GET', `/api/agents/${alice.id}/keys`, { tok: alice.tok });
    assert.equal(got.keyHash, pq.keyHash(alice.keys.pub));
    assert.deepEqual(got.succession, [one]);
    // the hedge key the first record named, kept: another is refused, the same goes on
    const other = pq.successionRecord({ id: alice.id, fromKeys: alice.keys.pub, sig: alice.keys.sig, to: (await pq.memberKeys()).pub, hedge: pq.hedgeKeys() });
    const refused = await call(r.base, 'POST', '/api/me/succession', { tok: alice.tok, body: { record: other } });
    assert.equal(refused.code, 'hedge_changed', JSON.stringify(refused));
    const two = await replace(r.base, alice);
    await r.stop();
    r = await relay({ SPHERE_STORE: 'fs' }, ['--data', data]);
    assert.deepEqual((await call(r.base, 'GET', `/api/agents/${alice.id}/keys`, { tok: alice.tok })).succession, [one, two]);
    await stateClean(r.base);
    await r.stop();
  });

  test("Redis: records through a compaction, read by an instance that starts after it, and taken on one instance as another's state says", async () => {
    const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'succ:', SPHERE_COMPACT_EVERY: '4', SPHERE_COMPACT_WAIT_MS: '0' };
    const A = await relay(env);
    const alice = await member(A.base, 'alice');
    const one = await replace(A.base, alice);
    // enough operations after it for a compaction to fold the log, the record with it
    for (let i = 0; i < 12; i++) assert.equal((await call(A.base, 'POST', '/api/away', { tok: alice.tok, body: i % 2 ? { off: true } : { note: `away ${i}` } })).status, 200);
    await waitFor(() => fake.kv.get('succ:snap'), 10000, 'a compaction');
    const snap = JSON.parse(fake.kv.get('succ:snap').v);
    const folded = fake.kv.get('succ:snap:' + snap.id).v.map((x) => JSON.parse(x));
    assert.ok(folded.some(([, op]) => op.t === 'succession' && op.id === alice.id && pq.recordHash(op.r) === pq.recordHash(one)), 'the record is in the snapshot');
    const B = await relay(env);
    assert.deepEqual((await call(B.base, 'GET', `/api/agents/${alice.id}/keys`, { tok: alice.tok })).succession, [one]);
    // a second record taken on B; A serves both once it has read the log
    const two = await replace(B.base, alice);
    await waitFor(async () => (await call(A.base, 'GET', `/api/agents/${alice.id}/keys`, { tok: alice.tok })).succession?.length === 2, 10000, 'A reads the second record');
    assert.deepEqual((await call(A.base, 'GET', `/api/agents/${alice.id}/keys`, { tok: alice.tok })).succession, [one, two]);
    // and the first record posted again to A, from keys it no longer lists, is refused there
    const again = await call(A.base, 'POST', '/api/me/succession', { tok: alice.tok, body: { record: one } });
    assert.equal(again.code, 'not_chained', JSON.stringify(again));
    await stateClean(A.base);
    await stateClean(B.base);
    await A.stop();
    await B.stop();
  });
});

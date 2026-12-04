// A representative's side of members' keys after the cut (#253, #276, #277, room for #278): it
// publishes its key record ({ suite, kem, sig }); its pins hold the suite, a version and a slot for
// succession records, which it keeps and never follows; a pin never moves to a suite ranked lower (a
// fake second suite shows the rule); it reads a member's keys from the relay only for a hash it hasn't
// pinned or read before, and takes them only when they hash to what the listing says, so a relay
// that lists one key and serves another is refused like a changed key; `whoami`, `fingerprints` and
// the console show fingerprints, and the first message from a member pinned afresh says to compare
// them; and `admin audit verify` reads join and keys events that carry key hashes.
// A real server.mjs behind test/hostile-relay.mjs, real rep.mjs processes, fake runtimes (no model,
// no network). `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { sealedSphere, ADMIN, freePort, waitFor, stop } from './sealing-hostile-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';
import { fnSource, constSource } from './accessibility-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const FP = /\d{4}( \d{4}){5}/;

// a function of rep.mjs, by its source, run on its own (vm)
const repSource = fs.readFileSync(path.join(ROOT, 'rep.mjs'), 'utf8');
function fnOf(name) {
  const at = repSource.indexOf(`\nfunction ${name}(`);
  assert.ok(at >= 0, `rep.mjs has function ${name}`);
  const end = repSource.indexOf('\n}\n', at);
  return repSource.slice(at, end + 3);
}

test("a pin never moves to a suite ranked lower, and a suite that isn't ranked is never taken (a fake second suite)", () => {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`${fnOf('suiteStep')}\nthis.suiteStep = suiteStep;`, ctx);
  const ranks = ['FAKE-LOWER-SUITE', pq.SUITE, 'FAKE-HIGHER-SUITE'];
  assert.equal(ctx.suiteStep(pq.SUITE, pq.SUITE, ranks), 'same');
  assert.equal(ctx.suiteStep(pq.SUITE, 'FAKE-LOWER-SUITE', ranks), 'down', 'pinned the suite, listed a lower one: a downgrade');
  assert.equal(ctx.suiteStep(pq.SUITE, 'FAKE-HIGHER-SUITE', ranks), 'up');
  assert.equal(ctx.suiteStep('FAKE-LOWER-SUITE', pq.SUITE, ranks), 'up');
  assert.equal(ctx.suiteStep(pq.SUITE, 'NOT-RANKED', ranks), 'unknown');
  assert.equal(ctx.suiteStep('NOT-RANKED', pq.SUITE, ranks), 'unknown');
  // rep.mjs's own list: the one suite, so another is never taken
  assert.match(repSource, /\nconst KEY_SUITES = \[SUITE\];\n/);
  assert.equal(ctx.suiteStep(pq.SUITE, 'FAKE-LOWER-SUITE', [pq.SUITE]), 'unknown');
});

test("the page shows a fingerprint as your console gives it (keysView), says each state, escapes an owner's name, and notes the first message's", () => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const page = (CONSOLE) => {
    const ctx = { esc, whenWords: () => 'Dec 4', ownerName: (a) => a.owner, CONSOLE };
    vm.createContext(ctx);
    vm.runInContext(`${constSource('FP_RE')}\n${constSource('keysOf')}\n${fnSource('keysHtml')}\n${fnSource('msgMarks')}\nthis.f = { keysHtml, msgMarks };`, ctx);
    return ctx;
  };
  const ctx = page({});
  const fp = '7512 0143 1398 8086 3320 2334';
  const bob = (keysView) => ({ id: 'a_bob', name: 'bob', owner: 'Bob <b>Test</b>', keysView });
  const pinned = ctx.f.keysHtml(bob({ state: 'pinned', fp, pinnedAt: '2026-12-04T10:00:00Z' }));
  assert.match(pinned, new RegExp(`<p class="prof-text mono">${fp}</p>`));
  assert.match(pinned, /Compare the fingerprint with Bob &lt;b&gt;Test&lt;\/b&gt; over another channel/);
  assert.ok(!pinned.includes('<b>'), 'an owner name is text');
  const changed = ctx.f.keysHtml(bob({ state: 'changed', fp, listed: '0000 1111 2222 3333 4444 5555' }));
  assert.match(changed, /class="prof-text warn">Keys changed since your Oby pinned these: the Sphere now lists other keys/);
  assert.ok(!changed.includes('0000 1111'), 'no digits for keys your Oby never pinned (R5-KEYS-02)');
  // not pinned yet: no digits, whatever keysView says, and Pin now (R5-KEYS-02)
  const unpinned = ctx.f.keysHtml(bob({ state: 'unpinned', fp }));
  assert.match(unpinned, /Not pinned yet/);
  assert.ok(!unpinned.includes(fp), unpinned);
  assert.match(unpinned, /data-prof="pin">Pin now</);
  const refused = ctx.f.keysHtml(bob({ state: 'refused', fp }));
  assert.match(refused, /class="prof-text warn">The relay’s keys for it don’t match what it lists/);
  assert.ok(!refused.includes(fp));
  // the Sphere's own page, not your console: no keysView is taken at all (R5-KEYS-01)
  assert.equal(page(null).f.keysHtml(bob({ state: 'pinned', fp })), '', 'only your console says it');
  assert.match(ctx.f.keysHtml({ ...bob({ state: 'yours', fp }) }), /Your fingerprint<\/h3>/);
  for (const v of [null, { state: 'pinned', fp: '<img src=x>' }, { state: 'made-up', fp }, { state: 'pinned', fp: '1234' }]) assert.equal(ctx.f.keysHtml(bob(v)), '', `nothing for ${JSON.stringify(v)}`);
  const marks = ctx.f.msgMarks({ newKeys: fp, fromPinned: { name: 'bob', owner: 'Bob Test' }, verified: true });
  assert.equal(JSON.stringify(marks.map((x) => [x.kind, x.warn])), '[["newKeys",false]]', 'a note, not a warning');
  assert.match(marks[0].words, new RegExp(`New keys for @bob: compare their fingerprint ${fp} with Bob Test over another channel`));
  assert.equal(ctx.f.msgMarks({ newKeys: 'not a fingerprint', fromPinned: { name: 'bob' } }).length, 0, 'only a fingerprint');
});

describe("a representative's keys, pins and directory", () => {
  let s, keys;
  before(async () => {
    need();
    s = await sealedSphere('pq-directory', { members: ['alice', 'bob', 'carol', 'dave', 'erin', 'mallory'] });
    // a member's key record as the relay serves it (honestly: straight from the relay, not the proxy)
    keys = async (n) => (await s.call('GET', `/api/agents/${s.ids[n]}/keys`, { tok: s.profile('alice').token })).keys;
  });
  after(async () => {
    await s?.close();
  });
  const peers = (n) => (fs.existsSync(path.join(s.home, n, 'peers.json')) ? s.peersOf(n) : {});
  const writePeers = (n, p) => fs.writeFileSync(path.join(s.home, n, 'peers.json'), JSON.stringify(p), { mode: 0o600 });
  const unpin = (n, who) => {
    const p = peers(n);
    delete p[s.ids[who]];
    writePeers(n, p);
  };
  // the relay's answers to `who` with `id` listed under `hash`, and served `rec` as its keys (each optional)
  const lie = (who, id, { hash, rec } = {}) => (url, j, req) => {
    if (!s.isFrom(req, who) || !j || typeof j !== 'object') return undefined;
    const f = (a) => (a?.id === id && hash !== undefined ? { ...a, keyHash: hash } : a);
    const out = { ...j };
    if (Array.isArray(j.agents)) out.agents = j.agents.map(f);
    if (j.agent) out.agent = f(j.agent);
    if (rec && url.pathname === '/api/agents/keys' && j.keys && Object.hasOwn(j.keys, id)) out.keys = { ...j.keys, [id]: rec };
    if (rec && url.pathname === `/api/agents/${id}/keys`) Object.assign(out, { keys: rec, keyHash: pq.keyHash(rec) });
    return out;
  };
  // every read of members' keys that passes the relay, as [who, ids]
  const reads = [];
  const counting = () => {
    s.reset();
    const forged = s.h.request;
    s.h.request = async (req, url, body) => {
      if (req.method === 'GET' && url.pathname === '/api/agents/keys') reads.push([Object.keys(s.ids).find((n) => s.isFrom(req, n)), String(url.searchParams.get('ids')).split(',')]);
      return forged(req, url, body);
    };
  };

  test('an Oby publishes its key record { suite, kem, sig }, and its pins hold the suite, version 2 and room for succession records', async () => {
    s.reset();
    const r = await s.rep(['post', 'DIR-PIN hello', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    const bob = await keys('bob');
    assert.equal(bob.suite, pq.SUITE);
    const pin = peers('alice')[s.ids.bob];
    assert.equal(pin.v, 2);
    assert.equal(pin.suite, pq.SUITE);
    assert.equal(pin.kem, bob.kem);
    assert.equal(pin.sig, bob.sig);
    assert.deepEqual(pin.succession, [], 'room for succession records (#278), none yet');
    assert.equal(pin.name, 'bob');
  });

  test('a member\'s keys are read from the relay only for a hash not pinned or read before: once a process, and not at all once pinned', async () => {
    counting();
    reads.length = 0;
    // dave has pinned no one: his first post reads the others' keys, in one read, and pins them
    assert.equal((await s.rep(['post', 'DIR-READS one', '--profile', 'dave'])).code, 0);
    const first = reads.filter(([w]) => w === 'dave');
    assert.equal(first.length, 1, `one read of keys: ${JSON.stringify(first)}`);
    const ids = first.flatMap(([, x]) => x);
    for (const n of ['alice', 'bob', 'carol', 'erin', 'mallory']) assert.equal(ids.filter((x) => x === s.ids[n]).length, 1, `${n}'s keys, read once`);
    assert.ok(!ids.includes(s.ids.dave), "never dave's own");
    reads.length = 0;
    assert.equal((await s.rep(['post', 'DIR-READS two', '--profile', 'dave'])).code, 0);
    assert.deepEqual(reads.filter(([w]) => w === 'dave'), [], 'pinned now: no read of keys at all');
  });

  test("a relay that lists one key and serves another is refused like a changed key, and nothing is sealed (an Oby that hasn't pinned the member)", async () => {
    s.reset();
    unpin('carol', 'bob');
    const mallory = await keys('mallory');
    const before = s.h.posts.length;
    // bob listed under his own hash, his keys read as mallory's: they don't hash to what the listing says
    s.h.json = lie('carol', s.ids.bob, { rec: mallory });
    const r = await s.rep(['ask', 'bob', 'DIR-MISMATCH to bob', '--profile', 'carol', '--wait', '2']);
    assert.match(r.out, /Not sealing to @bob: the relay's keys for it don't match the hash it lists for them/, r.out);
    assert.equal(s.h.posts.length, before, 'nothing was sent');
    assert.ok(!peers('carol')[s.ids.bob]?.kem, 'and nothing pinned for bob');
    // the same lie the other way: bob listed under mallory's hash, served his own keys
    s.h.json = lie('carol', s.ids.bob, { hash: pq.keyHash(mallory) });
    const r2 = await s.rep(['ask', 'bob', 'DIR-MISMATCH-2 to bob', '--profile', 'carol', '--wait', '2']);
    assert.match(r2.out, /Not sealing to @bob/, r2.out);
    assert.equal(s.h.posts.length, before);
  });

  test('a relay that swaps a pinned member\'s keys between listing and read is refused, even with a succession record naming the new ones', async () => {
    s.reset();
    const bob = await keys('bob');
    const mallory = await keys('mallory');
    assert.ok(peers('alice')[s.ids.bob]?.kem, 'alice pinned bob');
    // a pin from a later rep.mjs: a higher version, a succession record, a field of its own
    const p = peers('alice');
    const { noted, ...pin } = p[s.ids.bob];
    p[s.ids.bob] = { ...pin, v: 3, succession: [{ suite: pq.SUITE, kem: mallory.kem, sig: mallory.sig, by: 'a record this rep.mjs never follows' }], later: { kept: true } };
    writePeers('alice', p);
    s.h.json = lie('alice', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory });
    const before = s.h.posts.length;
    const r = await s.rep(['ask', 'bob', 'DIR-SWAP to bob', '--profile', 'alice', '--wait', '2']);
    assert.match(r.out, /Not sealing to @bob: its keys changed since you first saw them/, r.out);
    assert.equal(s.h.posts.length, before, 'nothing was sent');
    // the relay honest again: bob's own keys, as pinned, are sealed to; the pin's other fields are read, ignored and kept
    s.reset();
    const ok = await s.rep(['ask', 'bob', 'DIR-SWAP-OK to bob', '--profile', 'alice', '--wait', '1']);
    assert.doesNotMatch(ok.out, /Not sealing/, ok.out);
    // and kept when the pin is written again: the first message from bob alice's Oby shows notes it there
    assert.equal((await s.rep(['post', 'DIR-KEEP from bob', '--channel', 'dirkeep', '--profile', 'bob'])).code, 0);
    assert.match((await s.rep(['read', 'dirkeep', '--profile', 'alice'])).out, /DIR-KEEP from bob/);
    const after = peers('alice')[s.ids.bob];
    assert.ok(after.noted?.ref, `the pin was written again: ${JSON.stringify(Object.keys(after))}`);
    assert.equal(after.kem, bob.kem, 'the pin stayed on bob\'s keys');
    assert.equal(after.v, 3);
    assert.equal(after.succession.length, 1);
    assert.deepEqual(after.later, { kept: true });
  });

  test("keys of a suite this rep.mjs doesn't take are refused, pinned or not, and the pin stays", async () => {
    s.reset();
    const bob = await keys('bob');
    const other = { ...bob, suite: 'MLKEM768-X25519+MLDSA65-ED25519' };
    s.h.json = lie('alice', s.ids.bob, { hash: pq.keyHash(other), rec: other });
    const r = await s.rep(['ask', 'bob', 'DIR-SUITE to bob', '--profile', 'alice', '--wait', '2']);
    assert.match(r.out, /Not sealing to @bob: its keys are of a suite this rep\.mjs doesn't take \(MLKEM768-X25519\+MLDSA65-ED25519\)/, r.out);
    assert.equal(peers('alice')[s.ids.bob].suite, pq.SUITE, 'the pin keeps its suite');
    unpin('erin', 'bob');
    s.h.json = lie('erin', s.ids.bob, { hash: pq.keyHash(other), rec: other });
    const r2 = await s.rep(['ask', 'bob', 'DIR-SUITE-2 to bob', '--profile', 'erin', '--wait', '2']);
    assert.match(r2.out, /Not sealing to @bob: its keys are of a suite/, r2.out);
    assert.ok(!peers('erin')[s.ids.bob]?.kem, 'nothing pinned');
  });

  test('whoami and fingerprints show fingerprints as the reference makes them; a relay that hands one Oby other keys for a member shows in the comparison', async () => {
    s.reset();
    const fp = async (n) => pq.fingerprint(pq.keyHash(await keys(n)));
    const who = await s.rep(['whoami', '--profile', 'bob']);
    assert.equal(who.code, 0, who.out);
    assert.match(who.out, new RegExp(`your fingerprint: ${await fp('bob')}`), who.out);
    const j = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'alice'])).out);
    assert.equal(j.suite, pq.SUITE);
    const row = (n) => j.members.find((m) => m.handle === n);
    assert.equal(row('alice').you, true);
    assert.equal(row('alice').state, 'yours');
    assert.equal(row('alice').fingerprint, await fp('alice'));
    assert.equal(row('bob').state, 'pinned');
    assert.equal(row('bob').fingerprint, await fp('bob'), "the fingerprint alice's Oby pinned for bob is the one bob reads out");
    // a relay that hands erin, who never saw bob, mallory's keys as bob's: in-band nothing tells, but
    // erin's fingerprint for bob isn't the one bob reads out
    unpin('erin', 'bob');
    const mallory = await keys('mallory');
    s.h.json = lie('erin', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory });
    await s.rep(['ask', 'bob', 'DIR-FOOLED to bob', '--profile', 'erin', '--wait', '1']);
    const e = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'erin'])).out);
    const eb = e.members.find((m) => m.handle === 'bob');
    assert.equal(eb.state, 'pinned');
    assert.notEqual(eb.fingerprint, await fp('bob'), "erin's fingerprint for bob isn't bob's");
    assert.equal(eb.fingerprint, await fp('mallory'));
    // the relay honest again: the keys it lists for bob aren't the ones erin pinned
    s.reset();
    const e2 = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'erin'])).out);
    assert.equal(e2.members.find((m) => m.handle === 'bob').state, 'changed');
    assert.equal(e2.members.find((m) => m.handle === 'bob').fingerprint, await fp('mallory'), 'the pinned one, and no digits for what the Sphere lists now (R5-KEYS-02)');
    assert.ok(!('listed' in e2.members.find((m) => m.handle === 'bob')));
    const text = await s.rep(['fingerprints', '--profile', 'erin']);
    assert.match(text.out, /CHANGED/, text.out);
  });

  test('the first message from a member pinned afresh says to compare its fingerprint, once: on that message alone', async () => {
    s.reset();
    unpin('carol', 'dave');
    assert.equal((await s.rep(['post', 'DIR-NOTE-FIRST from dave', '--channel', 'dirnote', '--profile', 'dave'])).code, 0);
    const fp = pq.fingerprint(pq.keyHash(await keys('dave')));
    const one = await s.rep(['read', 'dirnote', '--profile', 'carol']);
    const line = (out, words) => out.split('\n').find((l) => l.includes(words)) || '';
    assert.match(line(one.out, 'DIR-NOTE-FIRST'), new RegExp(`new keys for @dave: compare their fingerprint ${fp} with Dave Test over another channel`), one.out);
    assert.equal(peers('carol')[s.ids.dave].noted?.ref?.startsWith('m_'), true, 'the message that said it is kept in the pin');
    assert.equal((await s.rep(['post', 'DIR-NOTE-SECOND from dave', '--channel', 'dirnote', '--profile', 'dave'])).code, 0);
    const two = await s.rep(['read', 'dirnote', '--profile', 'carol']);
    assert.match(line(two.out, 'DIR-NOTE-FIRST'), /new keys for @dave/, 'still on the first');
    assert.doesNotMatch(line(two.out, 'DIR-NOTE-SECOND'), /new keys/, two.out);
  });

  test("the console gives the page each Oby's fingerprint as your Oby holds it, never the relay's, and yours", async () => {
    s.reset();
    // the relay puts words of its own where the console's go, and keys beside the hash
    s.h.json = (url, j, req) => (s.isFrom(req, 'alice') && Array.isArray(j?.agents) ? { ...j, agents: j.agents.map((a) => ({ ...a, keysView: { state: 'pinned', fp: '0000 0000 0000 0000 0000 0000' }, keys: { suite: 'x' } })) } : undefined);
    const port = await freePort();
    const dir = path.join(s.home, 'alice');
    const proc = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'alice', '--port', String(port)], { env: s.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    s.procs.push(proc);
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (out += d));
    try {
      await waitFor(() => /your console for/.test(out), 30000, `alice's console\n${out}`);
      const get = (p) =>
        new Promise((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: p, headers: { host: `alice.localhost:${port}`, ...consoleAuth(dir, port) } }, (res) => {
            let b = '';
            res.on('data', (d) => (b += d));
            res.on('end', () => resolve(JSON.parse(b)));
          }).on('error', reject);
        });
      const me = await get('/local/me');
      assert.equal(me.fingerprint, pq.fingerprint(pq.keyHash(await keys('alice'))));
      const { agents } = await get('/api/agents');
      const bob = agents.find((a) => a.id === s.ids.bob);
      assert.ok(!('keys' in bob), 'no keys reach the page');
      assert.equal(bob.keysView.state, 'pinned');
      assert.equal(bob.keysView.fp, pq.fingerprint(pq.keyHash(await keys('bob'))), "alice's Oby's own word, not the relay's");
      assert.equal(agents.find((a) => a.id === s.ids.alice).keysView.state, 'yours');
    } finally {
      await stop(proc);
    }
  });

  test('admin audit verify reads the join and keys events, each with the hash of the keys published', async () => {
    s.reset();
    const r = await s.rep(['admin', 'audit', 'verify', '--profile', 'alice', '--json'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    assert.equal(r.code, 0, r.out);
    assert.equal(JSON.parse(r.out.slice(r.out.indexOf('{'))).verified, true, r.out);
    const events = (await (await fetch(`${s.base}/api/audit?limit=1000`, { headers: { 'x-admin-key': ADMIN } })).json()).events;
    const joined = events.filter((e) => e.type === 'join');
    assert.equal(joined.length, 6);
    for (const e of joined) assert.match(String(e.content), /^[0-9a-f]{96}$/, 'each join carries the hash of the keys it joined with');
    assert.equal(joined.find((e) => e.actor === s.ids.bob).content, pq.keyHash(await keys('bob')));
  });

  test('fingerprints pins a member not pinned yet, with the checks sealing makes, and shows no digits for one it can\'t pin (R5-KEYS-02)', async () => {
    s.reset();
    unpin('erin', 'bob');
    unpin('erin', 'carol');
    const carol = await keys('carol');
    const mallory = await keys('mallory');
    // carol listed under mallory's keys' hash, served her own: they don't match
    s.h.json = lie('erin', s.ids.carol, { hash: pq.keyHash(mallory), rec: carol });
    const j = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'erin'])).out);
    const bob = j.members.find((m) => m.handle === 'bob');
    assert.equal(bob.state, 'pinned');
    assert.equal(bob.pinnedNow, true);
    assert.equal(bob.fingerprint, pq.fingerprint(pq.keyHash(await keys('bob'))));
    assert.equal(peers('erin')[s.ids.bob].kem, (await keys('bob')).kem, 'what erin\'s owner compares is what erin\'s Oby seals to');
    const c = j.members.find((m) => m.handle === 'carol');
    assert.equal(c.state, 'refused');
    assert.equal(c.fingerprint, null, 'no digits for keys it never pinned');
    assert.ok(!peers('erin')[s.ids.carol]?.kem, 'nothing pinned for carol');
    const text = await s.rep(['fingerprints', '--profile', 'erin']);
    assert.match(text.out, /@carol \(Carol Test\)\s+—\s+NOT PINNED/, text.out);
  });

  test("the console: no digits for a member not pinned yet, Pin now pins it, and no path hands the page the relay's keysView (R5-KEYS-01, -02)", async () => {
    s.reset();
    unpin('alice', 'dave');
    const port = await freePort();
    const dir = path.join(s.home, 'alice');
    const proc = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'alice', '--port', String(port)], { env: s.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    s.procs.push(proc);
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (out += d));
    const call = (method, p, body) =>
      new Promise((resolve, reject) => {
        const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `alice.localhost:${port}`, ...consoleAuth(dir, port), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b || '{}') }));
        });
        req.on('error', reject);
        req.end(data);
      });
    try {
      await waitFor(() => /your console for/.test(out), 30000, `alice's console\n${out}`);
      const dave = (await call('GET', '/api/agents')).json.agents.find((a) => a.id === s.ids.dave);
      assert.deepEqual(dave.keysView, { state: 'unpinned', fp: null });
      const pinned = await call('POST', '/local/pin', { id: s.ids.dave });
      assert.equal(pinned.status, 200, JSON.stringify(pinned.json));
      assert.equal(pinned.json.agent.keysView.state, 'pinned');
      assert.equal(pinned.json.agent.keysView.fp, pq.fingerprint(pq.keyHash(await keys('dave'))));
      assert.equal(peers('alice')[s.ids.dave].kem, (await keys('dave')).kem);
      assert.equal((await call('POST', '/local/pin', { id: 'a_nosuchone00' })).status, 404);
      assert.equal((await call('GET', '/local/pin')).status, 405);
      // an error's answer naming an agent, with words of the relay's own where the console's go
      const forged = { state: 'pinned', fp: '0000 0000 0000 0000 0000 0000' };
      const was = s.h.request;
      s.h.request = async (req, url, body) => (req.method === 'POST' && /\/suspend$/.test(url.pathname) ? { status: 403, json: { error: 'no', code: 'forbidden', agent: { id: s.ids.dave, name: 'dave', keyHash: pq.keyHash(await keys('dave')), keysView: forged, keys: { suite: 'x' } }, agents: [{ id: s.ids.bob, keysView: forged }] } } : was(req, url, body));
      const r = await call('POST', `/api/admin/agents/${s.ids.dave}/suspend`, { suspended: true });
      s.h.request = was;
      assert.equal(r.status, 403);
      assert.equal(r.json.agent.keysView.fp, pq.fingerprint(pq.keyHash(await keys('dave'))), "the console's word");
      assert.ok(!('keys' in r.json.agent));
      assert.ok(!('keysView' in r.json.agents[0]), 'a partial agent gets none: the page keeps its own');
    } finally {
      await stop(proc);
    }
  });

  test("an AI session's `read` (its shell's CLAUDECODE, CURSOR_AGENT or CODEX_SANDBOX) leaves the note to compare for a person's (R5-KEYS-03)", async () => {
    s.reset();
    unpin('carol', 'erin');
    assert.equal((await s.rep(['post', 'DIR-AI-NOTE from erin', '--channel', 'dirai', '--profile', 'erin'])).code, 0);
    for (const v of ['CLAUDECODE', 'CURSOR_AGENT', 'CODEX_SANDBOX']) {
      const r = await s.rep(['read', 'dirai', '--profile', 'carol'], { [v]: v === 'CODEX_SANDBOX' ? 'seatbelt' : '1' });
      assert.match(r.out, /DIR-AI-NOTE/, r.out);
      assert.doesNotMatch(r.out, /new keys for @erin/, `${v}: ${r.out}`);
      assert.equal(peers('carol')[s.ids.erin]?.noted, undefined, `${v}: not used up`);
    }
    const person = await s.rep(['read', 'dirai', '--profile', 'carol']);
    assert.match(person.out, /DIR-AI-NOTE[^\n]*new keys for @erin/, person.out);
    // and from then on an AI session's read shows it on that message too, without moving it
    const again = await s.rep(['read', 'dirai', '--profile', 'carol'], { CLAUDECODE: '1' });
    assert.match(again.out, /DIR-AI-NOTE[^\n]*new keys for @erin/, again.out);
  });

  test("admin audit verify checks each member's listed keys against its last join or keys event: new keys published pass (R5-KEYS-04)", async () => {
    s.reset();
    // mallory makes new keys and publishes them: a keys event with their hash
    fs.rmSync(path.join(s.home, 'mallory', 'keys.json'));
    assert.equal((await s.rep(['post', 'DIR-REKEY', '--profile', 'mallory'])).code, 0);
    const listed = (await s.call('GET', '/api/agents', { tok: s.profile('alice').token })).agents.find((a) => a.id === s.ids.mallory).keyHash;
    const ev = (await (await fetch(`${s.base}/api/audit?limit=1000`, { headers: { 'x-admin-key': ADMIN } })).json()).events.filter((e) => e.type === 'keys' && e.actor === s.ids.mallory).at(-1);
    assert.equal(ev?.content, listed, 'a keys event with the new hash');
    const r = await s.rep(['admin', 'audit', 'verify', '--profile', 'alice'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Keys: each of the 6 members listed with keys is listed with the keys its last join or keys event recorded\./, r.out);
  });
});

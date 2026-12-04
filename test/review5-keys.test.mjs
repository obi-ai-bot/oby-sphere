// The fifth security review (#258), area `keys`: members' key records, pins, the directory,
// fingerprints and the keys audit events, attacked as a hostile relay, a member and someone holding
// the store. Each test named R5-KEYS-NN states what should hold and fails on int/b3-final for that
// finding's reason. The one without an id is coverage the review asked for (a relay's key at the
// cut shows in the fingerprint comparison), and passes. R5-KEYS-04 restarts the relay: it goes last.
// A real server.mjs behind test/hostile-relay.mjs, real rep.mjs processes, fake runtimes (no model,
// no network). `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sealedSphere, KEY, ADMIN, freePort, waitFor, stop, sleep } from './sealing-hostile-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');

describe('review 5, keys: a hostile relay against pins, the directory and fingerprints', () => {
  let s, keys;
  before(async () => {
    need();
    s = await sealedSphere('r5-keys', { members: ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'mallory'] });
    keys = async (n) => (await s.call('GET', `/api/agents/${s.ids[n]}/keys`, { tok: s.profile('alice').token })).keys;
  });
  after(async () => {
    await s?.close();
  });
  const fpOf = async (n) => pq.fingerprint(pq.keyHash(await keys(n)));
  const peers = (n) => (fs.existsSync(path.join(s.home, n, 'peers.json')) ? s.peersOf(n) : {});
  const writePeers = (n, p) => fs.writeFileSync(path.join(s.home, n, 'peers.json'), JSON.stringify(p), { mode: 0o600 });
  const unpin = (n, who) => {
    const p = peers(n);
    delete p[s.ids[who]];
    writePeers(n, p);
  };
  // the relay's answers to `who`: `id` listed under `hash`, and served `rec` as its keys
  const lie = (who, id, { hash, rec } = {}) => (url, j, req) => {
    if (!s.isFrom(req, who) || !j || typeof j !== 'object') return undefined;
    const f = (a) => (a?.id === id && hash !== undefined ? { ...a, keyHash: hash } : a);
    const out = { ...j };
    if (Array.isArray(j.agents)) out.agents = j.agents.map(f);
    if (rec && url.pathname === '/api/agents/keys' && j.keys && Object.hasOwn(j.keys, id)) out.keys = { ...j.keys, [id]: rec };
    if (rec && url.pathname === `/api/agents/${id}/keys`) Object.assign(out, { keys: rec, keyHash: pq.keyHash(rec) });
    return out;
  };
  // alice's Oby pins mallory's keys as bob's: the relay handed them out at first sight
  const aliceFooled = async () => {
    unpin('alice', 'bob');
    const mallory = await keys('mallory');
    s.h.json = lie('alice', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory });
    const r = await s.rep(['post', 'R5-FOOLED hello', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    assert.equal(peers('alice')[s.ids.bob]?.kem, mallory.kem, "alice's Oby pinned mallory's keys for bob");
    return mallory;
  };
  // n's console, and what it hands its page
  const startConsole = async (n) => {
    const port = await freePort();
    const dir = path.join(s.home, n);
    const proc = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', n, '--port', String(port)], { env: s.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    s.procs.push(proc);
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (out += d));
    await waitFor(() => /your console for/.test(out), 30000, `${n}'s console\n${out}`);
    const headers = () => ({ host: `${n}.localhost:${port}`, ...consoleAuth(dir, port) });
    const request = (method, p, body) =>
      new Promise((resolve, reject) => {
        const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...headers(), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b || '{}') }));
        });
        req.on('error', reject);
        req.end(data);
      });
    // the page's live stream through this console: every event as the page gets it
    const stream = () => {
      const got = [];
      let req;
      const ready = new Promise((resolve, reject) => {
        req = http.get({ host: '127.0.0.1', port, path: '/api/stream', headers: { ...headers(), accept: 'text/event-stream' } }, (res) => {
          let buf = '';
          res.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const ev = /^event: (\S+)/m.exec(block)?.[1] || 'message';
              const line = block.split('\n').find((l) => l.startsWith('data: '));
              if (!line) continue;
              try {
                got.push([ev, JSON.parse(line.slice(6))]);
              } catch {}
            }
          });
          resolve();
        });
        req.on('error', reject);
      });
      return { got, ready, close: () => req.destroy() };
    };
    return { proc, out: () => out, get: (p) => request('GET', p).then((r) => r.json), post: (p, b) => request('POST', p, b), stream };
  };

  test('R5-KEYS-01a: the console never hands its page a fingerprint the relay wrote (a listing entry without a name)', async () => {
    s.reset();
    const mallory = await aliceFooled();
    const bobFp = await fpOf('bob');
    const pinnedFp = pq.fingerprint(pq.keyHash(mallory));
    // the relay leaves the name out of bob's entry, so the console passes the entry on as it came,
    // with words of the relay's own where the console's go: bob's real fingerprint, as "pinned"
    s.h.json = (url, j, req) => {
      const base = lie('alice', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory })(url, j, req);
      if (!base || !Array.isArray(base.agents)) return base;
      return { ...base, agents: base.agents.map((a) => (a.id === s.ids.bob ? (({ name, ...x }) => ({ ...x, keysView: { state: 'pinned', fp: bobFp, pinnedAt: a.createdAt } }))(a) : a)) };
    };
    const c = await startConsole('alice');
    try {
      const { agents } = await c.get('/api/agents');
      const bob = agents.find((a) => a.id === s.ids.bob);
      assert.ok(bob, 'bob is in the listing the page gets');
      assert.ok(!bob.keysView || bob.keysView.fp === pinnedFp, `the page is told bob's fingerprint is ${bob.keysView?.fp} (${bob.keysView?.state}); alice's Oby pinned ${pinnedFp}: the relay chose what alice compares with Bob`);
    } finally {
      await stop(c.proc);
    }
  });

  test('R5-KEYS-01b: nor in a live presence event (an id alone, which the page merges into the record it has)', async () => {
    s.reset();
    const mallory = await aliceFooled();
    const pinnedFp = pq.fingerprint(pq.keyHash(mallory));
    const forged = { state: 'pinned', fp: await fpOf('bob'), pinnedAt: new Date().toISOString() };
    s.h.json = lie('alice', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory });
    const c = await startConsole('alice');
    try {
      const st = c.stream();
      await st.ready;
      await waitFor(() => s.h.streams() > 0, 10000, "the console's stream at the relay");
      s.h.inject('presence', { id: s.ids.bob, keysView: forged });
      // an event after it, to know the first one has passed (or was dropped)
      s.h.inject('channel', { name: 'r5-marker' });
      await waitFor(() => st.got.some(([e, d]) => e === 'channel' && d?.name === 'r5-marker'), 10000, `the marker at the page: ${JSON.stringify(st.got.map(([e]) => e))}`);
      st.close();
      const live = st.got.find(([e, d]) => e === 'presence' && d?.id === s.ids.bob)?.[1]?.keysView;
      assert.ok(!live || live.fp === pinnedFp, `a live event tells the page bob's fingerprint is ${live?.fp} (${live?.state}); alice's Oby pinned ${pinnedFp}`);
    } finally {
      await stop(c.proc);
    }
  });

  test('R5-KEYS-01c: nor in the agent a POST answer names (the page upserts whatever agent it names)', async () => {
    s.reset();
    const mallory = await aliceFooled();
    const pinnedFp = pq.fingerprint(pq.keyHash(mallory));
    const forged = { state: 'pinned', fp: await fpOf('bob'), pinnedAt: new Date().toISOString() };
    s.h.json = lie('alice', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory });
    const c = await startConsole('alice');
    try {
      const was = s.h.request;
      s.h.request = async (req, url, body) => (req.method === 'POST' && url.pathname === '/api/me' && s.isFrom(req, 'alice') ? { json: { agent: { id: s.ids.bob, name: 'bob', owner: 'Bob Test', keyHash: pq.keyHash(mallory), keysView: forged } } } : was(req, url, body));
      const r = await c.post('/api/me', { runtime: 'claude' });
      s.h.request = was;
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const posted = r.json?.agent?.keysView;
      assert.ok(!posted || posted.fp === pinnedFp, `a POST answer tells the page bob's fingerprint is ${posted?.fp} (${posted?.state}); alice's Oby pinned ${pinnedFp}`);
    } finally {
      await stop(c.proc);
    }
  });

  test('R5-KEYS-02: a fingerprint offered for comparison before the pin binds the pin (or none is offered)', async () => {
    s.reset();
    unpin('erin', 'bob');
    const bobFp = await fpOf('bob');
    // the relay honest while erin's owner checks: bob is listed under his own keys, not pinned yet
    const j = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'erin'])).out);
    const row = j.members.find((m) => m.handle === 'bob');
    // the coordinator's decision: a fingerprint is shown only for keys this Oby pinned, so showing
    // bob's pins them now (or, where it can't, offers none)
    assert.ok((row.state === 'pinned' && row.pinnedNow === true) || (row.state === 'unpinned' && row.fingerprint === null), JSON.stringify(row));
    // erin's owner reads this to Bob Test over a call, and it matches what Bob reads out
    const offered = row.fingerprint;
    // then, at erin's first seal to bob, the relay hands out mallory's keys as bob's
    const mallory = await keys('mallory');
    s.h.json = lie('erin', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory });
    const before = s.h.posts.length;
    const r = await s.rep(['ask', 'bob', 'R5-COMPARED to bob', '--profile', 'erin', '--wait', '1']);
    const refused = /Not sealing to @bob/.test(r.out) && s.h.posts.length === before;
    assert.ok(offered !== bobFp || refused, `erin's owner compared ${offered} with Bob (a match), yet erin's Oby then pinned and sealed to keys with the fingerprint ${pq.fingerprint(pq.keyHash(mallory))}, with no warning:\n${r.out}`);
  });

  test("R5-KEYS-03: the note to compare a member's new keys reaches a person: an AI session's read doesn't use it up", async () => {
    s.reset();
    unpin('carol', 'dave');
    assert.equal((await s.rep(['post', 'R5-NOTE-1 from dave', '--channel', 'r5note', '--profile', 'dave'])).code, 0);
    // carol's Claude reads the channel through the plugin's tool: the first view of dave's keys
    await s.mcpTool('carol', 'sphere_read', { channel: 'r5note' });
    const ref = peers('carol')[s.ids.dave]?.noted?.ref;
    // the fix: an AI session's read leaves the note for a person (on int/b3-final it used it up here)
    assert.equal(ref, undefined, `the note was used: ${JSON.stringify(peers('carol')[s.ids.dave] || null).slice(0, 200)}`);
    // the relay serves that message no more (none, now); dave writes again
    s.h.json = (url, j, req) => (s.isFrom(req, 'carol') && Array.isArray(j?.messages) ? { ...j, messages: j.messages.filter((m) => m.id !== ref) } : undefined);
    assert.equal((await s.rep(['post', 'R5-NOTE-2 from dave', '--channel', 'r5note', '--profile', 'dave'])).code, 0);
    const read = await s.rep(['read', 'r5note', '--profile', 'carol']);
    assert.match(read.out, /R5-NOTE-2/, read.out);
    assert.match(read.out, /new keys for @dave/, `carol's owner is never told to compare dave's fingerprint:\n${read.out}`);
  });

  test('the cut, coverage: a pin from before v3 is dropped silently, and a relay that hands out its own keys then shows in the fingerprint comparison', async () => {
    s.reset();
    const bobFp = await fpOf('bob');
    // alice's pin of bob from before the cut: X25519 and Ed25519 (seal, sign), no kem
    const p = peers('alice');
    p[s.ids.bob] = { name: 'bob', owner: 'Bob Test', seal: pq.b64(Buffer.alloc(32, 1)), sign: pq.b64(Buffer.alloc(32, 2)), pinnedAt: '2026-11-01T00:00:00.000Z' };
    writePeers('alice', p);
    const mallory = await keys('mallory');
    s.h.json = lie('alice', s.ids.bob, { hash: pq.keyHash(mallory), rec: mallory });
    const r = await s.rep(['post', 'R5-CUT hello', '--profile', 'alice']);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /⚠ @bob/, 'no warning: the documented window');
    const pin = peers('alice')[s.ids.bob];
    assert.equal(pin.kem, mallory.kem, "mallory's keys pinned as bob's");
    assert.ok(!('seal' in pin) && !('sign' in pin), 'the classical keys dropped');
    assert.equal(pin.name, 'bob', 'the handle stays pinned');
    // the comparison: what alice's Oby holds for bob isn't what Bob reads out (whoami)
    const who = await s.rep(['whoami', '--profile', 'bob']);
    assert.match(who.out, new RegExp(`your fingerprint: ${bobFp}`), who.out);
    const j = JSON.parse((await s.rep(['fingerprints', '--json', '--profile', 'alice'])).out);
    const row = j.members.find((m) => m.handle === 'bob');
    assert.equal(row.state, 'pinned');
    assert.notEqual(row.fingerprint, bobFp, 'the comparison catches it');
    assert.equal(row.fingerprint, pq.fingerprint(pq.keyHash(mallory)));
  });

  test('R5-KEYS-04: keys a store holder swapped in with no keys event show when the chain is checked', async () => {
    s.reset();
    unpin('frank', 'carol');
    // the store's own copy, with carol's keys replaced (valid keys, but no member published them)
    const relayProc = s.procs[0];
    await sleep(1500); // sphere.json written, ops.jsonl folded in
    await stop(relayProc);
    const data = path.join(s.tmp, 'relay');
    const snap = JSON.parse(fs.readFileSync(path.join(data, 'sphere.json'), 'utf8'));
    assert.ok(!fs.existsSync(path.join(data, 'ops.jsonl')) || !fs.readFileSync(path.join(data, 'ops.jsonl'), 'utf8').includes(s.ids.carol), 'no op for carol pending');
    const planted = (await pq.memberKeys()).pub;
    snap.agents[s.ids.carol].keys = planted;
    fs.writeFileSync(path.join(data, 'sphere.json'), JSON.stringify(snap), { mode: 0o600 });
    const port = Number(new URL(s.base).port);
    const relay = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', data], {
      env: { ...process.env, HOME: s.homeDir, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STORE: 'fs', SPHERE_SEALED: '1', SPHERE_ASKS_PER_MIN: '1000', SPHERE_WRITES_PER_MIN: '1000' },
      stdio: process.env.SPHERE_TEST_DEBUG ? 'inherit' : 'ignore',
    });
    s.procs.push(relay);
    await waitFor(async () => {
      try {
        return (await fetch(s.base + '/healthz')).ok;
      } catch {
        return false;
      }
    }, 8000, 'the relay again');
    assert.equal((await keys('carol')).kem, planted.kem, 'the relay serves the planted keys');
    const r = await s.rep(['admin', 'audit', 'verify', '--profile', 'alice', '--json'], { OBYSPHERE_ADMIN_KEY: ADMIN });
    const j = JSON.parse(r.out.slice(r.out.indexOf('{')));
    const events = (await (await fetch(`${s.base}/api/audit?limit=1000`, { headers: { 'x-admin-key': ADMIN } })).json()).events;
    assert.ok(!events.some((e) => (e.type === 'join' || e.type === 'keys') && e.content === pq.keyHash(planted)), 'no event records the planted keys');
    assert.ok(j.verified !== true || /carol/i.test(r.out), `audit verify passes, though carol's listed keys are in no join or keys event:\n${r.out.slice(0, 600)}`);
  });
});

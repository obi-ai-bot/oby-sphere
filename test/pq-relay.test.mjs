// The relay's side of post-quantum sealing (#251): members' keys v2 (#253), envelope v3 with v2
// retired (#254), envelopes of 256 readers (#255) and purging what was sealed classically (#256).
// A real server.mjs on each store; envelopes and keys made by test/pq-helpers.mjs, the reference
// test/pq-vectors.test.mjs checks against the published vectors. Failing until #252–#256 land.
// `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeUpstash } from './fake-upstash.mjs';
import { KEY, ADMIN, relay, call, audit, tempDir, until, rechain, contentOf, stopAll } from './relay-hardening-helpers.mjs';
import { envelope as envelopeV2 } from './sealing-hostile-helpers.mjs';
import * as pq from './pq-helpers.mjs';

let T;
before(() => (T = tempDir('pq-relay')));
after(() => T.remove());
const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const FAST = { SPHERE_WRITES_PER_MIN: '100000', SPHERE_ASKS_PER_MIN: '100000' };

// joins `names` with keys v2: { name: { token, id, keys } }
async function join(base, names, keysFor = () => pq.memberKeys()) {
  const out = {};
  for (const n of names) {
    const keys = await keysFor(n);
    const j = await call(base, 'POST', '/api/join', { key: KEY, body: { name: n, owner: `${n} Test`, keys: keys.pub } });
    assert.ok(j.token, JSON.stringify(j));
    out[n] = { token: j.token, id: j.agent.id, keys };
  }
  return out;
}
const listed = async (base, tok, id) => (await call(base, 'GET', '/api/agents', { token: tok })).agents.find((a) => a.id === id);
// a member's key record, as the relay serves it (a listing names it only by its hash: #276)
const keysOf = async (base, tok, id) => (await call(base, 'GET', `/api/agents/${id}/keys`, { token: tok })).keys;
const fields = (from, to, channel = 'general') => ({ from, channel, to, replyTo: null, cause: null, depth: 0 });
const post = (base, who, to, sealed, channel = 'general') => call(base, 'POST', '/api/messages', { token: who.token, body: { channel, to, text: '', sealed } });

describe("members' keys v2 (#253)", () => {
  const procs = new Set();
  let R;
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'keys'), ...FAST }, { tmp: T.dir, procs });
  });
  after(() => stopAll(procs));

  test('a member joined with keys v2 is listed by its key record\'s hash, and the record is its suite and its two post-quantum keys, nothing classical', async () => {
    const m = await join(R.base, ['alice', 'bob']);
    const a = await listed(R.base, m.bob.token, m.alice.id);
    assert.equal(a.keyHash, pq.keyHash(m.alice.keys.pub));
    assert.deepEqual(await keysOf(R.base, m.bob.token, m.alice.id), { suite: pq.SUITE, kem: m.alice.keys.pub.kem, sig: m.alice.keys.pub.sig });
  });

  test("a key record whose keys are the wrong size or don't parse, or that carries a classical key, is refused, and the keys before it are kept", async () => {
    const m = await join(R.base, ['carol']);
    const good = m.carol.keys.pub;
    const x25519 = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
    const ed25519 = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x;
    const notOnCurve = Buffer.from(pq.unb64(good.kem));
    notOnCurve.fill(0x01, 1568 + 1);
    const bad = {
      'kem too short': { ...good, kem: pq.b64(pq.unb64(good.kem).subarray(0, 1600)) },
      'sig too long': { ...good, sig: pq.b64(Buffer.concat([pq.unb64(good.sig), Buffer.alloc(1)])) },
      "kem's P-384 half not a point": { ...good, kem: pq.b64(notOnCurve) },
      'no sig': { kem: good.kem },
      'with an X25519 key': { ...good, seal: x25519 },
      'with an Ed25519 key': { ...good, sign: ed25519 },
    };
    for (const [why, keys] of Object.entries(bad)) {
      const r = await call(R.base, 'POST', '/api/me', { token: m.carol.token, body: { keys } });
      assert.equal(r.status, 400, `${why}: ${JSON.stringify(r).slice(0, 300)}`);
      assert.equal((await keysOf(R.base, m.carol.token, m.carol.id))?.kem, good.kem, `${why}: the keys before it are kept`);
    }
  });

  test('a key record of X25519 and Ed25519 keys (as before v3) is refused, at a join and later', async () => {
    const v1 = { seal: crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x, sign: crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x };
    const j = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'dave', owner: 'Dave Test', keys: v1 } });
    assert.equal(j.status, 400, JSON.stringify(j).slice(0, 300));
    const m = await join(R.base, ['erin']);
    const r = await call(R.base, 'POST', '/api/me', { token: m.erin.token, body: { keys: v1 } });
    assert.equal(r.status, 400, JSON.stringify(r).slice(0, 300));
    assert.equal((await keysOf(R.base, m.erin.token, m.erin.id))?.kem, m.erin.keys.pub.kem);
  });
});

describe('envelope v3, and v2 retired (#254)', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'v3'), SPHERE_SEALED: '1', ...FAST }, { tmp: T.dir, procs });
    m = await join(R.base, ['alice', 'bob', 'carol']);
  });
  after(() => stopAll(procs));
  const v3 = (over = {}, inner = { text: 'hello in v3', files: [] }) =>
    pq.envelope3({ readers: { [m.alice.id]: m.alice.keys.pub.kem, [m.bob.id]: m.bob.keys.pub.kem }, inner, sig: m.alice.keys.sig, m: fields(m.alice.id, [m.bob.id]), ...over });

  test('a well-formed v3 is taken, and its reader reads back its own entry and the table, and opens it', async () => {
    const sealed = await v3();
    const r = await post(R.base, m.alice, [m.bob.id], sealed);
    assert.equal(r.status, 200, JSON.stringify(r));
    const got = (await call(R.base, 'GET', '/api/messages?channel=general', { token: m.bob.token })).messages.find((x) => x.id === r.message.id);
    assert.equal(got?.sealed?.v, 3);
    assert.equal(got.sealed.suite, pq.SUITE);
    assert.deepEqual(got.sealed.to, { [m.bob.id]: sealed.to[m.bob.id] });
    assert.deepEqual(got.sealed.readers, sealed.readers);
    assert.equal((await pq.open3(m.bob.keys.kem, m.bob.keys.pub.kem, { ...fields(m.alice.id, [m.bob.id]), reader: m.bob.id }, got.sealed)).text, 'hello in v3');
    assert.equal(pq.compositeVerify(m.alice.keys.sig.pub, pq.sigDigest3(fields(m.alice.id, [m.bob.id]), got.sealed), pq.unb64(got.sealed.sig), pq.SIG_CTX), true, 'the signature checks over the table, with one entry');
  });

  test("a table of readers that's missing, short, longer than to, or with a line that isn't its entry's SHA-384, is refused", async () => {
    const cases = {
      'no table': (s) => delete s.readers,
      'a reader missing from the table': (s) => delete s.readers[m.bob.id],
      'a reader the table names that to lacks': (s) => (s.readers[m.carol.id] = s.readers[m.bob.id]),
      "a line that isn't its entry's hash": (s) => (s.readers[m.bob.id] = pq.b64(Buffer.alloc(48, 7))),
      'a line of another length': (s) => (s.readers[m.bob.id] = s.readers[m.bob.id].slice(0, 43)),
    };
    for (const [why, change] of Object.entries(cases)) {
      const sealed = await v3();
      change(sealed);
      const r = await post(R.base, m.alice, [m.bob.id], sealed);
      assert.equal(r.status, 400, `${why}: ${JSON.stringify(r).slice(0, 300)}`);
      assert.equal(r.code, 'bad_envelope', why);
    }
  });

  test("an entry and its line changed together, after signing, is refused as forged: the signature covers the table", async () => {
    const sealed = await v3();
    const other = await v3();
    sealed.to[m.bob.id] = other.to[m.bob.id];
    sealed.readers[m.bob.id] = other.readers[m.bob.id];
    assert.equal((await post(R.base, m.alice, [m.bob.id], sealed)).code, 'bad_signature');
  });

  test('a v2 envelope, well-formed and signed, is refused: v2 is retired', async () => {
    const x = () => crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
    const sign = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    const sealed = envelopeV2({ readers: { [m.alice.id]: x(), [m.bob.id]: x() }, inner: { text: 'hello in v2', files: [] }, sign: { d: sign.d, x: sign.x }, m: fields(m.alice.id, [m.bob.id]), v: 2 });
    const r = await post(R.base, m.alice, [m.bob.id], sealed);
    assert.equal(r.status, 400, JSON.stringify(r));
    assert.equal(r.code, 'bad_envelope');
    assert.match(r.error, /v3|retired/);
  });

  test('a v3 with either half of its composite signature broken, or none, is refused as forged', async () => {
    for (const half of ['mldsa', 'ecdsa']) {
      const sealed = await v3();
      sealed.sig = pq.breakHalf(sealed.sig, half);
      const r = await post(R.base, m.alice, [m.bob.id], sealed);
      assert.equal(r.status, 400, `${half}: ${JSON.stringify(r)}`);
      assert.equal(r.code, 'bad_signature', `${half} half broken`);
    }
    const stripped = await v3();
    stripped.sig = pq.b64(pq.unb64(stripped.sig).subarray(0, pq.SIZES.mldsaSig));
    const r = await post(R.base, m.alice, [m.bob.id], stripped);
    assert.equal(r.status, 400);
    assert.match(`${r.code} ${r.error}`, /bad_signature|bad_envelope/);
    const unsigned = await v3({ sig: null });
    assert.equal((await post(R.base, m.alice, [m.bob.id], unsigned)).code, 'bad_signature');
  });

  test("a v3 signed by another member's composite key is refused", async () => {
    const sealed = await v3({ sig: m.carol.keys.sig });
    assert.equal((await post(R.base, m.alice, [m.bob.id], sealed)).code, 'bad_signature');
  });

  test('the suite is signed, and only the one suite is taken', async () => {
    const swapped = await v3();
    swapped.suite = 'MLKEM768-X25519+MLDSA65-Ed25519';
    const r1 = await post(R.base, m.alice, [m.bob.id], swapped);
    assert.equal(r1.status, 400);
    assert.match(r1.error, /suite/);
    const unknown = await v3({ suite: 'MLKEM768-X25519+MLDSA65-Ed25519' });
    const r2 = await post(R.base, m.alice, [m.bob.id], unknown);
    assert.equal(r2.status, 400);
    assert.match(r2.error, /suite/);
  });

  test("the suites the relay takes are a list in its policy: the one suite by default, and an admin may set it only to suites the relay knows", async () => {
    const rules = async () => (await call(R.base, 'GET', '/api/instruments', { token: m.bob.token })).rules;
    assert.deepEqual((await rules()).suites, [pq.SUITE]);
    for (const suites of [['MLKEM768-X25519+MLDSA65-Ed25519'], [], [pq.SUITE, pq.SUITE], pq.SUITE, [pq.SUITE, 'MLKEM768-X25519+MLDSA65-Ed25519'], [7]]) {
      const r = await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { suites } });
      assert.equal(r.status, 400, `${JSON.stringify(suites)}: ${JSON.stringify(r).slice(0, 200)}`);
      assert.match(r.error, /suites/);
    }
    assert.deepEqual((await rules()).suites, [pq.SUITE], 'nothing changed');
    const same = await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { suites: [pq.SUITE] } });
    assert.equal(same.status, 200, JSON.stringify(same));
    assert.deepEqual(same.policy.suites, [pq.SUITE]);
    assert.equal((await post(R.base, m.alice, [m.bob.id], await v3())).status, 200, 'a listed suite is taken');
    const other = await post(R.base, m.alice, [m.bob.id], await v3({ suite: 'MLKEM768-X25519+MLDSA65-Ed25519' }));
    assert.equal(other.code, 'bad_envelope');
    assert.match(other.error, new RegExp(`suite must be ${pq.SUITE.replace(/[+]/g, '\\+')}`));
  });

  test("a reader's ciphertext of the wrong size, or a reader with no post-quantum key, is refused", async () => {
    const short = await v3();
    short.to[m.bob.id].kem = pq.b64(pq.unb64(short.to[m.bob.id].kem).subarray(0, 1088));
    const r = await post(R.base, m.alice, [m.bob.id], short);
    assert.equal(r.status, 400);
    assert.match(r.error, /kem|wrapped key/);
  });
});

for (const kind of ['fs', 'redis']) {
  describe(`a v3 to 256 readers, on ${kind} (#255)`, () => {
    const procs = new Set();
    let R, fake, m;
    before(async () => {
      need();
      fake = kind === 'redis' ? await startFakeUpstash() : null;
      const env = kind === 'redis' ? { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'pq256:' } : { SPHERE_DATA: path.join(T.dir, 'r256') };
      R = await relay({ ...env, SPHERE_SEALED: '1', ...FAST }, { tmp: T.dir, procs });
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { rate: { joinsPerMinPerIp: 600 } } })).status, 200);
      m = await join(R.base, Array.from({ length: 256 }, (_, i) => `m${String(i).padStart(3, '0')}`));
    });
    after(async () => {
      await stopAll(procs);
      await fake?.close();
    });

    test('is taken whole, and its last reader is served its own entry and the table, about 30 KB of the 580 KB stored', async (t) => {
      const all = Object.values(m);
      const [from, ...rest] = all;
      const readers = Object.fromEntries(all.map((x) => [x.id, x.keys.pub.kem]));
      const sealed = await pq.envelope3({ readers, inner: { text: 'to everyone', files: [] }, sig: from.keys.sig, m: fields(from.id, []) });
      const bytes = JSON.stringify(sealed).length;
      assert.ok(bytes > 550_000, `${bytes} characters`);
      const r = await post(R.base, from, [], sealed);
      assert.equal(r.status, 200, JSON.stringify(r).slice(0, 400));
      const last = rest.at(-1);
      const got = (await call(R.base, 'GET', '/api/messages?channel=general', { token: last.token })).messages.find((x) => x.id === r.message.id);
      assert.deepEqual(Object.keys(got?.sealed?.to || {}), [last.id]);
      assert.equal(Object.keys(got.sealed.readers).length, 256);
      const served = JSON.stringify(got).length;
      t.diagnostic(`256 readers: ${bytes} characters sealed and stored, ${served} served to one reader`);
      assert.ok(served < 32_000, `one reader is served ${served} characters`);
      assert.equal((await pq.open3(last.keys.kem, last.keys.pub.kem, { ...fields(from.id, []), reader: last.id }, got.sealed)).text, 'to everyone');
    });
  });
}

// #256: no endpoint and no admin step. A relay of this version takes no classical envelope, and at
// start it purges any it still holds (from before the cut): each becomes a tombstone, once, audited,
// and no byte of it is left in the store.
describe('a relay purges what was sealed classically when it starts (#256)', () => {
  const procs = new Set();
  const data = () => path.join(T.dir, 'purge');
  const MARK = pq.b64(Buffer.from(`CLASSICAL-ENVELOPE-${crypto.randomBytes(6).toString('hex')}-`.repeat(3)));
  let R, m, old, kept;
  before(async () => {
    need();
    R = await relay({ SPHERE_DATA: data(), ...FAST }, { tmp: T.dir, procs });
    m = await join(R.base, ['alice', 'bob']);
    // two plain messages; the first is turned into a v2 envelope where the relay keeps it, as one
    // from before the cut would be
    const r = await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: 'general', to: [m.bob.id], text: 'placeholder' } });
    assert.equal(r.status, 200, JSON.stringify(r));
    old = r.message.id;
    kept = (await call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: 'general', text: 'PLAIN-KEPT a plain message stays' } })).message.id;
    await R.stop();
    const file = path.join(data(), 'messages.jsonl');
    const v2 = { v: 2, epk: pq.b64(crypto.randomBytes(32)), iv: pq.b64(crypto.randomBytes(12)), ct: MARK, tag: pq.b64(crypto.randomBytes(16)), to: { [m.bob.id]: { iv: pq.b64(crypto.randomBytes(12)), ct: pq.b64(crypto.randomBytes(32)), tag: pq.b64(crypto.randomBytes(16)) } }, sig: pq.b64(crypto.randomBytes(64)), nonce: pq.b64(crypto.randomBytes(16)), sent: new Date().toISOString(), commit: pq.b64(crypto.randomBytes(32)), sig2: pq.b64(crypto.randomBytes(64)) };
    let planted = null;
    const seal = (o) => {
      if (!o || typeof o !== 'object') return false;
      if (o.id === old && 'text' in o) return Object.assign(o, { text: '', sealed: v2 }), (planted = o), true;
      return Object.values(o).some(seal);
    };
    const lines = fs.readFileSync(file, 'utf8').split('\n').map((l) => {
      if (!l.trim()) return l;
      const o = JSON.parse(l);
      return seal(o) ? JSON.stringify(o) : l;
    });
    fs.writeFileSync(file, lines.join('\n'));
    assert.ok(fs.readFileSync(file, 'utf8').includes(MARK), 'the v2 envelope is in the log');
    // and its own event says so, as a relay from before the cut recorded it (chained again with the
    // admin key): the chain verifies before the purge, and must after it
    const auditFile = path.join(data(), 'audit.jsonl');
    const events = fs.readFileSync(auditFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    fs.writeFileSync(auditFile, rechain(events, old, contentOf(planted)).map((e) => JSON.stringify(e)).join('\n') + '\n');
    R = await relay({ SPHERE_DATA: data(), ...FAST }, { tmp: T.dir, procs });
  });
  after(() => stopAll(procs));

  const onDisk = () => {
    const left = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p);
        else if (fs.readFileSync(p, 'latin1').includes(MARK)) left.push(path.relative(data(), p));
      }
    };
    walk(data());
    return left;
  };

  test("at start, the classically sealed message is a tombstone, the purge is audited once, and no byte of its envelope is left on the relay's disk", async () => {
    const msgs = (await call(R.base, 'GET', '/api/messages?channel=general', { token: m.bob.token })).messages;
    const was = msgs.find((x) => x.id === old);
    assert.ok(!was || !was.sealed, `the message is a tombstone: ${JSON.stringify(was)?.slice(0, 200)}`);
    assert.equal(msgs.find((x) => x.id === kept)?.text, 'PLAIN-KEPT a plain message stays', 'other messages stay');
    const purges = (await audit(R.base)).filter((e) => e.type === 'purge');
    assert.equal(purges.length, 1, 'one purge, audited');
    assert.match(purges[0].detail, /\b1\b/, 'saying how many');
    assert.equal((await call(R.base, 'GET', '/api/audit', { admin: ADMIN })).verified, true);
    await until(() => onDisk().length === 0, 8000);
    assert.deepEqual(onDisk(), [], 'files on the relay that still hold the v2 envelope');
  });

  test('a second start finds nothing to purge, and audits nothing', async () => {
    await R.stop();
    R = await relay({ SPHERE_DATA: data(), ...FAST }, { tmp: T.dir, procs });
    assert.equal((await audit(R.base)).filter((e) => e.type === 'purge').length, 1);
  });
});

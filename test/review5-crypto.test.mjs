// The fifth security review (#258), cryptography: what it found in v3's sealing and signing, each
// a test that fails until it's fixed. A real server.mjs behind test/hostile-relay.mjs, real rep.mjs
// processes, fake runtimes (no model, no network), and the reference in test/pq-helpers.mjs.
// `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sealedSphere, waitFor, sleep, ROOT } from './sealing-hostile-helpers.mjs';
import * as pq from './pq-helpers.mjs';

const need = () => assert.ok(pq.pqReady(), pq.PQ_SKIP || '');
const ML_KEM = 1568; // where a kem key's P-384 point starts
const ML_DSA = 2592; // where a sig key's P-384 point starts
const changed = (b64, f) => {
  const b = Buffer.from(pq.unb64(b64));
  f(b);
  return pq.b64(b);
};
// a key record of the right suite and sizes, spelt one way, whose keys don't parse
const offCurveKem = (rec) => ({ ...rec, kem: changed(rec.kem, (b) => (b[ML_KEM + 96] ^= 1)) });
const mlkemPastQ = (rec) => ({ ...rec, kem: changed(rec.kem, (b) => ((b[0] = 0xff), (b[1] |= 0x0f))) });
const offCurveSig = (rec) => ({ ...rec, sig: changed(rec.sig, (b) => (b[ML_DSA + 96] ^= 1)) });

describe("R5-CRYPTO-01: a representative parses a member's keys before it pins them", () => {
  let s;
  before(async () => {
    need();
    s = await sealedSphere('r5-crypto', { members: ['alice', 'bob', 'carol', 'dave', 'erin'] });
  });
  after(async () => {
    await s?.close();
  });
  // what the relay serves `who`: member `id` listed under the hash of `keys`, and `keys` served as its record
  const lieAbout = (who, id, keys) => {
    const h = pq.keyHash(keys);
    s.h.json = (url, j, req) => {
      if (!s.isFrom(req, who) || !j || typeof j !== 'object') return undefined;
      const f = (a) => (a?.id === id ? { ...a, keyHash: h } : a);
      const served = j.keys && typeof j.keys === 'object' ? (url.pathname === '/api/agents/keys' ? (Object.hasOwn(j.keys, id) ? { keys: { ...j.keys, [id]: keys } } : {}) : j.id === id ? { keys, keyHash: h } : {}) : {};
      return { ...j, ...(Array.isArray(j.agents) ? { agents: j.agents.map(f) } : {}), ...(j.agent ? { agent: f(j.agent) } : {}), ...served };
    };
    s.h.event = (ev, data) => (data?.id === id ? { ...data, keyHash: h } : undefined);
  };
  const pinOf = (who, id) => (fs.existsSync(path.join(s.home, who, 'peers.json')) ? (s.peersOf(who)[id] ?? null) : null);

  for (const [name, member, spoil] of [
    ["the kem key's P-384 point is off the curve", 'carol', offCurveKem],
    ["the kem key's ML-KEM-1024 half has a coefficient past q", 'dave', mlkemPastQ],
    ["the sig key's P-384 point is off the curve", 'erin', offCurveSig],
  ]) {
    test(`a key record a relay lists and serves, in which ${name}, is refused, not pinned`, async () => {
      s.reset();
      const real = (await s.call('GET', `/api/agents/${s.ids[member]}/keys`, { tok: s.profile('alice').token })).keys;
      const junk = spoil(real);
      assert.equal(pq.unb64(junk.kem).length, pq.SIZES.kem);
      assert.equal(pq.unb64(junk.sig).length, pq.SIZES.sig);
      assert.equal(pinOf('alice', s.ids[member])?.kem, undefined, `alice hasn't pinned ${member} yet`);
      lieAbout('alice', s.ids[member], junk);
      const r = await s.rep(['ask', member, `R5-CRYPTO-01 ${member}`, '--profile', 'alice', '--wait', '1']);
      const pin = pinOf('alice', s.ids[member]);
      assert.ok(pin?.kem !== junk.kem && pin?.sig !== junk.sig, `alice pinned keys that don't parse for ${member}:\n${r.out}`);
      assert.doesNotMatch(r.out, /not valid for specified curve|Invalid key data/, `OpenSSL's words, not the representative's:\n${r.out}`);
      // the relay lists the real keys again: alice seals to them (a record that doesn't parse left nothing behind)
      s.reset();
      const again = await s.rep(['ask', member, `R5-CRYPTO-01 ${member} again`, '--profile', 'alice', '--wait', '1']);
      assert.doesNotMatch(again.out, /Not sealing to/, again.out);
      assert.equal(pinOf('alice', s.ids[member])?.kem, real.kem, `${member} pinned with its real keys`);
    });
  }

  test("an ask from a member listed with a kem key that doesn't parse isn't run for an answer that can't be sealed", async () => {
    s.reset();
    s.withFakeBins('bob');
    s.settingsFor('bob', { alice: 'trust' });
    // bob first sees alice through a relay listing her real sig key beside a kem key off the curve:
    // her ask verifies under the sig key, and the answer can only be sealed to that kem key
    const real = (await s.call('GET', `/api/agents/${s.ids.alice}/keys`, { tok: s.profile('bob').token })).keys;
    lieAbout('bob', s.ids.alice, offCurveKem(real));
    const bob = await s.serve('bob');
    s.fake.control({ text: 'R5-ANSWER' });
    await s.rep(['ask', 'bob', 'R5-CRYPTO-01 alice asks bob', '--profile', 'alice', '--wait', '1']);
    await waitFor(() => /alice \(for Alice Test\) asks|alice's ask/.test(bob.out), 30000, `bob sees alice's ask\n${bob.out}`);
    await waitFor(() => s.runsWith('R5-CRYPTO-01 alice asks bob').length || /✗/.test(bob.out), 5000, 'bob decides').catch(() => null);
    await sleep(500);
    assert.equal(bob.proc.exitCode, null, `bob's representative stopped:\n${bob.out.slice(-1500)}`);
    assert.doesNotMatch(bob.out, /not valid for specified curve|Invalid key data/, `OpenSSL's words, not the representative's:\n${bob.out.slice(-1500)}`);
    assert.deepEqual(s.runsWith('R5-CRYPTO-01 alice asks bob'), [], `the ask ran, and its answer couldn't be sealed:\n${bob.out.slice(-1500)}`);
  });
});

describe('R5-CRYPTO-02: the reference refuses the keys rep.mjs and server.mjs refuse', () => {
  test("a composite key whose P-384 half isn't an uncompressed point verifies nothing", async () => {
    need();
    const k = await pq.sigKeys();
    const m = Buffer.from('r5-crypto-02');
    const sig = pq.compositeSign(k, m, pq.SIG_CTX);
    assert.equal(pq.compositeVerify(k.pub, m, sig, pq.SIG_CTX), true);
    for (const prefix of [0x00, 0x02, 0x06, 0x07]) {
      const pub = Buffer.from(k.pub);
      pub[ML_DSA] = prefix;
      assert.equal(pq.compositeVerify(pub, m, sig, pq.SIG_CTX), false, `prefix 0x0${prefix.toString(16)}: rep.mjs and server.mjs take only 0x04`);
    }
  });

  test("a kem key whose P-384 half is in the hybrid form isn't encapsulated to", async () => {
    need();
    const k = await pq.kemKeys();
    const ek = Buffer.from(k.pub);
    ek[ML_KEM] = 6 + (ek[ML_KEM + 96] & 1);
    await assert.rejects(pq.kemEncaps(ek), /not an MLKEM1024-P384 key/, 'rep.mjs refuses it: the reference must too');
  });
});

describe("R5-CRYPTO-03: the cross-check against Node's MLKEM1024-P384 reports and skips when Node's output changes", () => {
  test('test/pq-vectors.test.mjs on a Node whose hybrid changed: no failures, the cross-check skipped, the vector still checked', async () => {
    need();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-crypto-03-'));
    try {
      // Node's experimental hybrid, changed: every MLKEM1024-P384 key it exports is one bit off
      const shim = path.join(dir, 'node-hybrid-changed.mjs');
      fs.writeFileSync(
        shim,
        `const { subtle } = globalThis.crypto;
const exportKey = subtle.exportKey.bind(subtle);
subtle.exportKey = async (f, k) => {
  const j = await exportKey(f, k);
  if (k?.algorithm?.name !== 'MLKEM1024-P384' || !j?.pub) return j;
  const b = Buffer.from(j.pub, 'base64url');
  b[0] ^= 1;
  return { ...j, pub: b.toString('base64url') };
};
`,
      );
      const run = await new Promise((resolve) => {
        const { NODE_TEST_CONTEXT: _, ...env } = process.env;
        const c = spawn(process.execPath, ['--import', shim, '--test', '--test-reporter=tap', path.join(ROOT, 'test', 'pq-vectors.test.mjs')], { env: { ...env, TMPDIR: dir } });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (code) => resolve({ code, out }));
      });
      assert.match(run.out, /# skipped [1-9]/, `the cross-check skipped:\n${run.out.slice(-3000)}`);
      assert.match(run.out, /ok \d+ - MLKEM1024-P384: the key from the vector seed/, 'the vector still checked');
      assert.match(run.out, /# fail 0/, `a change in Node's experimental hybrid fails the suite:\n${run.out.slice(-3000)}`);
      assert.equal(run.code, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

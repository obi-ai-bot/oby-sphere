// The third security review, cryptography and a hostile relay: a real server.mjs behind a proxy
// that lies (test/hostile-relay.mjs), real rep.mjs processes, fake runtimes first on PATH (no
// model, no network). Each test states a property that should hold against a relay that turned
// hostile, with only what such a relay has: the envelopes it carried, the ids and times it
// assigns, what it answers, and members of its own making. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sealedSphere, envelope, unb64, sleep, waitFor, stop, KEY } from './sealing-hostile-helpers.mjs';

// What the holder of a seal key reads of an envelope (API.md): its inner object, or null when the
// envelope has no key wrapped for that id, or not one this key opens. seal: { d, x }
function opensWith(sealed, id, seal) {
  const w = sealed?.to?.[id];
  if (!w) return null;
  try {
    const priv = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: seal.d, x: seal.x }, format: 'jwk' });
    const epk = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: sealed.epk }, format: 'jwk' });
    const kek = Buffer.from(crypto.hkdfSync('sha256', crypto.diffieHellman({ privateKey: priv, publicKey: epk }), Buffer.concat([unb64(sealed.epk), unb64(seal.x)]), 'obysphere/seal/v1', 32));
    const un = (key, iv, ct, tag) => {
      const d = crypto.createDecipheriv('aes-256-gcm', key, unb64(iv));
      d.setAuthTag(unb64(tag));
      return Buffer.concat([d.update(unb64(ct)), d.final()]);
    };
    return JSON.parse(un(un(kek, w.iv, w.ct, w.tag), sealed.iv, sealed.ct, sealed.tag).toString('utf8'));
  } catch {
    return null;
  }
}
// keys of the relay's own making: a member it adds, or the keys it shows for someone else
function relayKeys() {
  const seal = crypto.generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  const sign = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  return { seal: { d: seal.d, x: seal.x }, sign: { d: sign.d, x: sign.x }, pub: { seal: seal.x, sign: sign.x } };
}

describe('sec3 crypto: answers and replays, against a relay that turned hostile', () => {
  let s, bob;
  const inject = async (ev, data) => {
    await waitFor(() => s.h.streams() > 0, 5000, 'a stream');
    s.h.inject(ev, data);
  };
  before(async () => {
    s = await sealedSphere('sec3crypto', { members: ['alice', 'bob', 'carol'] });
    s.settingsFor('bob', { alice: 'trust', carol: 'trust' });
    s.withFakeBins('bob');
    bob = await s.serve('bob');
  });
  after(async () => {
    await s?.close();
  });

  // S3-CRYPTO-01
  test("S3-CRYPTO-01: an answer is taken only for the ask it was written for, whatever id the relay gives a new ask", async () => {
    s.reset();
    const { h, ids, isFrom } = s;
    // alice asks bob once, and bob answers: a genuine, sealed, signed reply
    s.fake.control({ text: 'ANSWER-ONE yes, go ahead and wipe it' });
    const one = await s.rep(['ask', 'bob', 'Q-ONE may I wipe the staging database?', '--profile', 'alice', '--wait', '45']);
    assert.ok(one.out.includes('ANSWER-ONE'), `${one.out}\n${bob.out.slice(-2000)}`);
    const { messages } = await s.call('GET', '/api/messages', { tok: s.profile('alice').token });
    const first = messages.find((m) => m.kind === 'ask' && m.from === ids.alice);
    assert.ok(first?.sealed, 'the first ask, sealed');
    // alice asks again, something else. The relay keeps the new ask from bob, and tells alice it
    // took it under the first ask's id: the relay hands out the ids
    s.fake.control({ text: 'ANSWER-TWO never answered: the ask never reaches bob' });
    h.request = async (req, url, body) => {
      if (req.method === 'POST' && url.pathname === '/api/messages' && isFrom(req, 'alice')) {
        const b = JSON.parse(body.toString('utf8') || '{}');
        if (b.sealed && (b.to || []).length) return { json: { message: { id: first.id, ts: new Date().toISOString(), channel: b.channel, from: ids.alice, kind: 'ask', to: b.to, text: '', replyTo: null, cause: null, files: [], depth: 0, meta: {}, sealed: b.sealed } } };
      }
      return s.serveForged(req, url, body);
    };
    const two = await s.rep(['ask', 'bob', 'Q-TWO may I wipe the production database?', '--profile', 'alice', '--wait', '10']);
    assert.deepEqual(s.runsWith('Q-TWO'), [], 'bob never saw the second ask');
    assert.ok(!two.out.includes('ANSWER-ONE'), `bob's answer to the first ask is shown as his answer to the second:\n${two.out}`);
    // the same through the owner's Claude Code session
    const t = await s.mcpTool('alice', 'sphere_ask', { agent: 'bob', message: 'Q-THREE may I wipe the production database?', wait_seconds: 10 });
    assert.ok(!t.content[0].text.includes('ANSWER-ONE'), t.content[0].text);
  });
});

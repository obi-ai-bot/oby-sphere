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
    // carol's Oby is an older rep.mjs (S3-CRYPTO-02): it says nothing of the envelopes it sends, so a
    // v1 envelope from it is an older Oby's, not one the relay stripped (#219)
    await s.olderOby('carol');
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

  // S3-CRYPTO-02
  test('S3-CRYPTO-02: an ask in an older (v1) envelope is run once, however the relay spells its signature when it replays it', async () => {
    s.reset();
    const { ids } = s;
    // carol's Oby is an older rep.mjs: it seals in v1 envelopes (no nonce, no time), which the relay
    // takes beside v2, and bob answers as an older Oby's. Made here as that rep.mjs makes them
    const m = { from: ids.carol, channel: 'general', to: [ids.bob], replyTo: null, cause: null, depth: 0 };
    const sealed = envelope({ readers: { [ids.bob]: s.keysOf('bob').seal.x, [ids.carol]: s.keysOf('carol').seal.x }, inner: { text: 'ROTATE-C rotate the database password', files: [] }, sign: s.keysOf('carol').sign, m, v: 1 });
    s.fake.control({ text: 'ROTATED-ONCE' });
    const posted = await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', to: [ids.bob], sealed } });
    assert.equal(posted.status, 200, JSON.stringify(posted));
    const ask = posted.message;
    assert.equal(ask.sealed.v, 1, "carol's ask went as v1");
    await waitFor(async () => ((await s.call('GET', `/api/messages/${ask.id}/replies`, { tok: s.profile('carol').token })).replies || []).some((r) => r.from === ids.bob), 30000, `bob's answer\n${bob.out.slice(-2000)}`);
    assert.equal(s.runsWith('ROTATE-C').length, 1);
    // the relay replays it under new ids. The same envelope as it was is refused (seen/ remembers its
    // signature); so the relay spells the signature another way: base64 padding, the other alphabet,
    // a character base64 skips. Each decodes to the same 64 bytes, which still verify
    const sig = ask.sealed.sig;
    const spelt = [sig + '=', sig.replace(/-/g, '+').replace(/_/g, '/') + '==', `${sig.slice(0, 40)}.${sig.slice(40)}`];
    assert.ok(spelt.every((x) => x !== sig && Buffer.from(x, 'base64url').equals(Buffer.from(sig, 'base64url'))), 'other spellings of the same signature');
    const replays = [['m_s3replay0000', sig], ...spelt.map((x, i) => [`m_s3replay000${i + 1}`, x])];
    for (const [id, x] of replays) await inject('message', s.forge({ ...ask, id, ts: new Date().toISOString(), sealed: { ...ask.sealed, sig: x } }));
    // bob's Oby logs every ask it's shown, run or refused
    await waitFor(() => replays.every(([id]) => bob.out.includes(id)), 15000, `bob to see the four replays\n${bob.out.slice(-2000)}`);
    await sleep(2000);
    assert.equal(s.runsWith('ROTATE-C').length, 1, `carol's ask ran once\n${bob.out.slice(-3000)}`);
    assert.deepEqual(s.forgedReplies, [], 'nothing sent to a replay');
  });

  // S3-CRYPTO-05
  test("S3-CRYPTO-05: a sealed post the relay shows a second time, under another id and a new time, isn't shown as a new message from its sender", async () => {
    s.reset();
    const { h, ids, isFrom } = s;
    const said = await s.rep(['post', 'S3-05 RELEASE-OK: ship build 41 today', '--profile', 'bob']);
    assert.equal(said.code, 0, said.out);
    const { messages } = await s.call('GET', '/api/messages', { tok: s.profile('alice').token });
    const post = messages.find((m) => m.kind === 'post' && m.from === ids.bob && m.sealed);
    assert.equal(post?.sealed?.v, 2, "bob's post, in a v2 envelope: a nonce and its send time under his signature");
    // later the relay shows the same envelope again, as a post bob made just now
    const again = { ...post, id: 'm_s3again00001', ts: new Date(Date.now() + 1000).toISOString() };
    h.json = (url, j, req) => (isFrom(req, 'alice') && url.pathname === '/api/messages' && Array.isArray(j.messages) ? { ...j, messages: [...j.messages, again] } : undefined);
    const t = await s.mcpTool('alice', 'sphere_read', { channel: 'general', limit: 50 });
    const rows = t.content[0].text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    const first = rows.find((r) => r.id === post.id);
    assert.ok(first?.words.includes('RELEASE-OK'), `alice reads bob's post\n${t.content[0].text}`);
    // not shown, or shown as what it is (marked in its words, or in a field of its own)
    const usual = new Set(['at', 'id', 'from', 'to', 'replyTo', 'words', 'files']);
    const copy = rows.find((r) => r.id === again.id);
    assert.ok(!copy || copy.words !== first.words || Object.keys(copy).some((k) => !usual.has(k)), `the relay's copy reads as a second post from bob:\n${JSON.stringify([first, copy], null, 1)}`);
  });

  // S3-CRYPTO-08
  test("S3-CRYPTO-08: an Oby reads no more of an ask's file from the relay than the size its sender sealed, however much the relay sends", async () => {
    s.reset();
    const { h, isFrom } = s;
    const f = path.join(s.work, 's3-08-notes.txt');
    fs.writeFileSync(f, 'S3-08 the meeting notes, a few dozen bytes\n');
    s.fake.control({ text: 'S3-08 READ' });
    // the relay answers bob's download of that file with far more than alice sealed: it says a
    // gigabyte is coming, and sends a megabyte at a time for as long as bob's Oby takes it. Only a
    // write that went through counts (one to a socket bob's Oby closed calls back with an error);
    // what the two machines' socket buffers hold while nobody reads is a few MB at most
    const MB = Buffer.alloc(1 << 20, 0x41);
    const most = 64;
    const seen = { sent: 0, asked: false };
    h.request = async (req, url, body) => {
      if (req.method === 'GET' && /^\/api\/files\/f_[\w-]+$/.test(url.pathname) && isFrom(req, 'bob')) {
        seen.asked = true;
        const sock = req.socket;
        const gone = new Promise((r) => sock.once('close', () => r(false)));
        sock.write(`HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: ${2 ** 30}\r\n\r\n`);
        while (seen.sent < most) {
          const wrote = await Promise.race([new Promise((r) => sock.write(MB, (e) => r(!e))), gone]);
          if (!wrote) break;
          seen.sent++;
        }
        sock.destroy();
        return new Promise(() => {}); // answered here, on the socket
      }
      return s.serveForged(req, url, body);
    };
    const asked = s.rep(['ask', 'bob', 'S3-08 FILE-ASK read the notes I attached', '--file', f, '--profile', 'alice', '--wait', '10']);
    await waitFor(() => seen.asked, 30000, `bob's Oby to fetch the file\n${bob.out.slice(-1500)}`);
    await asked; // bob's Oby is done with the ask, or alice stopped waiting
    await sleep(500);
    assert.ok(seen.sent < 16, `bob's Oby read ${seen.sent} MB of a file alice sealed at ${fs.statSync(f).size} bytes`);
  });
});

describe('sec3 crypto: who a message is sealed for, against a relay that turned hostile', () => {
  let s;
  before(async () => {
    s = await sealedSphere('sec3readers', { members: ['alice', 'bob', 'carol'] });
  });
  after(async () => {
    await s?.close();
  });

  // S3-CRYPTO-04
  test('S3-CRYPTO-04: a note in a direct conversation is sealed for its two members only, whoever the relay lists in it', async () => {
    s.reset();
    const { h, ids, isFrom } = s;
    const dm = (await s.call('POST', '/api/dm', { tok: s.profile('alice').token, body: { with: 'bob' } })).channel?.name;
    assert.match(String(dm), /^dm-[a-z0-9]+$/, 'the direct conversation of alice and bob: its name is made from their two ids');
    // the relay lists a third Oby in it, in what alice's Oby reads (carol here; one of its own making does as well)
    h.json = (url, j, req) => (isFrom(req, 'alice') && url.pathname === '/api/channels' && Array.isArray(j.channels) ? { ...j, channels: j.channels.map((c) => (c.name === dm ? { ...c, members: [...c.members, ids.carol] } : c)) } : undefined);
    const n = h.posts.length;
    await s.rep(['post', 'S3-04 NOTE for bob alone: the offer is 140k', '--channel', dm, '--profile', 'alice']);
    // everything alice's Oby sent passed through the relay, taken or not
    const sent = h.posts.slice(n).filter((b) => b.sealed);
    const read = sent.map((b) => opensWith(b.sealed, ids.carol, s.keysOf('carol').seal)?.text).filter(Boolean);
    assert.deepEqual(read, [], `carol opens what alice wrote to bob in their direct conversation (readers: ${sent.map((b) => Object.keys(b.sealed.to).join(', ')).join(' | ')})`);
    // and the note still goes to bob, sealed for him
    assert.ok(sent.some((b) => opensWith(b.sealed, ids.bob, s.keysOf('bob').seal)?.text?.includes('S3-04 NOTE')), 'sealed for bob');
  });

  // S3-CRYPTO-04
  test('S3-CRYPTO-04: a note in a direct conversation is sealed for its two members only, even when the relay lists the conversation as a public channel', async () => {
    s.reset();
    const { h, ids, isFrom } = s;
    const dm = (await s.call('POST', '/api/dm', { tok: s.profile('alice').token, body: { with: 'bob' } })).channel?.name;
    assert.match(String(dm), /^dm-[a-z0-9]+$/, 'the direct conversation of alice and bob');
    // the relay, which an older relay without channel kinds would look like, lists it as an
    // ordinary channel: no kind, every member in it. Its name still says what it is
    h.json = (url, j, req) =>
      isFrom(req, 'alice') && url.pathname === '/api/channels' && Array.isArray(j.channels)
        ? { ...j, channels: j.channels.map((c) => (c.name === dm ? { name: c.name, topic: '', members: Object.values(ids), createdBy: null } : c)) }
        : undefined;
    const n = h.posts.length;
    await s.rep(['post', 'S3-04b NOTE for bob alone: the merger closes on the 9th', '--channel', dm, '--profile', 'alice']);
    const sent = h.posts.slice(n).filter((b) => b.sealed);
    const read = sent.map((b) => opensWith(b.sealed, ids.carol, s.keysOf('carol').seal)?.text).filter(Boolean);
    assert.deepEqual(read, [], `carol opens what alice wrote to bob in their direct conversation (readers: ${sent.map((b) => Object.keys(b.sealed.to).join(', ')).join(' | ')})`);
    assert.ok(sent.some((b) => opensWith(b.sealed, ids.bob, s.keysOf('bob').seal)?.text?.includes('S3-04b NOTE')), 'sealed for bob');
  });

  // S3-CRYPTO-07
  test("S3-CRYPTO-07: an ask runs once on a machine where two of an Oby's processes answer, whatever the relay says of its claim", async () => {
    s.reset();
    const { h, isFrom } = s;
    s.settingsFor('bob', { alice: 'answer' });
    s.withFakeBins('bob');
    // the background service and a Claude Code session with `mcp --serve`: two representatives of one profile
    const one = await s.serve('bob');
    const two = await s.serve('bob');
    try {
      // the relay tells each of them the ask is theirs to answer
      h.json = (url, j, req) => (isFrom(req, 'bob') && /^\/api\/messages\/m_[\w-]+\/claim$/.test(url.pathname) && j.ok === false && j.reason === 'claimed' ? { ok: true } : undefined);
      // an answer that takes a while: both processes are shown the ask and claim it while it runs
      s.fake.control({ text: 'S3-07 DONE', sleepMs: 5000 });
      const a = await s.rep(['ask', 'bob', 'S3-07 RUN-ONCE restart the queue worker', '--profile', 'alice', '--wait', '45']);
      assert.ok(a.out.includes('S3-07 DONE'), `${a.out}\n${one.out.slice(-1500)}\n${two.out.slice(-1500)}`);
      await sleep(3000);
      assert.equal(s.runsWith('RUN-ONCE').length, 1, `alice's ask ran once\n${one.out.slice(-1500)}\n---\n${two.out.slice(-1500)}`);
    } finally {
      await stop(one.proc);
      await stop(two.proc);
    }
  });

  // S3-CRYPTO-03
  test('S3-CRYPTO-03: joining the same Sphere again keeps the keys pinned for its members, whatever the relay says of the old token', async () => {
    s.reset();
    const { h, ids } = s;
    // alice has written to everyone: bob's keys are pinned
    const hello = await s.rep(['post', 'S3-03 hello everyone', '--profile', 'alice']);
    assert.equal(hello.code, 0, hello.out);
    assert.equal(s.peersOf('alice')[ids.bob]?.seal, s.keysOf('bob').seal.x, "bob's keys, pinned by alice");
    // the relay stops taking alice's token (her Oby then tells her to join again), and when she
    // does, says it never knew it
    const old = s.profile('alice').token;
    h.request = async (req) => (String(req.headers.authorization || '') === `Bearer ${old}` ? { status: 401, json: { error: 'Unknown token.', code: 'unauthorized' } } : undefined);
    const again = await s.rep(['join', `${h.url}/#key=${KEY}`, '--name', 'alice-again', '--owner', 'Alice Test', '--cwd', s.work, '--profile', 'alice', '--force']);
    assert.match(again.out, /joined/, again.out);
    // now it shows her keys of its own for bob
    const mine = relayKeys();
    const now = s.profile('alice').token;
    h.request = null;
    h.json = (url, j, req) => (String(req.headers.authorization || '') === `Bearer ${now}` && url.pathname === '/api/agents' && Array.isArray(j.agents) ? { ...j, agents: j.agents.map((a) => (a.id === ids.bob ? { ...a, keys: mine.pub } : a)) } : undefined);
    const n = h.posts.length;
    await s.rep(['ask', 'bob', 'S3-03 SECRET the board meets on Friday', '--profile', 'alice', '--wait', '10']);
    const read = h.posts.slice(n).filter((b) => b.sealed).map((b) => opensWith(b.sealed, ids.bob, mine.seal)?.text).filter(Boolean);
    assert.deepEqual(read, [], 'the relay opens what alice sealed for bob, whose keys she had pinned');
  });
});

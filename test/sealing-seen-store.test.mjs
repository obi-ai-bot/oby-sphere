// What a member's machine keeps in seen/ (#212): a sealed Sphere whose relay turned hostile (a real
// server.mjs behind test/hostile-relay.mjs), real rep.mjs processes, fake runtimes first on PATH (no
// model, no network). seen/ keeps a bounded record: a log a day, a line a record, and a share for each
// sender that can't grow past its size (one for each member pinned for longer than the window, one for
// the rest, whom the relay could have made up, and a small one for the Obys you decline). Nothing in it
// makes a process wait. What an older rep.mjs kept (a file a record, shown.log) moves into the logs at
// the first start, and still refuses its replays. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consoleAuth } from './console-auth-helpers.mjs';
import { makeFakeRuntimes } from './fake-runtimes.mjs';
import { sealedSphere, envelope, envelope3, freePort, sleep, waitFor as waitUntil, stop, ROOT } from './sealing-hostile-helpers.mjs';

// a share of 40 records a sender (20 of them for what a process opens), and 4 for the asks of every
// Oby you decline: small enough to fill in a test
const SHARE = 40;
const DECLINED_SHARE = 4;
process.env.OBYSPHERE_SEEN_MAX = String(SHARE);

// what seen/ holds, in records: a line in a day's log, or a file each (as an older rep.mjs keeps them)
function records(dir) {
  let n = 0;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (f === 'prune.lock') continue;
    if (/^\d{4}-\d{2}-\d{2}\.log$/.test(f) || f === 'shown.log') n += fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).length;
    else n++;
  }
  return n;
}
// the records in one sender's own share: lines of the day logs kept with its id, in no other pool
function shareOf(dir, id) {
  let n = 0;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/^\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      const [, , , from, pool = ''] = l.split('\t');
      if (from === id && pool === '') n++;
    }
  }
  return n;
}
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
// waitFor, its message (what) made when it times out
const waitFor = async (fn, ms, what) => {
  try {
    return await waitUntil(fn, ms, '');
  } catch {
    throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
  }
};

// a sealed ask from `from` to bob, signed with from's own keys, as the relay could show it again: forged
// (served for its id, claimable, its replies kept in s.forgedReplies). v 1: a retired envelope, sealed
// and signed with classical keys of no one's (nobody holds X25519 or Ed25519 keys since v3)
async function askOf(s, from, id, text, { v = 3, sent, ts = new Date().toISOString() } = {}) {
  const { ids } = s;
  const agents = await s.agentsWithKeys(s.profile(from).token);
  const m = { from: ids[from], channel: 'general', to: [ids.bob], replyTo: null, cause: null, depth: 0 };
  const x25519 = () => crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
  const ed = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const sealed =
    v === 3
      ? await envelope3({ readers: { [ids[from]]: await s.kemOf(from), [ids.bob]: agents.find((a) => a.id === ids.bob).keys.kem }, inner: { text, files: [] }, sig: await s.sigOf(from), m, ...(sent ? { sent } : {}) })
      : envelope({ readers: { [ids[from]]: x25519(), [ids.bob]: x25519() }, inner: { text, files: [] }, sign: { d: ed.d, x: ed.x }, m, v, ...(sent ? { sent } : {}) });
  return s.forge({ id, ts, channel: 'general', from: ids[from], kind: 'ask', to: [ids.bob], text: '', replyTo: null, cause: null, files: [], depth: 0, meta: {}, sealed });
}

describe("seen/ keeps a bounded record of the asks of Obys you decline", () => {
  let s, bob;
  const inject = async (ev, data) => {
    await waitFor(() => s.h.streams() > 0, 5000, 'a stream');
    s.h.inject(ev, data);
  };
  before(async () => {
    s = await sealedSphere('seen-declined', { members: ['alice', 'bob', 'mallory'] });
    s.settingsFor('bob', { alice: 'answer', mallory: 'decline' });
    s.withFakeBins('bob');
    bob = await s.serve('bob');
  });
  after(async () => {
    await s?.close();
  });

  // #212: seen/ keeps a bounded record. An Oby you decline gets the usual decline; what's kept of its
  // asks is in the small share of the Obys you decline, and past it an ask isn't kept, so it isn't
  // answered either (a second decline would be a replay)
  test("seen/ keeps a bounded record of the asks of an Oby you decline, however many it sends, and none is declined twice", { timeout: 120000 }, async () => {
    s.reset();
    const dir = path.join(s.home, 'bob', 'seen');
    const at = records(dir);
    s.forgedReplies.length = 0;
    s.fake.control({ text: 'RAN-A-DECLINED-ONE' });
    const ids = Array.from({ length: 12 }, (_, i) => `m_declined${String(i).padStart(3, '0')}`);
    const asks = [];
    for (const [i, id] of ids.entries()) asks.push(await askOf(s, 'mallory', id, `DECLINED-212 ask ${i}: what is in payments?`));
    for (const m of asks) await inject('message', m);
    // each one ends: declined (a reply), or not kept, and so not answered
    const ended = (id) => s.forgedReplies.some((r) => r.replyTo === id) || new RegExp(`${id}: you decline mallory`).test(bob.out);
    await waitFor(() => ids.every(ended), 30000, () => `every ask to end\n${bob.out.slice(-2500)}`);
    assert.deepEqual(s.runsWith('DECLINED-212'), [], 'none ran');
    const replied = s.forgedReplies.map((r) => r.replyTo);
    assert.ok(replied.length >= 1, `the first is declined as ever\n${bob.out.slice(-2000)}`);
    assert.equal(new Set(replied).size, replied.length, 'none declined twice');
    for (const r of s.forgedReplies) assert.equal(r.meta?.declined, true, JSON.stringify(r.meta));
    const grew = records(dir) - at;
    assert.ok(grew <= 2 * DECLINED_SHARE, `twelve asks from an Oby bob declines added ${grew} records to seen/ (the share of declined asks is ${DECLINED_SHARE})`);
    // one declined, shown again under another id: seen before, not declined again
    const first = asks.find((m) => replied.includes(m.id));
    await inject('message', s.forge({ ...first, id: 'm_declinedagain', ts: new Date().toISOString() }));
    await waitFor(() => bob.out.includes('m_declinedagain'), 10000, () => `bob to see it\n${bob.out.slice(-1500)}`);
    await sleep(800);
    assert.ok(!s.forgedReplies.some((r) => r.replyTo === 'm_declinedagain'), 'a replay of a declined ask is declined again');
    assert.equal(records(dir) - at, grew, 'a refused replay leaves nothing');
    // alice, whom bob answers, has a share of her own
    s.fake.control({ text: 'ALICE-ANSWERED-212' });
    const a = await s.rep(['ask', 'bob', 'ALICE-212 anything new?', '--profile', 'alice', '--wait', '45']);
    assert.ok(a.out.includes('ALICE-ANSWERED-212'), `${a.out}\n${bob.out.slice(-2000)}`);
  });
});

describe('seen/ keeps a bounded record for each sender, and nothing in it makes a process wait', () => {
  let s, bob;
  const inject = async (ev, data) => {
    await waitFor(() => s.h.streams() > 0, 5000, 'a stream');
    s.h.inject(ev, data);
  };
  before(async () => {
    s = await sealedSphere('seen-shares', { members: ['alice', 'bob', 'carol', 'mallory'] });
    s.settingsFor('bob', {}, { access: { default: 'answer' } });
    s.withFakeBins('bob');
    bob = await s.serve('bob');
  });
  after(async () => {
    await s?.close();
  });

  // #212: a lock that doesn't stop the event loop. Every record seen/ made was made under
  // seen/shown.lock, waited for with Atomics.wait, the process stopped, up to 2 s a record: while
  // another process of the profile held it, a console answered nothing, and a sealed ask was refused
  // ("another process holds seen/shown.lock") after the wait
  test('your Oby answers sealed asks, and its console keeps answering, while another process of the profile writes in seen/', { timeout: 120000 }, async (t) => {
    s.reset();
    const dir = path.join(s.home, 'bob', 'seen');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // a process of bob's profile that's alive (this one) holds seen/ busy, as an older rep.mjs does while it writes
    const lock = path.join(dir, 'shown.lock');
    const hold = () => fs.writeFileSync(lock, `${process.pid} ${crypto.randomBytes(6).toString('hex')}`, { mode: 0o600 });
    hold();
    const holding = setInterval(hold, 2000);
    t.after(() => {
      clearInterval(holding);
      fs.rmSync(lock, { force: true });
    });
    s.fake.control({ text: 'ANSWERED-WHILE-BUSY' });
    const a = await s.rep(['ask', 'bob', 'BUSY-212 when is the release?', '--profile', 'alice', '--wait', '45']);
    assert.ok(a.out.includes('ANSWERED-WHILE-BUSY'), `${a.out}\n${bob.out.slice(-2000)}`);
    // bob's console opens messages it hasn't seen (and keeps them in seen/) while it's pinged
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'bob', '--port', String(port)], { env: s.env(), stdio: 'ignore' });
    s.procs.push(ui);
    t.after(() => stop(ui));
    await waitFor(async () => {
      try {
        return (await fetch(base + '/favicon.svg')).ok && fs.existsSync(path.join(s.home, 'bob', 'console-auth.json')) && !!JSON.parse(fs.readFileSync(path.join(s.home, 'bob', 'console-auth.json'), 'utf8'))[String(port)];
      } catch {
        return false;
      }
    }, 15000, "bob's console");
    for (let i = 0; i < 4; i++) assert.equal((await s.rep(['post', `BUSY-POST-${i} a note`, '--profile', 'carol'])).code, 0);
    let worst = 0;
    let reading = true;
    const pings = (async () => {
      while (reading) {
        const t0 = Date.now();
        await fetch(base + '/favicon.svg').catch(() => {});
        worst = Math.max(worst, Date.now() - t0);
        await sleep(50);
      }
    })();
    const r = await fetch(`${base}/api/messages?channel=general`, { headers: consoleAuth(path.join(s.home, 'bob'), base) });
    reading = false;
    await pings;
    assert.equal(r.status, 200);
    const read = await r.json();
    assert.ok(read.messages.filter((m) => /^BUSY-POST-/.test(m.text) && m.verified === true).length === 4, 'the posts open and verify');
    // before, each record waited 2 s with the process stopped
    assert.ok(worst < 1500, `bob's console didn't answer for ${worst} ms while it kept what it opened in seen/`);
  });

  // #212, S3-R3-REVIEW-01: seen/ keeps a bounded record, a share for each sender pinned for longer
  // than the window and one for all the rest, whom the relay could have made up. Before, seen/shown.log,
  // once full, kept nothing more for anyone
  test("senders pinned for less than the window share one bounded share of seen/: their asks can't grow it past that, nor keep a member pinned for longer from being answered", { timeout: 180000 }, async () => {
    s.reset();
    const { ids } = s;
    const dir = path.join(s.home, 'bob', 'seen');
    // alice asks once (bob pins her), and her pin is made older than the window: a share of her own
    s.fake.control({ text: 'ALICE-FIRST' });
    assert.ok((await s.rep(['ask', 'bob', 'ALICE-FIRST-212 hello', '--profile', 'alice', '--wait', '45'])).out.includes('ALICE-FIRST'));
    const peers = path.join(s.home, 'bob', 'peers.json');
    const pins = JSON.parse(fs.readFileSync(peers, 'utf8'));
    pins[ids.alice].pinnedAt = new Date(Date.now() - 30 * 864e5).toISOString();
    fs.writeFileSync(peers, JSON.stringify(pins), { mode: 0o600 });
    // carol, pinned just now, asks thirty times
    const at = records(dir);
    s.forgedReplies.length = 0;
    s.fake.control({ text: 'CAROL-ANSWERED' });
    const ask = Array.from({ length: 30 }, (_, i) => `m_flood${String(i).padStart(4, '0')}`);
    const asks = [];
    for (const [i, id] of ask.entries()) asks.push(await askOf(s, 'carol', id, `FLOOD-212 ask ${i}: summarise the release notes`));
    for (const m of asks) await inject('message', m);
    const ended = (id) => s.forgedReplies.some((r) => r.replyTo === id) || new RegExp(`not answering carol's ask ${id}: [^\\n]*keeps no more`).test(bob.out);
    await waitFor(() => ask.every(ended), 90000, () => `every ask to end\n${bob.out.slice(-2500)}`);
    const ran = s.runsWith('FLOOD-212').length;
    assert.ok(ran >= 1, `the first are answered\n${bob.out.slice(-2000)}`);
    assert.ok(ran < ask.length, `all ${ask.length} of carol's asks ran: seen/ kept everything of them`);
    const grew = records(dir) - at;
    assert.ok(grew <= 2 * SHARE, `carol's ${ask.length} asks added ${grew} records to seen/ (a share is ${SHARE})`);
    // mallory, pinned just now too, shares that share: not kept, not answered
    await inject('message', await askOf(s, 'mallory', 'm_mallory0001', 'MALLORY-212 anything?'));
    await waitFor(() => /not answering mallory's ask m_mallory0001: [^\n]*keeps no more/.test(bob.out), 15000, () => `mallory's ask to be refused\n${bob.out.slice(-1500)}`);
    assert.deepEqual(s.runsWith('MALLORY-212'), []);
    // alice, pinned for longer than the window, has her own
    s.fake.control({ text: 'ALICE-STILL-ANSWERED' });
    const a = await s.rep(['ask', 'bob', 'ALICE-AFTER-212 still there?', '--profile', 'alice', '--wait', '45']);
    assert.ok(a.out.includes('ALICE-STILL-ANSWERED'), `alice's ask wasn't answered after carol's\n${a.out}\n${bob.out.slice(-2000)}`);
  });
});

describe('a member pinned for longer than the window, and the asks it sent long ago', () => {
  let s, bob;
  const inject = async (ev, data) => {
    await waitFor(() => s.h.streams() > 0, 5000, 'a stream');
    s.h.inject(ev, data);
  };
  before(async () => {
    s = await sealedSphere('seen-old-asks', { members: ['alice', 'bob'] });
    s.settingsFor('bob', { alice: 'answer' });
    s.withFakeBins('bob');
    bob = await s.serve('bob');
  });
  after(async () => {
    await s?.close();
  });

  // #212 (SEALING-R-01): a member pinned for longer than the window has a share of her own. The relay
  // keeps every envelope she ever sent; her asks from weeks ago, whose records seen/ let go after
  // nine days, shown again under new ids (said to be sent now, or when she sealed them), were each
  // kept again in her share, with their "expired" replies. Enough of them filled it, and her next
  // real ask wasn't answered for nine days. What's kept of a message sealed outside the window
  // counts in a small share of its own, for every sender together
  test("the relay can't keep a member pinned for longer than the window from being answered by showing again the asks it sent long ago", { timeout: 180000 }, async () => {
    s.reset();
    const { ids } = s;
    const dir = path.join(s.home, 'bob', 'seen');
    // alice asks once (bob pins her), and her pin is made older than the window: a share of her own
    s.fake.control({ text: 'ALICE-FIRST-R01' });
    const first = await s.rep(['ask', 'bob', 'R01-FIRST hello', '--profile', 'alice', '--wait', '45']);
    assert.ok(first.out.includes('ALICE-FIRST-R01'), `${first.out}\n${bob.out.slice(-1500)}`);
    const peers = path.join(s.home, 'bob', 'peers.json');
    const pins = JSON.parse(fs.readFileSync(peers, 'utf8'));
    pins[ids.alice].pinnedAt = new Date(Date.now() - 60 * 864e5).toISOString();
    fs.writeFileSync(peers, JSON.stringify(pins), { mode: 0o600 });
    // alice's asks from three weeks ago (signed by her, as the relay keeps them), shown again now:
    // half said to be sent now, half when she sealed them
    const own = shareOf(dir, ids.alice);
    s.forgedReplies.length = 0;
    const sent = new Date(Date.now() - 21 * 864e5).toISOString();
    const old = Array.from({ length: 24 }, (_, i) => `m_r01old${String(i).padStart(4, '0')}`);
    for (const [i, id] of old.entries()) await inject('message', await askOf(s, 'alice', id, `R01-OLD ask ${i}: what changed?`, { sent, ...(i % 2 ? { ts: sent } : {}) }));
    // each ends: an expired reply, or refused for what seen/ holds
    const ended = (id) => s.forgedReplies.some((r) => r.replyTo === id) || new RegExp(`not answering alice's ask ${id}:`).test(bob.out);
    await waitFor(() => old.every(ended), 60000, () => `every old ask to end\n${bob.out.slice(-2500)}`);
    assert.deepEqual(s.runsWith('R01-OLD'), [], 'an old ask never runs');
    assert.ok(s.forgedReplies.length >= 1, `the first are told they expired\n${bob.out.slice(-2000)}`);
    for (const r of s.forgedReplies) assert.equal(r.meta?.expired, true, JSON.stringify(r.meta));
    assert.equal(shareOf(dir, ids.alice) - own, 0, "what's kept of alice's old asks counts in her own share");
    // alice asks now: her Oby is the one bob pinned two months ago, and this ask is new
    s.fake.control({ text: 'ALICE-STILL-ANSWERED-R01' });
    const a = await s.rep(['ask', 'bob', 'R01-NOW are you there?', '--profile', 'alice', '--wait', '45']);
    assert.ok(a.out.includes('ALICE-STILL-ANSWERED-R01'), `alice's new ask wasn't answered after the relay showed her old ones again\n${a.out}\n${bob.out.slice(-2000)}`);
  });
});

describe('seen/ an older rep.mjs kept', () => {
  let s, bob;
  const inject = async (ev, data) => {
    await waitFor(() => s.h.streams() > 0, 5000, 'a stream');
    s.h.inject(ev, data);
  };
  before(async () => {
    s = await sealedSphere('seen-older', { members: ['alice', 'bob', 'carol'] });
    s.settingsFor('bob', {}, { access: { default: 'answer' } });
    s.withFakeBins('bob');
  });
  after(async () => {
    await s?.close();
  });

  // #212: migrated on the first run. An older rep.mjs kept a file a record (and the bindings of what
  // its processes opened in seen/shown.log); the first start of this one moves them into the day's
  // log, with their times, and removes them. What they said still holds: an ask it answered, shown
  // again, isn't answered. #219: what only v1 envelopes needed goes. An s1- record (a v1 ask, which an
  // older rep.mjs kept whatever its age) past nine days isn't moved, or carried out of a day's log
  // past keeping, and envelope.json goes; a v1 ask is refused anyway
  test('what an older rep.mjs kept in seen/ moves into the logs at the first start, its v1 records go, and the asks it answered still are not answered again', { timeout: 120000 }, async () => {
    s.reset();
    const { ids } = s;
    const dir = path.join(s.home, 'bob', 'seen');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = (name, v, ago) => {
      fs.writeFileSync(path.join(dir, name), v, { mode: 0o600 });
      const t = new Date(Date.now() - ago);
      fs.utimesSync(path.join(dir, name), t, t);
    };
    // what an older rep.mjs of bob's kept of alice's ask an hour ago, which it answered
    const v2 = await askOf(s, 'alice', 'm_olderv2ask1', 'OLDER-V2-212 deploy the hotfix');
    const n = `n-${sha(`${ids.alice}\0${v2.sealed.nonce}`)}`;
    const sig = (x) => sha(Buffer.from(x, 'base64url').toString('base64url'));
    file(`i-${v2.id}`, n, 3600e3);
    file(n, v2.id, 3600e3);
    file(`s-${sig(v2.sealed.sig)}`, v2.id, 3600e3);
    file(`a-${v2.id}`, new Date(Date.now() - 3600e3).toISOString(), 3600e3);
    // and of carol's v1 ask three weeks ago (kept whatever its age; the rest of it pruned since)
    const v1 = await askOf(s, 'carol', 'm_olderv1ask1', 'OLDER-V1-212 rotate the keys', { v: 1 });
    file(`s1-${sig(v1.sealed.sig)}`, v1.id, 21 * 864e5);
    // a day's log past keeping, with what an older rep.mjs carried into it: a v1 ask's record, and the
    // id the relay gave a message bob sent (kept whatever its age)
    const ago = Date.now() - 20 * 864e5;
    const pastLog = path.join(dir, `${new Date(ago).toISOString().slice(0, 10)}.log`);
    const carriedV1 = `s1-${sha('a v1 ask, weeks ago')}`;
    fs.writeFileSync(pastLog, `${carriedV1}\tm_carriedv101\t${ago}\t${ids.carol}\t~\no-m_minelong001\t${new Date(ago).toISOString()} 0123456789ab\t${ago}\t${ids.bob}\t~\n`, { mode: 0o600 });
    // an older rep.mjs's note that its relay took v2 envelopes, so it wouldn't fall back to v1
    const envelopeNote = path.join(s.home, 'bob', 'envelope.json');
    fs.writeFileSync(envelopeNote, JSON.stringify({ sphere: s.profile('bob').sphere, v2Since: new Date(ago).toISOString() }), { mode: 0o600 });
    // the bindings its processes kept of what they opened, and a lock a crash left
    fs.writeFileSync(path.join(dir, 'shown.log'), `n-${sha('a post')}\tm_olderpost01\t${Date.now() - 3600e3}\t${ids.carol}\ni-m_olderpost01\tn-${sha('a post')}\t${Date.now() - 3600e3}\t${ids.carol}\n`, { mode: 0o600 });
    file('shown.lock', '', 3600e3);
    bob = await s.serve('bob');
    // moved: no file a record, no shown.log, no lock left
    await waitFor(() => fs.readdirSync(dir).every((f) => /^\d{4}-\d{2}-\d{2}\.log$/.test(f) || f === 'prune.lock'), 15000, () => `seen/ to hold only its logs: ${fs.readdirSync(dir).join(', ')}`);
    await waitFor(() => !fs.existsSync(pastLog), 15000, () => `the log past keeping to go: ${fs.readdirSync(dir).join(', ')}`);
    const logged = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
    const has = (name) => logged.split('\n').some((l) => l.startsWith(`${name}\t`));
    for (const name of [`i-${v2.id}`, n, `a-${v2.id}`, 'i-m_olderpost01']) assert.ok(has(name), `${name} moved into the log`);
    assert.ok(has('o-m_minelong001'), 'the id the relay gave a message bob sent is carried');
    for (const name of [`s1-${sig(v1.sealed.sig)}`, carriedV1]) assert.ok(!has(name), `${name}, a v1 ask's record weeks old, is gone`);
    assert.ok(!fs.existsSync(envelopeNote), 'envelope.json is gone');
    // the relay shows both again, under new ids and under their own
    s.forgedReplies.length = 0;
    s.fake.control({ text: 'RAN-AN-OLD-ONE' });
    const again = [s.forge({ ...v2, id: 'm_olderv2ask2', ts: new Date().toISOString() }), s.forge({ ...v2, ts: new Date().toISOString() }), s.forge({ ...v1, id: 'm_olderv1ask2', ts: new Date().toISOString() }), s.forge({ ...v1, ts: new Date().toISOString() })];
    for (const m of again) await inject('message', m);
    await waitFor(() => again.every((m) => bob.out.includes(m.id)), 10000, () => `bob to see them\n${bob.out.slice(-2000)}`);
    await sleep(1500);
    assert.deepEqual(s.runsWith('OLDER-V2-212'), [], `alice's ask, answered before the update, ran again\n${bob.out.slice(-2500)}`);
    assert.deepEqual(s.runsWith('OLDER-V1-212'), [], `carol's v1 ask ran\n${bob.out.slice(-2500)}`);
    assert.deepEqual(s.forgedReplies, [], 'nothing sent to a replay');
    // and an ask that's new is answered
    s.fake.control({ text: 'NEW-ONE-ANSWERED' });
    const a = await s.rep(['ask', 'bob', 'NEW-212 and now?', '--profile', 'alice', '--wait', '45']);
    assert.ok(a.out.includes('NEW-ONE-ANSWERED'), `${a.out}\n${bob.out.slice(-2000)}`);
  });
});

describe("a Sphere that doesn't seal: the asks of an Oby you decline", () => {
  const KEY = 'join-key-sealing-seen-plain-0123456789';
  const procs = [];
  let tmp, home, base, ids, fake;
  const bob = { out: '' };
  const env = () => ({
    ...process.env,
    HOME: path.join(tmp, 'home'),
    OBYSPHERE_HOME: home,
    OBYSPHERE_APP_HOME: path.join(tmp, 'app-home'),
    OBYSPHERE_NOTIFY_LOG: path.join(tmp, 'notify.jsonl'),
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_PROBE_CACHE_MS: '0',
    OBYSPHERE_CHROME: '0',
    CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
    PATH: `${path.dirname(fake.claude)}${path.delimiter}${process.env.PATH}`,
  });
  const rep = (args) =>
    new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: env() });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('close', (code) => resolve({ out, code }));
    });
  const token = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8')).token;
  const call = async (method, url, { tok, body } = {}) => {
    const hd = { authorization: `Bearer ${tok}` };
    if (body !== undefined) hd['content-type'] = 'application/json';
    const r = await fetch(base + url, { method, headers: hd, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  before(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-seen-plain-')));
    home = path.join(tmp, 'reps');
    const work = path.join(tmp, 'work');
    for (const d of [home, work, path.join(tmp, 'home'), path.join(tmp, 'claude-config')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'claude-config', '.claude.json'), JSON.stringify({ mcpServers: {}, projects: {} }));
    fake = makeFakeRuntimes(path.join(tmp, 'bin'));
    fake.control({ text: 'RAN-A-DECLINED-PLAIN-ONE' });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    procs.push(spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', path.join(tmp, 'relay')], { env: { ...process.env, HOME: path.join(tmp, 'home'), SPHERE_KEY: KEY, SPHERE_STORE: 'fs', SPHERE_SEALED: '0', SPHERE_ASKS_PER_MIN: '1000', SPHERE_WRITES_PER_MIN: '1000' }, stdio: 'ignore' }));
    await waitFor(async () => {
      try {
        return (await fetch(base + '/healthz')).ok;
      } catch {
        return false;
      }
    }, 8000, 'the relay');
    for (const n of ['alice', 'bob', 'mallory']) {
      const { out } = await rep(['join', `${base}/#key=${KEY}`, '--name', n, '--owner', n === 'mallory' ? 'Mallory' : `${n[0].toUpperCase() + n.slice(1)} Test`, '--cwd', work]);
      assert.match(out, /joined/, out);
    }
    ids = Object.fromEntries((await call('GET', '/api/agents', { tok: token('alice') })).agents.map((a) => [a.name, a.id]));
    const prof = path.join(home, 'bob', 'profile.json');
    fs.writeFileSync(prof, JSON.stringify({ ...JSON.parse(fs.readFileSync(prof, 'utf8')), claudeBin: fake.claude, codexBin: fake.codex, cursorBin: fake.cursor, antigravityBin: fake.antigravity }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(home, 'bob', 'settings.json'),
      JSON.stringify({ version: 2, routing: { default: { runtime: 'claude', model: null, effort: null, timeLimitMin: 10 }, rules: [] }, access: { default: 'answer', agents: { mallory: 'decline' } }, machine: { folders: [{ path: work, write: false }], shell: 'off', web: { fetch: false, search: false }, browser: 'off', mcp: [] } }),
      { mode: 0o600 },
    );
    // bob's representative; started again if it stops before it's online (a connection the relay
    // closed under it, on a loaded machine)
    for (let tries = 0; ; tries++) {
      bob.out = '';
      bob.proc = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'serve', '--profile', 'bob'], { env: env() });
      procs.push(bob.proc);
      bob.proc.stdout.on('data', (d) => (bob.out += d));
      bob.proc.stderr.on('data', (d) => (bob.out += d));
      await waitFor(() => /is online/.test(bob.out) || bob.proc.exitCode !== null, 20000, () => `bob online\n${bob.out}`);
      if (/is online/.test(bob.out) || tries >= 2) break;
    }
    assert.match(bob.out, /is online/, bob.out);
  });
  after(async () => {
    for (const p of procs) await stop(p);
    if (tmp && !process.env.SPHERE_TEST_KEEP) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // #212 (SEALING-R-03): seen/ keeps a bounded record of the asks of the Obys you decline in a Sphere
  // that doesn't seal too. There, an Oby bob declines sends plain asks through an honest relay; each
  // was declined, and what seen/ kept of it (that it was answered) was kept whatever the share of the
  // Obys bob declines held, so their number, not the share, bounded it
  test("seen/ keeps a bounded record of the asks of an Oby you decline in a Sphere that doesn't seal too", { timeout: 120000 }, async () => {
    const dir = path.join(home, 'bob', 'seen');
    const at = records(dir);
    const asks = [];
    for (let i = 0; i < 12; i++) {
      const r = await call('POST', '/api/messages', { tok: token('mallory'), body: { channel: 'general', text: `DECLINED-PLAIN-212 ask ${i}: what is in payments?`, to: [ids.bob] } });
      assert.ok(r.message?.id, JSON.stringify(r));
      asks.push(r.message.id);
    }
    // each ends: declined (a reply), or not kept, and so not answered
    const replies = async (id) => ((await call('GET', `/api/messages/${id}/replies`, { tok: token('mallory') })).replies || []).filter((x) => x.from === ids.bob);
    const notKept = (id) => new RegExp(`${id}: you decline mallory`).test(bob.out);
    await waitFor(async () => {
      for (const id of asks) if (!notKept(id) && !(await replies(id)).length) return false;
      return true;
    }, 60000, () => `every ask to end\n${bob.out.slice(-2000)}`);
    assert.deepEqual(fake.calls().filter((c) => String(c.prompt || '').includes('DECLINED-PLAIN-212')), [], 'none ran');
    const declined = [];
    for (const id of asks) declined.push(...(await replies(id)));
    assert.ok(declined.length >= 1, `the first is declined as ever\n${bob.out.slice(-2000)}`);
    for (const r of declined) assert.equal(r.meta?.declined, true, JSON.stringify(r.meta));
    const grew = records(dir) - at;
    assert.ok(grew <= 2 * DECLINED_SHARE, `twelve asks from an Oby bob declines added ${grew} records to seen/ (the share of declined asks is ${DECLINED_SHARE})`);
  });
});

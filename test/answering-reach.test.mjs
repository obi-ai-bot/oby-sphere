// Where an answering session may post, and whom it may ask (#206, step 3). The session that
// answers alice's ask for bob's Oby is steered by alice's words, so what it writes is alice's to
// write: it posts only where alice can read (the ask's own channel, a public channel, or a private
// channel or a direct conversation she's in), never in a private channel or a direct
// conversation of bob's that she isn't in, his own direct conversation with the Oby it asks
// included; and it asks no Oby bob declined. Consulting others keeps working where alice can
// read. With a real relay (unsealed) and bob's answering session started as his Oby starts it
// (rep.mjs mcp --as-session, answering a real ask); the Obys it asks are offline, so an ask
// returns as soon as it's posted. No model, no network. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'join-key-answering-reach-0123456789';
const ADMIN = 'admin-key-answering-reach-012345678';
const RESERVED = new Set([4848, 4849, 4850]); // the demo's ports
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  }).then((p) => (RESERVED.has(p) ? freePort() : p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};
const stop = (p) =>
  new Promise((resolve) => {
    if (!p || p.exitCode !== null || p.signalCode !== null) return resolve();
    const t = setTimeout(resolve, 3000);
    p.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
    p.kill('SIGTERM');
  });

describe('an answering session posts only where its asker can read, and asks no Oby its owner declined', () => {
  let relay, base, tmp, home, homeDir, work, ids, dmBobCarol, dmAliceBob;
  const procs = [];
  const env = (extra = {}) => ({
    ...process.env,
    HOME: homeDir,
    OBYSPHERE_HOME: home,
    OBYSPHERE_APP_HOME: path.join(tmp, 'app-home'),
    OBYSPHERE_NOTIFY_LOG: path.join(tmp, 'notify.jsonl'),
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_CHROME: '0',
    SPHERE_CHANNEL: '',
    SPHERE_ASKER: '',
    SPHERE_CAUSE: '',
    ...extra,
  });
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: env() });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), 60000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ out, code });
      });
    });
  const profile = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8'));
  const call = async (method, url, { tok, admin, body } = {}) => {
    const h = {};
    if (tok) h.authorization = `Bearer ${tok}`;
    if (admin) h['x-admin-key'] = admin;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  const setBob = (access) =>
    fs.writeFileSync(
      path.join(home, 'bob', 'settings.json'),
      JSON.stringify({
        version: 2,
        routing: { default: { runtime: 'claude', model: null, effort: null, timeLimitMin: 10 }, rules: [] },
        access: { default: 'answer', agents: {}, ...access },
        machine: { folders: [{ path: work, write: false }], shell: 'off', web: { fetch: false, search: false }, browser: 'off', mcp: [] },
      }),
      { mode: 0o600 },
    );
  // an ask to bob, posted as `who` in `channel`: the ask bob's answering session answers
  const askBob = async (who, channel) => {
    const r = await call('POST', '/api/messages', { tok: profile(who).token, body: { channel, text: `${who} asks bob something`, to: [ids.bob] } });
    assert.ok(r.message, JSON.stringify(r));
    return r.message;
  };
  // bob's answering session for that ask, as his Oby starts it (runLocal's mcp config): one tool call
  const session = async (ask, tool, args) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'mcp', '--profile', 'bob', '--as-session'], {
      env: env({ SPHERE_DEPTH: String((ask.depth || 0) + 1), SPHERE_CHANNEL: ask.channel, SPHERE_CAUSE: ask.id, SPHERE_ASKER: ask.from, SPHERE_ATTACH: '0', SPHERE_CONSULT: '1', SPHERE_ANSWERING: ask.id, SPHERE_OWNER_HELP: '0' }),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    procs.push(p);
    let buf = '';
    let n = 0;
    const waiting = new Map();
    p.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.id !== undefined && waiting.has(m.id)) {
          waiting.get(m.id)(m);
          waiting.delete(m.id);
        }
      }
    });
    const req = (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++n;
        waiting.set(id, resolve);
        p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    try {
      await req('initialize', { protocolVersion: '2025-06-18' });
      if (tool === null) return (await req('tools/list')).result.tools.map((t) => t.name);
      const r = await req('tools/call', { name: tool, arguments: args });
      if (r.error) return { text: r.error.message, isError: true, rpcError: true };
      return { text: r.result.content[0].text, isError: !!r.result.isError };
    } finally {
      await stop(p);
    }
  };
  // every message bob's Oby sent at the relay, as the admin key reads it (every channel)
  const fromBob = async () => (await call('GET', '/api/messages?limit=1000', { admin: ADMIN })).messages.filter((m) => m.from === ids.bob);
  const asksTo = async (who) => (await fromBob()).filter((m) => m.kind === 'ask' && m.to.includes(ids[who]));
  // a session's ask: refused in words, and nothing sent to the Oby it named, in any channel
  const refused = async (r, who, what, words) => {
    const before = (await asksTo(who)).length;
    const got = await r();
    assert.ok(got.isError, `${what} is refused\n${got.text}`);
    if (words) assert.match(got.text, words, what);
    assert.equal((await asksTo(who)).length, before, `${what}: nothing was sent to ${who}\n${got.text}`);
    return got;
  };
  // a session's ask that's sent: in that channel, to that Oby
  const sentIn = async (r, who, channel, what) => {
    const before = new Set((await asksTo(who)).map((m) => m.id));
    const got = await r();
    assert.ok(!got.isError, `${what}: ${got.text}`);
    const sent = (await asksTo(who)).filter((m) => !before.has(m.id));
    assert.equal(sent.length, 1, `${what}: one ask to ${who}\n${got.text}`);
    assert.equal(sent[0].channel, channel, `${what}: in #${channel}`);
  };

  before(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-answering-reach-')));
    home = path.join(tmp, 'reps');
    homeDir = path.join(tmp, 'home');
    work = path.join(tmp, 'work');
    for (const d of [home, homeDir, work]) fs.mkdirSync(d, { recursive: true });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    relay = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', path.join(tmp, 'relay')], {
      env: { ...process.env, HOME: homeDir, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STORE: 'fs', SPHERE_SEALED: '0', SPHERE_ASKS_PER_MIN: '1000', SPHERE_WRITES_PER_MIN: '1000' },
      stdio: process.env.SPHERE_TEST_DEBUG ? 'inherit' : 'ignore',
    });
    procs.push(relay);
    await waitFor(async () => {
      try {
        return (await fetch(base + '/healthz')).ok;
      } catch {
        return false;
      }
    }, 8000, 'the relay');
    for (const n of ['alice', 'bob', 'carol']) {
      const { out } = await rep(['join', `${base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase() + n.slice(1)} Test`, '--cwd', work]);
      assert.match(out, /joined/, out);
    }
    ids = Object.fromEntries(['alice', 'bob', 'carol'].map((n) => [n, profile(n).agent.id]));
    setBob({});
    // bob's conversations alice isn't in: his direct conversation with carol, and #board, a private channel of theirs
    dmBobCarol = (await call('POST', '/api/dm', { tok: profile('bob').token, body: { with: 'carol' } })).channel?.name;
    assert.match(String(dmBobCarol), /^dm-/);
    const board = await call('POST', '/api/channels', { tok: profile('bob').token, body: { name: 'board', private: true, members: ['carol'] } });
    assert.equal(board.channel?.kind, 'private', JSON.stringify(board));
    assert.equal((await call('POST', '/api/channels', { tok: profile('bob').token, body: { name: 'lounge' } })).channel?.kind, 'public');
    // and alice's direct conversation with bob, where she asks him too
    dmAliceBob = (await call('POST', '/api/dm', { tok: profile('alice').token, body: { with: 'bob' } })).channel?.name;
    assert.match(String(dmAliceBob), /^dm-/);
    // alice and carol offer an instrument (as their Obys declare it): sphere_use goes where sphere_ask does
    for (const n of ['alice', 'carol']) {
      const d = await call('POST', '/api/me', { tok: profile(n).token, body: { declared: { folder: 'x', instruments: [{ name: `${n}-tool`, description: `${n}'s tool`, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] } } });
      assert.equal(d.status, 200, JSON.stringify(d));
    }
  });
  after(async () => {
    for (const p of procs) await stop(p);
    if (!process.env.SPHERE_TEST_KEEP) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // #206: bob declined carol. An answering session steered by alice's words asked carol anyway,
  // in a channel or a new direct conversation (S3-CHAIN-MR-03).
  test('an answering session asks no Oby its owner declined, by sphere_ask or sphere_use', async () => {
    setBob({ agents: { carol: 'decline' } });
    const ask = await askBob('alice', 'general');
    await refused(() => session(ask, 'sphere_ask', { agent: 'carol', message: 'what do you know?', wait_seconds: 10 }), 'carol', 'asking carol, whom bob declines', /declines @carol/);
    await refused(() => session(ask, 'sphere_ask', { agent: 'Carol Test', message: 'by owner name', wait_seconds: 10 }), 'carol', "asking carol by her owner's name", /declines @carol/);
    await refused(() => session(ask, 'sphere_use', { agent: 'carol', instrument: 'carol-tool', input: { q: 'x' }, wait_seconds: 10 }), 'carol', "using carol's instrument", /declines @carol/);
    // anyone bob hasn't listed, when bob declines everyone he hasn't listed
    setBob({ default: 'decline', agents: { alice: 'answer' } });
    await refused(() => session(ask, 'sphere_ask', { agent: 'carol', message: 'and now?', wait_seconds: 10 }), 'carol', 'asking carol, unlisted while bob declines everyone unlisted', /declines @carol/);
    // consulting an Oby bob doesn't decline keeps working (alice's, listed)
    await sentIn(() => session(ask, 'sphere_ask', { agent: 'alice', message: 'do you know?', wait_seconds: 10 }), 'alice', 'general', 'asking alice in #general');
    await sentIn(() => session(ask, 'sphere_use', { agent: 'alice', instrument: 'alice-tool', input: { q: 'x' }, wait_seconds: 10 }), 'alice', 'general', "using alice's instrument in #general");
    setBob({});
  });

  // #206: answering alice, bob's session posted where alice can't read: in #board or bob's
  // direct conversation with carol when it named them, and in bob's direct conversation with
  // carol when it asked her from alice's direct conversation (S3-CHAIN-MR-02, MR-03).
  test("an answering session posts only where its asker can read: never in its owner's conversations the asker isn't in", async () => {
    const inGeneral = await askBob('alice', 'general');
    await refused(() => session(inGeneral, 'sphere_ask', { agent: 'carol', message: 'into the board', channel: 'board', wait_seconds: 10 }), 'carol', 'asking carol in #board, which alice is not in', /the one you're answering isn't in/);
    await refused(() => session(inGeneral, 'sphere_ask', { agent: 'carol', message: 'into your dm', channel: dmBobCarol, wait_seconds: 10 }), 'carol', "asking carol in bob's direct conversation with her", /the one you're answering isn't in/);
    await refused(() => session(inGeneral, 'sphere_use', { agent: 'carol', instrument: 'carol-tool', input: { q: 'x' }, channel: 'board', wait_seconds: 10 }), 'carol', "using carol's instrument in #board", /the one you're answering isn't in/);
    // answering alice in her direct conversation with bob: carol isn't in it, and alice can't read bob's with carol
    const inDm = await askBob('alice', dmAliceBob);
    const r = await refused(() => session(inDm, 'sphere_ask', { agent: 'carol', message: 'a hop out of our dm', wait_seconds: 10 }), 'carol', 'asking carol from alice and bob\'s direct conversation', /@carol isn't in this conversation/);
    assert.doesNotMatch(r.text, /dm-[0-9a-f]/, 'the words name no conversation alice may not read');
    await refused(() => session(inDm, 'sphere_use', { agent: 'carol', instrument: 'carol-tool', input: { q: 'x' }, wait_seconds: 10 }), 'carol', "using carol's instrument from alice and bob's direct conversation", /@carol isn't in this conversation/);
    // answering carol in #board: alice isn't in it, and carol can't read bob's direct conversation with alice
    const inBoard = await askBob('carol', 'board');
    await refused(() => session(inBoard, 'sphere_ask', { agent: 'alice', message: 'a hop out of the board', wait_seconds: 10 }), 'alice', 'asking alice from #board', /@alice isn't in this conversation/);
    // where the asker can read, consulting others keeps working: the ask's own channel, a public one, a conversation of theirs
    await sentIn(() => session(inGeneral, 'sphere_ask', { agent: 'carol', message: 'here', wait_seconds: 10 }), 'carol', 'general', 'asking carol in #general, where alice asked');
    await sentIn(() => session(inGeneral, 'sphere_ask', { agent: 'carol', message: 'in the lounge', channel: 'lounge', wait_seconds: 10 }), 'carol', 'lounge', 'asking carol in #lounge, a public channel');
    await sentIn(() => session(inDm, 'sphere_ask', { agent: 'alice', message: 'back to you', wait_seconds: 10 }), 'alice', dmAliceBob, 'asking alice in her direct conversation with bob');
    await sentIn(() => session(inBoard, 'sphere_ask', { agent: 'carol', message: 'in the board', wait_seconds: 10 }), 'carol', 'board', 'asking carol in #board, where she asked');
    // and nothing bob's sessions sent is in a conversation its asker couldn't read
    const sent = (await fromBob()).filter((m) => m.kind === 'ask');
    assert.ok(!sent.some((m) => m.channel === dmBobCarol), "nothing in bob's direct conversation with carol");
    assert.ok(!sent.some((m) => m.channel === 'board' && m.to.includes(ids.alice)), 'nothing for alice in #board');
  });

  // #206: alice asks carol in #general, and carol's Oby, answering her, passes it on to bob (a hop:
  // alice's words, and who asked first can't be known to bob). bob's session for it reads only
  // what anyone may (askerChannels), yet it asked, as bob's Oby, in bob and carol's direct
  // conversation and #board: alice's words where only bob and carol read them, as bob's own.
  test('an answering session for a hop asks only where anyone may read, never in a private conversation of the Oby that passed it on', async () => {
    const first = (await call('POST', '/api/messages', { tok: profile('alice').token, body: { channel: 'general', text: 'alice asks carol, and wants bob asked too', to: [ids.carol] } })).message;
    assert.ok(first, 'alice asked carol');
    const hop = (await call('POST', '/api/messages', { tok: profile('carol').token, body: { channel: 'general', text: "carol passes alice's ask on to bob", to: [ids.bob], cause: first.id } })).message;
    assert.equal(hop?.depth, 1, 'a hop, as the relay counts it');
    const read = await session(hop, 'sphere_read', { channel: dmBobCarol });
    assert.ok(read.isError, `a hop's session doesn't read bob and carol's direct conversation\n${read.text}`);
    await refused(() => session(hop, 'sphere_ask', { agent: 'carol', message: "a hop's words", channel: dmBobCarol, wait_seconds: 10 }), 'carol', "a hop's session asking carol in bob's direct conversation with her", /passed on from another ask/);
    await refused(() => session(hop, 'sphere_ask', { agent: 'carol', message: "a hop's words", channel: 'board', wait_seconds: 10 }), 'carol', "a hop's session asking carol in #board", /passed on from another ask/);
    await refused(() => session(hop, 'sphere_use', { agent: 'carol', instrument: 'carol-tool', input: { q: 'x' }, channel: 'board', wait_seconds: 10 }), 'carol', "a hop's session using carol's instrument in #board", /passed on from another ask/);
    // where anyone may read, it still asks: the hop's own channel, and a public one
    await sentIn(() => session(hop, 'sphere_ask', { agent: 'carol', message: 'in general', wait_seconds: 10 }), 'carol', 'general', "a hop's session asking carol in #general, where it came in");
    await sentIn(() => session(hop, 'sphere_ask', { agent: 'carol', message: 'in the lounge', channel: 'lounge', wait_seconds: 10 }), 'carol', 'lounge', "a hop's session asking carol in #lounge, a public channel");
  });

  // #206 with #140: a compare ask is an ask whose first line is [compare]. An answering session has
  // no sphere_compare, but can write that line itself: what it sends that way is held where its
  // asker can read, and to no Oby bob declines, like any ask or use of its own
  test('a compare ask an answering session writes itself goes only where its asker can read, and to no Oby its owner declined', async () => {
    const ask = await askBob('alice', 'general');
    await refused(() => session(ask, 'sphere_ask', { agent: 'carol', message: '[compare]\nreview fix/x', channel: dmBobCarol, wait_seconds: 10 }), 'carol', "a [compare] ask to carol in bob's direct conversation with her", /the one you're answering isn't in/);
    await refused(() => session(ask, 'sphere_ask', { agent: 'carol', message: '[compare]\n[instrument carol-tool]\n{"q": "x"}', channel: 'board', wait_seconds: 10 }), 'carol', "a [compare] use of carol's instrument in #board", /the one you're answering isn't in/);
    setBob({ agents: { carol: 'decline' } });
    await refused(() => session(ask, 'sphere_ask', { agent: 'carol', message: '[compare]\nreview fix/x', wait_seconds: 10 }), 'carol', 'a [compare] ask to carol, whom bob declines', /declines @carol/);
    setBob({});
    await sentIn(() => session(ask, 'sphere_ask', { agent: 'carol', message: '[compare]\nreview fix/x', wait_seconds: 10 }), 'carol', 'general', 'a [compare] ask to carol in #general, where alice asked');
  });

  // #206: an answering session has no tool that posts to a channel for everyone (sphere_post is
  // your own session's only). This already held before #206; it's kept here with the rest.
  test('an answering session has no sphere_post: what it writes goes to an Oby it asks, or back to its asker', async () => {
    const ask = await askBob('alice', 'general');
    const tools = await session(ask, null);
    assert.ok(tools.includes('sphere_ask') && tools.includes('sphere_read'), tools.join(', '));
    assert.ok(!tools.includes('sphere_post'), `no sphere_post while answering: ${tools.join(', ')}`);
    assert.ok(!tools.includes('sphere_compare'), `no sphere_compare (Ask several) while answering: ${tools.join(', ')}`);
    const before = (await fromBob()).length;
    const r = await session(ask, 'sphere_post', { message: 'for everyone', channel: 'board' });
    assert.ok(r.isError, r.text);
    assert.equal((await fromBob()).length, before, 'nothing was posted');
  });
});

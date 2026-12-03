// The third security review, round 3: the fix reviewer's tests. Each attacks one of round 3's fixes
// (the commits after sec3/integration) by another route, caller, store or edge, and states the
// property that fix meant to give, with only what its attacker has: relays and consoles started here
// on 127.0.0.1 at ports the OS hands out, the fake Upstash, test/hostile-relay.mjs, the fake runtimes,
// this repository's own tagged releases (git show v0.5.0:server.mjs), the page's own code in a
// sandbox, and Chromium through Playwright. Nothing reaches an outside service.
//   node --test test/sec3-r3-review.test.mjs
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/sec3-r3-review.test.mjs   (the browser test too)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { relay, call, members, until, tempDir, listen, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { sealedSphere, envelope, waitFor, freePort, stop } from './sealing-hostile-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';
import { fnSource } from './accessibility-helpers.mjs';
import { loadChromium } from './browser-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// what each test starts, it stops itself (t.after): the root's after runs only once nothing is left
const procs = new Set();
after(() => {
  for (const p of procs) p.kill();
});

// a released relay, as it was tagged: its server.mjs alone, in a folder of its own, started like the
// current one on 127.0.0.1 at a port the OS hands out
function released(tag, dir) {
  const r = spawnSync('git', ['show', `${tag}:server.mjs`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git show ${tag}:server.mjs: ${r.stderr}`);
  const file = path.join(dir, tag, 'server.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.stdout);
  return file;
}
async function relayOf(file, env, tmp) {
  const port = await freePort();
  const p = spawn(process.execPath, [file, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, HOME: path.join(tmp, 'home'), TMPDIR: tmp, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_POLL_MS: '150', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(p);
  let errs = '';
  p.stdout.on('data', (d) => (errs += d));
  p.stderr.on('data', (d) => (errs += d));
  const exited = new Promise((r) => p.on('exit', (c) => r(c)));
  const base = `http://127.0.0.1:${port}`;
  const stopIt = async () => {
    if (p.exitCode === null) p.kill();
    await exited;
    procs.delete(p);
  };
  const up = await until(async () => {
    try {
      return (await fetch(base + '/healthz')).ok;
    } catch {
      return p.exitCode !== null;
    }
  }, 15000);
  assert.ok(up && p.exitCode === null, `the ${file} relay did not start: ${errs}`);
  return { base, stop: stopIt, errs: () => errs };
}

// ===== the relay: what its audit log tells everyone with the join key, on the Sphere's update path

describe('what the Sphere shows everyone with the join key, once it was updated', () => {
  // S3-R3-REVIEW-04. S3-R3-PAGE-01's fix (70f4cc1) stops authFailed writing the client's address
  // into a refused credential's audit event, and API.md now says the event names "never the client's
  // address: everyone with the join key reads the log". But every 0.5.0 relay wrote `unauthorized:
  // <kind> from <address>`, the audit log is kept for good and its chain can't be rewritten, and GET
  // /api/audit serves it as it was written. A Sphere on 0.5.0 behind a proxy it trusts (as on Vercel):
  // once it's updated, every invitee still reads the addresses of each stale-key viewer, each member
  // on a replaced token and the operator mistyping the admin key, from the Sphere's whole life.
  test("the audit log a join-key holder reads holds no client's network address, in a Sphere updated from 0.5.0 too", { timeout: 90000 }, async (tc) => {
    const t = tempDir('sec3-r3-review-audit');
    const fake = await startFakeUpstash();
    tc.after(async () => {
      await fake.close();
      t.remove();
    });
    const env = { SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: 'r3review-audit:', SPHERE_TRUST_PROXY: '1' };
    const from = (ip) => ({ 'x-forwarded-for': ip });
    // the Sphere as 0.5.0 runs it, behind the one proxy it trusts: a viewer whose page still has the
    // join key from before an admin rotated it, and the operator mistyping the admin key
    const was = await relayOf(released('v0.5.0', t.dir), env, t.dir);
    try {
      assert.equal((await call(was.base, 'GET', '/api/info', { key: 'join-key-from-before-it-was-rotated-0000', headers: from('203.0.113.7') })).status, 401);
      assert.equal((await call(was.base, 'GET', '/api/admin/check', { key: KEY, admin: 'admin-key-with-one-letter-wrong-00000', headers: from('2001:db8:77:5::1') })).status, 401);
    } finally {
      await was.stop();
    }
    // updated: the current relay on the same store
    const now = await relay(env, { tmp: t.dir, procs });
    try {
      const seen = await call(now.base, 'GET', '/api/audit?limit=1000', { key: KEY, headers: from('192.0.2.200') });
      assert.equal(seen.status, 200);
      assert.ok(seen.events.filter((e) => e.type === 'deny').length >= 2, `control: the refused credentials were audited: ${JSON.stringify(seen.events.map((e) => e.detail))}`);
      for (const addr of ['203.0.113.7', '2001:db8:77:5']) {
        const shown = seen.events.filter((e) => JSON.stringify(e).includes(addr));
        assert.deepEqual(shown.map((e) => e.detail), [], `${addr} is in what everyone with the join key reads, after the update`);
      }
      // a member reads it as a viewer does; an admin, whole (the copy its chain checks with)
      const m = await members(now.base, ['alice']);
      const hers = await call(now.base, 'GET', '/api/audit?limit=1000', { token: m.alice.token });
      assert.ok(hers.events.some((e) => e.type === 'deny') && !JSON.stringify(hers.events).includes('203.0.113.7'), `a member reads 203.0.113.7 in the audit log: ${JSON.stringify(hers.events.map((e) => e.detail))}`);
      const whole = await call(now.base, 'GET', '/api/audit?limit=1000', { key: KEY, admin: ADMIN, headers: from('192.0.2.200') });
      assert.ok(whole.events.some((e) => e.detail === 'unauthorized: a wrong Sphere key from 203.0.113.7'), `control: the admin key reads the event as it was written: ${JSON.stringify(whole.events.map((e) => e.detail))}`);
      // nor does a search find it: the log's filters see each event as its reader gets it
      const sought = await call(now.base, 'GET', '/api/audit?q=203.0.113.7', { token: m.alice.token });
      assert.equal(sought.status, 200);
      assert.equal(sought.matched, 0, `a member's search for 203.0.113.7 matched ${sought.matched} events: ${JSON.stringify(sought.events.map((e) => e.detail))}`);
      const theirs = await call(now.base, 'GET', '/api/audit?q=203.0.113.7', { key: KEY, admin: ADMIN, headers: from('192.0.2.200') });
      assert.ok(theirs.matched >= 1, `control: the admin key's search finds it: ${JSON.stringify(theirs)}`);
      // checked on a machine with the admin key: an admin's copy checks; one read without an admin's
      // credential says plainly why it can't, rather than that the log was changed
      const verify = (events, name) => {
        const file = path.join(t.dir, name);
        fs.writeFileSync(file, events.map((e) => JSON.stringify(e) + '\n').join(''));
        const none = path.join(t.dir, 'no-profiles');
        fs.mkdirSync(none, { recursive: true });
        return spawnSync(process.execPath, [path.join(ROOT, 'rep.mjs'), 'admin', 'audit', 'verify', file], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: t.dir, TMPDIR: os.tmpdir(), OBYSPHERE_HOME: none, OBYSPHERE_APP_HOME: path.join(t.dir, 'app'), OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_ADMIN_KEY: ADMIN } });
      };
      const ok = verify(whole.events, 'admin.jsonl');
      assert.equal(ok.status, 0, `control: an admin's copy of the log checks: ${ok.stdout}${ok.stderr}`);
      const cut = verify(seen.events, 'viewer.jsonl');
      assert.equal(cut.status, 1, `${cut.stdout}${cut.stderr}`);
      assert.match(cut.stdout + cut.stderr, /only to an admin/, 'audit verify says why a copy read with the join key alone can\'t be checked');
      // and live: a 0.5.0 deployment still reachable on the same store refuses another stale key, and
      // the current relay sends that event on to the streams open there
      const viewer = listen(now.base, { 'x-sphere-key': KEY, 'x-forwarded-for': '192.0.2.201' });
      const operator = listen(now.base, { 'x-sphere-key': KEY, 'x-admin-key': ADMIN, 'x-forwarded-for': '192.0.2.202' });
      tc.after(() => (viewer.close(), operator.close()));
      await Promise.all([viewer.ready, operator.ready]);
      const still = await relayOf(released('v0.5.0', t.dir), env, t.dir);
      try {
        assert.equal((await call(still.base, 'GET', '/api/info', { key: 'join-key-from-before-it-was-rotated-1111', headers: from('198.51.100.9') })).status, 401);
      } finally {
        await still.stop();
      }
      const deny = (l) => l.got.find(([ev, d]) => ev === 'audit' && d?.type === 'deny' && /wrong Sphere key/.test(d.detail) && d.seq > whole.head.seq);
      // the current relay reads it from the store at its next write
      assert.ok((await call(now.base, 'POST', '/api/messages', { token: m.alice.token, body: { channel: 'general', text: 'a note' } })).message);
      assert.ok(await until(() => deny(viewer) && deny(operator), 20000), `control: both streams got the event: ${JSON.stringify([viewer.got, operator.got].map((g) => g.filter(([ev]) => ev === 'audit')))}`);
      assert.ok(deny(operator)[1].detail.includes('198.51.100.9'), 'control: the admin key gets it whole');
      assert.ok(!JSON.stringify(deny(viewer)[1]).includes('198.51.100.9'), `198.51.100.9 is in what a stream opened with the join key gets: ${deny(viewer)[1].detail}`);
    } finally {
      await now.stop();
    }
  });
});

// ===== the CLI: what answers at a console's port

describe("what rep.mjs reads of an answer at a console's port", () => {
  // S3-R3-REVIEW-05. S3-R3-SWEEPS-06's fix (d53d6aa) reads every answer obysphere.mjs takes with a
  // bound, /console-hello included (consoleAnswers), and says "no .json() is left in obysphere.mjs".
  // rep.mjs asks the same question of the same port with its own code: `rep.mjs open` (what a desktop
  // notification's click and the menu bar run, with --print) proves the console at the port with
  // consoleProves, which reads /console-hello with r.json(), bounded by 3 s alone, before it knows who
  // answers there. Whatever holds the port while the console isn't running (another program, another
  // user's on a shared machine) makes it hold all it can send in those 3 s.
  test("rep.mjs open reads only a little of what answers at a console's port", { timeout: 60000 }, async (tc) => {
    const t = tempDir('sec3-r3-review-open');
    const TOTAL = 64 * 1024 * 1024;
    let sent = 0;
    const chunk = Buffer.alloc(64 * 1024, 'a');
    const fake = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"proof":"');
      let n = 0;
      let closed = false;
      res.on('close', () => (closed = true));
      const pump = () => {
        while (!closed && n < TOTAL) {
          n += chunk.length;
          sent = Math.max(sent, n);
          if (!res.write(chunk)) return res.once('drain', pump);
        }
        if (!closed) res.end('"}');
      };
      pump();
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    tc.after(async () => {
      fake.closeAllConnections();
      await new Promise((r) => fake.close(r));
      t.remove();
    });
    const port = fake.address().port;
    const profiles = path.join(t.dir, 'profiles');
    const dir = path.join(profiles, 'alice');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ profile: 'alice', sphere: 'http://127.0.0.1:9', sphereName: 'Test Sphere', token: 'tok_test_never_used', agent: { id: 'a_alice', name: 'alice', owner: 'Alice Test' } }), { mode: 0o600 });
    // the console's secret for that port, as the console keeps it: so rep.mjs asks what answers there who it is
    fs.writeFileSync(path.join(dir, 'console-auth.json'), JSON.stringify({ [port]: { secret: 'S'.repeat(43) } }), { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: t.dir, TMPDIR: os.tmpdir(), LANG: 'C', OBYSPHERE_HOME: profiles, OBYSPHERE_APP_HOME: path.join(t.dir, 'app'), OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_NOTIFY_LOG: path.join(t.dir, 'notify.log') };
    const out = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'open', '--print', '--profile', 'alice', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      c.stdout.on('data', (d) => (text += d));
      c.stderr.on('data', (d) => (text += d));
      const timer = setTimeout(() => c.kill(), 45000);
      c.on('close', (code) => (clearTimeout(timer), resolve({ code, text })));
    });
    assert.ok(sent > 0, `control: rep.mjs open asked what answers at the port (${out.text.slice(0, 300)})`);
    assert.ok(sent <= 8 * 1048576, `rep.mjs open took ${Math.round(sent / 1048576)} MB of an answer it reads as a small JSON object`);
  });
});

// ===== the page's work over what it holds

describe("the page's work over what it holds, page by page", () => {
  // S3-R3-REVIEW-06. S3-R3-PAGE-02's fix (9b0d796) bounds what the page holds (a quarter more than the
  // Sphere's retainMessages) and indexes replies once per draw, and says spanOf's scan "was the only
  // per-ask pass over every message". The Instruments page makes one pass over every message held for
  // each instrument a member offers (offeredRow: S.messages.filter, for its count of uses), and it's
  // drawn again at every live event (dirty, every 250 ms) and every 3 s while it's open. Each member
  // offers up to 12 (OFFER_MAX), and the join key makes up to policy.maxAgents members (1,000 by
  // default): 12,000 rows. The page, its address with page=instruments, freezes on the Sphere's own
  // page, an admin's and every member's console; a reload comes back to it.
  test('the Instruments page lists 12,000 offered instruments over what the page holds in well under a second', () => {
    const SRC = [fnSource('offeredInstruments'), fnSource('offeredRow'), fnSource('instRow'), fnSource('instInputs')].join('\n') + `
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const members = () => [...S.agents.values()].filter((a) => !a.removed);`;
    // 1,000 agents made with the join key, each offering 12 prompt instruments
    const agents = new Map();
    for (let k = 0; k < 1000; k++) agents.set(`a_offer${k}`, { id: `a_offer${k}`, name: `offer${k}`, owner: 'Carol Test', declared: { instruments: Array.from({ length: 12 }, (_, j) => ({ name: `tool-${j}`, description: 'Answers a question.', kind: 'prompt', inputSchema: { type: 'object', properties: {} } })) } });
    // what the page holds of a Sphere whose admin keeps 20,000 messages (up to 50,000 may be set):
    // a quarter more, 25,000, the bound the fix gives it
    const held = 25000;
    const messages = [];
    for (let i = 0; i < held; i++) messages.push({ id: `m_${i}`, ts: new Date(Date.now() - (held - i) * 1000).toISOString(), channel: 'general', from: 'a_offer1', kind: i % 2 ? 'post' : 'ask', to: ['a_offer2'], text: 'hello', meta: i % 2 ? {} : { instrument: 'tool-1' } });
    const ctx = { S: { agents, messages }, INST: { open: new Set(), focus: null }, instChevron: '', CONSOLE: false, stateOf: () => 'offline', obyOf: (a) => `${a.name}'s Oby`, picture: () => '', firstSentence: (s) => String(s), machineOf: () => 'their machine', isMe: () => false, ownerName: (a) => a.owner };
    vm.createContext(ctx);
    vm.runInContext(`${SRC}\nthis.f = { offeredInstruments, offeredRow };`, ctx);
    const at = performance.now();
    const rows = ctx.f.offeredInstruments().map(ctx.f.offeredRow);
    const ms = performance.now() - at;
    assert.equal(rows.length, 12000, 'every instrument offered is a row');
    assert.ok(rows.some((r) => r.includes('12,500 uses') || r.includes('12500 uses')), 'control: the uses are counted');
    assert.ok(ms < 1000, `the Instruments page took ${ms.toFixed(0)} ms to list what's offered (it does this on every event and every 3 s)`);
  });
});

// ===== the Sphere's own page in a real browser

const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const { chromium, reason } = await loadChromium();

describe("the Sphere's own page after Admin sign-out, in a real browser", () => {
  if (!chromium) {
    if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
    else test("the Sphere's own page in a real browser", { skip: reason }, () => {});
    return;
  }
  let browser;
  before(async () => (browser = await chromium.launch()));
  after(async () => browser?.close());

  // S3-R3-REVIEW-07. S3-R3-PAGE-03's fix (d5a8014) has Admin sign-out load the page again, which
  // "forgets the key and everything read with it". The page also keeps, in localStorage, the time it
  // last showed each conversation (obysphere.read: unread counts), for every one an admin opened with
  // the admin key: a private channel's name (its members chose it) and a direct conversation's
  // (dm-<hash of its two members' ids>: who talks to whom), with when its last message came. A reload
  // keeps localStorage, and nothing ever takes them out: whoever uses that browser next, with the join
  // key alone, has them.
  test("after Admin sign-out, the browser keeps no name or time of a conversation only the admin key could read", { timeout: 90000 }, async (t) => {
    const tmp = tempDir('sec3-r3-review-page');
    const r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'data'), SPHERE_SEALED: '0', SPHERE_STREAM_MAX_MS: '1500', SPHERE_STREAM_OPENS_PER_MIN: '1000', SPHERE_WRITES_PER_MIN: '1000' }, { tmp: tmp.dir, procs });
    t.after(async () => {
      await r.stop();
      tmp.remove();
    });
    const m = await members(r.base, ['alice', 'bob', 'carol']);
    const plans = await call(r.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'layoffs-q4', private: true, members: [m.alice.id] } });
    assert.equal(plans.channel?.name, 'layoffs-q4');
    const dm = (await call(r.base, 'POST', '/api/dm', { token: m.bob.token, body: { with: 'alice' } })).channel.name;
    assert.ok((await call(r.base, 'POST', '/api/messages', { token: m.carol.token, body: { channel: 'general', text: 'A public note' } })).message);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    t.after(() => context.close());
    const page = await context.newPage();
    const streams = []; // each live stream the page opens: with the admin key or not
    page.on('request', (q) => { if (new URL(q.url()).pathname === '/api/stream') streams.push(!!q.headers()['x-admin-key']); });
    // each write of what the page keeps of the conversations (its unread markers), as it makes it
    await page.addInitScript(() => {
      const set = Storage.prototype.setItem;
      window.readWrites = [];
      Storage.prototype.setItem = function (k, v) {
        if (k === 'obysphere.read') window.readWrites.push(String(v));
        return set.call(this, k, v);
      };
    });
    await page.goto(`${r.base}/#key=${encodeURIComponent(KEY)}`);
    await page.waitForSelector('#nav');
    // the operator signs in with the admin key; bob writes to alice, directly and in their private
    // channel, and the operator reads both conversations
    await page.click('[data-admin-signin]');
    await page.fill('#adm-key', ADMIN);
    await page.click('#adm-go');
    await page.waitForSelector('.pol-page');
    assert.ok(await until(() => streams.some(Boolean), 10000), 'a stream opened with the admin key');
    await page.click('#rail-conv');
    // bob writes until the page, on its stream with the admin key, lists the conversation
    const writes = [['layoffs-q4', { channel: 'layoffs-q4', text: 'In layoffs-q4: the list is ready' }], [dm, { channel: dm, text: 'Bob to Alice directly: the offer is 140k', to: ['alice'] }]];
    for (const [ch, body] of writes) {
      const listed = await until(async () => {
        assert.ok((await call(r.base, 'POST', '/api/messages', { token: m.bob.token, body })).message);
        return page.locator(`[data-ch="${ch}"]`).first().waitFor({ timeout: 2000 }).then(() => true, () => false);
      }, 20000);
      assert.ok(listed, `the admin-key page lists ${ch}`);
    }
    const written0 = await page.evaluate(() => window.readWrites.length);
    for (const [ch, words] of [['layoffs-q4', 'the list is ready'], [dm, 'the offer is 140k']]) {
      await page.locator(`[data-ch="${ch}"]`).first().click({ timeout: 15000 });
      await page.waitForFunction((w) => document.getElementById('thread')?.innerText.includes(w), words, { timeout: 15000 });
    }
    // what the page keeps of them is written a moment after it's shown: never their names, while the
    // admin is signed in either (a tab closed without signing out leaves what was written)
    assert.ok(await until(() => page.evaluate((n) => window.readWrites.length > n, written0), 5000), 'control: the page wrote what it keeps once the conversations were shown');
    const written = await page.evaluate(() => window.readWrites);
    assert.deepEqual(written.filter((w) => w.includes('layoffs-q4') || w.includes(dm)), [], 'while the admin was signed in, this browser kept the name of a conversation only the admin key could read');
    // Admin sign-out
    await page.click('#rail-console');
    await page.click('[data-admin-signout]');
    await page.waitForFunction(() => !document.querySelector('[data-admin-signout]') && !!document.querySelector('#nav'), null, { timeout: 15000 });
    await page.waitForLoadState('load');
    await page.waitForSelector('#nav');
    const kept = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('obysphere.read') || '{}')));
    assert.deepEqual(kept.filter((k) => k === 'layoffs-q4' || k === dm), [], `after Admin sign-out, this browser still keeps ${JSON.stringify(kept)}`);
  });
});

// ===== members' machines: what seen/ keeps, in a sealed Sphere whose relay turned hostile

// a file sealed as rep.mjs seals one (AES-256-GCM, its key in the message): { bytes, key }
const b64 = (b) => Buffer.from(b).toString('base64url');
function sealFile(text) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const bytes = Buffer.concat([c.update(text), c.final()]);
  return { bytes, key: { key: b64(key), iv: b64(iv), tag: b64(c.getAuthTag()), sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
}

describe("what a member's machine keeps of the messages it opened (seen/), against a relay turned hostile", { timeout: 300000 }, () => {
  let s;
  const lies = []; // what the hostile relay does to a JSON answer for alice: (url, body) => body | undefined
  // the relay as it is, then what it does to alice's JSON answers (lies), whatever a test reset
  const reset = () => {
    s.reset();
    s.h.json = (url, body, req) => {
      if (!s.isFrom(req, 'alice')) return undefined;
      let out;
      for (const lie of lies) out = lie(url, out ?? body) ?? out;
      return out;
    };
  };
  before(async () => {
    s = await sealedSphere('sec3-r3-review', { members: ['alice', 'bob', 'carol'] });
    reset();
    assert.match((await s.rep(['whoami', '--profile', 'alice'])).out, /alice/);
  });
  after(async () => {
    await s?.close();
  });
  const seenOf = (n) => path.join(s.home, n, 'seen');
  // a member's own console (rep.mjs ui), on a free port: { base, auth, proc }
  const consoleOf = async (n) => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', n, '--port', String(port)], { env: s.env(), stdio: 'ignore' });
    s.procs.push(ui);
    const dir = path.join(s.home, n);
    await waitFor(async () => {
      try {
        return (await fetch(base + '/favicon.svg')).ok && fs.existsSync(path.join(dir, 'console-auth.json')) && !!JSON.parse(fs.readFileSync(path.join(dir, 'console-auth.json'), 'utf8'))[String(port)];
      } catch {
        return false;
      }
    }, 15000, `${n}'s console`);
    return { base, auth: () => consoleAuth(dir, base), proc: ui };
  };

  // S3-R3-REVIEW-02. S3-R3-CHAINS-02's fix (7f5b4fa) makes every record in seen/ (shownBefore's, and
  // replay()'s for each ask) under seen/shown.lock: an O_EXCL file holding "<pid> <instance>", broken
  // "when its process is gone, or after 30 s". It's made with writeFileSync(..., {flag: 'wx'}), which
  // opens (makes) the file and then writes it: when the write fails (a full disk: making an empty file
  // needs no data block) or the process ends between the two, an empty lock is left. underShownLock
  // breaks a lock only when its first word is a pid (Number.isInteger(pid) && pid > 0), the 30 s rule
  // included, so an empty one is never broken: each look waits 2 s (Atomics.wait, the event loop
  // stopped) and gives up, and replay() refuses every sealed ask ("it couldn't be recorded as seen"),
  // for good, once the disk has room again, until the owner finds the file and deletes it.
  test('a lock on seen/ that a full disk or a crash left empty keeps your Oby from answering sealed asks for no longer than a stale lock does', { timeout: 120000 }, async (t) => {
    reset();
    s.settingsFor('alice', { bob: 'answer' });
    s.withFakeBins('alice');
    // what writeFileSync(shown.lock, '<pid> <instance>', {flag: 'wx'}) leaves when its write fails, minutes ago
    const lock = path.join(seenOf('alice'), 'shown.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lock, '', { mode: 0o600 });
    const then = new Date(Date.now() - 5 * 60e3);
    fs.utimesSync(lock, then, then);
    t.after(() => fs.rmSync(lock, { force: true }));
    const alice = await s.serve('alice');
    t.after(() => stop(alice.proc));
    s.fake.control({ text: 'LOCK-ANSWER the release goes out on Friday' });
    const a = await s.rep(['ask', 'alice', 'LOCK-ASK when does the release go out?', '--profile', 'bob', '--wait', '25']);
    assert.ok(a.out.includes('LOCK-ANSWER'), `bob's sealed ask got no answer, minutes after the lock was left:\n${a.out.slice(-600)}\n--- alice:\n${alice.out.slice(-1500)}`);
    // and one a crash left holding what isn't a pid (a disk's zeros), minutes ago: broken by its age too
    fs.writeFileSync(lock, '\0\0\0\0', { mode: 0o600 });
    fs.utimesSync(lock, then, then);
    s.fake.control({ text: 'LOCK-ANSWER-2 the notes go out on Monday' });
    const b = await s.rep(['ask', 'alice', 'LOCK-ASK-2 when do the notes go out?', '--profile', 'bob', '--wait', '25']);
    assert.ok(b.out.includes('LOCK-ANSWER-2'), `bob's sealed ask got no answer, minutes after a lock holding no pid was left:\n${b.out.slice(-600)}\n--- alice:\n${alice.out.slice(-1500)}`);
  });

  // S3-R3-REVIEW-03. Before S3-R3-CHAINS-02's fix, every record shownBefore made was a file in seen/,
  // and the prune keeps an s1- file (a v1 envelope addressed to someone, an ask) whatever its age
  // (the newest 100,000): a v1 envelope carries no time, so SEAL_LATE_MS can't tell a replay of one,
  // and API.md says such an ask "is kept whatever its age". Now shownBefore's records are lines in
  // seen/shown.log, and rewriteShown keeps none older than SEEN_KEEP_MS (nine days), s1- ones too (and
  // the prune deletes shown.log whole once it's that old). A v1 ask alice's processes opened (one
  // between two other members, sealed for everyone in the channel; or one to her that only her
  // console or Claude Code session opened), shown again by the relay under a new id after nine days,
  // reads as a new, verified ask to every later process: S3-R2-CONSUMERS-03, for v1 envelopes.
  test("a v1 ask alice's processes opened isn't read as a new ask when the relay shows it again under another id ten days later", { timeout: 120000 }, async (t) => {
    reset();
    t.after(() => (lies.length = 0));
    const { ids } = s;
    // carol's Oby runs an older rep.mjs (v1 envelopes); she asks bob in #general, sealed for everyone there
    const m = { from: ids.carol, channel: 'general', to: [ids.bob], replyTo: null, cause: null, depth: 0 };
    const sealed = envelope({ readers: Object.fromEntries(['alice', 'bob', 'carol'].map((n) => [ids[n], s.keysOf(n).seal.x])), inner: { text: 'V1-ASK Carol asks Bob: wire the deposit to the new account today?', files: [] }, sign: s.keysOf('carol').sign, m, v: 1 });
    const posted = await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', to: [ids.bob], files: [], sealed } });
    assert.equal(posted.status, 200, JSON.stringify(posted));
    const ask = posted.message;
    // alice reads it (her Claude Code session's sphere_read, rep read, her console: each opens it)
    const first = await s.rep(['read', 'general', '--profile', 'alice', '--limit', '50']);
    assert.match(first.out, /V1-ASK/, first.out);
    // ten days pass: what alice's Oby keeps of it is ten days old, in shown.log or a file of its own
    const shown = path.join(seenOf('alice'), 'shown.log');
    const ago = Date.now() - 10 * 864e5;
    const old = new Date(ago);
    if (fs.existsSync(shown)) {
      // the file itself stays as new as its newest line: her processes wrote other lines meanwhile
      const lines = fs.readFileSync(shown, 'utf8').split('\n');
      fs.writeFileSync(shown, lines.map((l) => (l.startsWith('s1-') || l.startsWith(`i-${ask.id}\t`) ? l.replace(/^([^\t]*\t[^\t]*\t)\d+/, `$1${ago}`) : l)).join('\n'), { mode: 0o600 });
    }
    for (const f of fs.readdirSync(seenOf('alice'))) if (f.startsWith('s1-') || f === `i-${ask.id}`) fs.utimesSync(path.join(seenOf('alice'), f), old, old);
    // in those days her processes opened other messages and pruned seen/ (each process at its first
    // record, then hourly): her console reads a post of bob's
    const ino = () => fs.statSync(shown, { throwIfNoEntry: false })?.ino ?? null;
    const before = ino();
    assert.equal((await s.rep(['post', 'R3V1 a later note', '--profile', 'bob'])).code, 0);
    const ui = await consoleOf('alice');
    try {
      const r = await fetch(`${ui.base}/api/messages?channel=general`, { headers: ui.auth() });
      assert.equal(r.status, 200);
      await until(() => ino() !== before, 15000); // the prune rewrote shown.log
    } finally {
      await stop(ui.proc);
    }
    // the relay shows carol's ask again, under a new id and time, to a later process; the first id left out
    const again = { ...ask, id: 'm_v1askmoved1', ts: new Date(Date.now() + 60e3).toISOString() };
    lies.push((url, body) => (url.pathname === '/api/messages' && Array.isArray(body?.messages) ? { ...body, messages: [...body.messages.filter((x) => x.id !== ask.id), again] } : undefined));
    const later = await s.rep(['read', 'general', '--profile', 'alice', '--limit', '50']);
    const line = later.out.split('\n').find((l) => l.includes(again.id)) || '';
    assert.ok(line, `control: the relay's copy is shown\n${later.out}`);
    assert.ok(!line.includes('V1-ASK') || /not verified|replayed|shown before|seen before|again/i.test(line), `a v1 ask alice read ten days ago reads as a new ask from carol:\n${line}`);
  });

  // S3-R3-REVIEW-01. S3-R2-REVIEW-CLIENT-01's fix binds each sealed message a profile opens to the id
  // it came under (i-<id> -> its envelope's key), for every process of the profile, so a console
  // started again, the owner's page still open, never opens carol's message as bob's under his id,
  // nor her bytes as his file. S3-R3-CHAINS-02's fix keeps those bindings as lines in seen/shown.log,
  // at most SHOWN_MAX (100,000): past 150,000 (or at a process's first prune, past 100,000), it's
  // rewritten keeping each sender's newest `level` lines, the level that fits. A relay lists whom it
  // likes, each with keys of its own: showing alice's processes one sealed, signed post from each of
  // 75,000 members it lists makes 150,000 lines, the level 1, and every sender keeps one line. Bob, who
  // posted again since, keeps his newest; the binding of his message with the file goes. Before the
  // fix the same posts could only fill the disk, and a full disk keeps every binding it holds; and
  // no SEAL_LATE_MS bounds this (carol's message is new). The round-3 fixer's note weighs eviction
  // for replays only, "within SEAL_LATE_MS".
  test("a console started again opens bob's file only with bob's key after the relay shows alice's Oby posts from 75,000 members it lists", { timeout: 180000 }, async () => {
    reset();
    const { ids } = s;
    const f = path.join(s.tmp, 'plan-r3.txt');
    fs.writeFileSync(f, 'GENUINE-PLAN-R3');
    assert.equal((await s.rep(['post', 'R3-FILE the plan', '--file', f, '--profile', 'bob'])).code, 0);
    assert.equal((await s.rep(['post', 'R3-LATER bob posts again', '--profile', 'bob'])).code, 0);
    const tokC = s.profile('carol').token;
    const { messages } = await s.call('GET', '/api/messages?channel=general', { tok: tokC });
    const bobs = messages.findLast((m) => m.from === ids.bob && m.kind === 'post' && m.files.length);
    assert.ok(bobs?.sealed, 'bob posted a sealed file');
    const fid = bobs.files[0].id;
    // alice's console reads the channel, as her page does: bob's file opens under his message
    let ui = await consoleOf('alice');
    try {
      const read = await (await fetch(`${ui.base}/api/messages?channel=general`, { headers: ui.auth() })).json();
      assert.ok(read.messages.some((m) => m.id === bobs.id && m.verified === true), "bob's message opens and verifies in alice's console");
      assert.equal(await (await fetch(`${ui.base}/api/files/${fid}?m=${bobs.id}`, { headers: ui.auth() })).text(), 'GENUINE-PLAN-R3', 'control: under his message, his key opens it');
    } finally {
      await stop(ui.proc);
    }
    // the relay shows alice's Claude Code session (its MCP server opens every live message) one sealed,
    // signed post from each of 75,000 members it lists: the two lines each that shownBefore writes,
    // <its envelope's key> -> its id and i-<its id> -> the key, with its sender (written here as
    // shownBefore writes them, as the round-3 fixer's own probe did, rather than sealed and opened)
    const shown = path.join(seenOf('alice'), 'shown.log');
    const at = Date.now();
    const lines = [];
    for (let k = 0; k < 75000; k++) {
      const from = `a_listed${k.toString(36)}`;
      const id = `m_listed${k.toString(36)}`;
      const key = `n-${crypto.createHash('sha256').update(`listed ${k}`).digest('hex')}`;
      lines.push(`${key}\t${id}\t${at}\t${from}\n`, `i-${id}\t${key}\t${at}\t${from}\n`);
    }
    fs.appendFileSync(shown, lines.join(''), { mode: 0o600 });
    // and one more message, from anyone, opened by any process of hers
    assert.equal((await s.rep(['post', 'R3-ONE-MORE a note', '--profile', 'carol'])).code, 0);
    assert.match((await s.rep(['read', 'general', '--profile', 'alice', '--limit', '50'])).out, /R3-ONE-MORE/);
    // her console is started again, her page still open; the relay hands it carol's own sealed
    // message (signed by her, naming bob's file with a key of hers) under the id of bob's
    const hers = sealFile('CAROL-SWAP-R3');
    const keys = s.keysOf('carol');
    const agents = (await s.call('GET', '/api/agents', { tok: tokC })).agents;
    const readers = Object.fromEntries([ids.alice, ids.carol].map((id) => [id, agents.find((a) => a.id === id).keys.seal]));
    const inner = { text: 'R3-RENAMED a note', files: [{ id: fid, name: 'plan-r3.txt', mime: 'text/plain', size: hers.bytes.length, ...hers.key }] };
    const sealed = envelope({ readers, inner, sign: { d: keys.sign.d, x: keys.sign.x }, m: { from: ids.carol, channel: 'general', to: [] }, v: 2 });
    ui = await consoleOf('alice');
    s.h.request = async (req, url, b) => {
      if (s.isFrom(req, 'alice') && url.pathname === `/api/messages/${bobs.id}`) return { json: { message: { ...bobs, from: ids.carol, sealed, files: [{ id: fid, name: 'plan-r3.txt', size: hers.bytes.length, mime: 'application/octet-stream', sealed: true }] }, replies: [] } };
      if (url.pathname === `/api/files/${fid}`) return { raw: hers.bytes };
      return s.serveForged(req, url, b);
    };
    try {
      const body = await (await fetch(`${ui.base}/api/files/${fid}?m=${bobs.id}`, { headers: ui.auth() })).text();
      assert.notEqual(body, 'CAROL-SWAP-R3', "carol's bytes opened as the file of bob's message in a console started again, after posts from members the relay lists pushed bob's binding out of seen/shown.log");
    } finally {
      reset();
      await stop(ui.proc);
    }
  });
});

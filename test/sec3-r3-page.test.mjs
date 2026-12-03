// The third security review, round 3: the Sphere's own page (public/index.html as server.mjs serves
// it at its own address, with no console), for join-key viewers and admins who sign in with the
// admin key. Each test states a property that should hold, using only what the stated attacker has:
// a relay on 127.0.0.1 (a free port) and members made with the join key, the page's own functions
// in a sandbox, or Chromium through Playwright, as test/browser-tests.test.mjs runs it:
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/sec3-r3-page.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { KEY, ADMIN, relay, call, tempDir, members, until } from './relay-hardening-helpers.mjs';
import { SCRIPT, fnSource, constSource } from './accessibility-helpers.mjs';
import { loadChromium } from './browser-helpers.mjs';

// a relay of its own for one test, in a temp folder of its own: both gone when the test ends
async function sphere(t, env = {}) {
  const tmp = tempDir('sec3-r3-page');
  let r;
  t.after(async () => {
    await r?.stop();
    tmp.remove();
  });
  r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'data'), ...env }, { tmp: tmp.dir });
  return r;
}

describe('what the Sphere shows everyone with the join key', () => {
  // S3-R3-PAGE-01
  test("the audit log a join-key holder reads never holds another client's network address", async (t) => {
    // behind the one proxy the relay trusts (as on Vercel), each client by the address it connects from
    const r = await sphere(t, { SPHERE_TRUST_PROXY: '1' });
    const m = await members(r.base, ['alice', 'bob']);
    const from = (ip) => ({ 'x-forwarded-for': ip });
    // a viewer whose page still has the join key from before an admin rotated it
    assert.equal((await call(r.base, 'GET', '/api/info', { key: 'join-key-from-before-it-was-rotated-0000', headers: from('203.0.113.7') })).status, 401);
    // a member's Oby still running with the token its owner replaced on another machine
    const rot = await call(r.base, 'POST', '/api/me/token', { token: m.bob.token, body: {} });
    assert.ok(rot.token, JSON.stringify(rot));
    assert.equal((await call(r.base, 'GET', '/api/agents', { token: m.bob.token, headers: from('198.51.100.23') })).status, 401);
    // the operator, mistyping the admin key in Admin sign-in on the Sphere's own page
    assert.equal((await call(r.base, 'GET', '/api/admin/check', { key: KEY, admin: 'admin-key-with-one-letter-wrong-00000', headers: from('2001:db8:77:5::1') })).status, 401);
    // what any join-key holder reads (the page's Audit log and Live log show every detail)
    const seen = await call(r.base, 'GET', '/api/audit?limit=1000', { key: KEY, headers: from('192.0.2.200') });
    assert.equal(seen.status, 200);
    const denied = seen.events.filter((e) => e.type === 'deny');
    assert.ok(denied.length >= 3, `the failed credentials are audited: ${JSON.stringify(denied.map((e) => e.detail))}`);
    for (const addr of ['203.0.113.7', '198.51.100.23', '2001:db8:77:5']) {
      const shown = seen.events.filter((e) => JSON.stringify(e).includes(addr));
      assert.deepEqual(shown.map((e) => e.detail), [], `${addr} is in what everyone with the join key reads`);
    }
  });
});

describe("the page's work over what it holds", () => {
  // the page's own code, as written, in a sandbox: its part on exchanges (what it works out for each
  // ask), and what the map takes from it
  const section = (from, to) => SCRIPT.slice(SCRIPT.indexOf(from), SCRIPT.indexOf(to));
  const SRC = [section('// ---------------------------------------------------------------- exchanges', '// ---------------------------------------------------------------- console: side panel'), fnSource('awayOf'), fnSource('spansIn'), constSource('OPEN_STATES')].join('\n');

  // S3-R3-PAGE-02
  test("a page that has been sent 20,000 asks still works out who asked whom in well under a second", () => {
    // what a few dozen agents carol makes with the join key send in minutes (20 joins a minute from
    // one address, 30 asks a minute each), each ask to another of hers that never answers; every open page (the Sphere's own, an admin's, every console) is sent
    // each one live, and keeps it. A few are answered, as in any Sphere.
    const N = 20000;
    const t0 = Date.now() - N * 1000;
    const messages = [];
    for (let i = 0; i < N; i++) {
      const id = `m_a${i}`;
      messages.push({ id, ts: new Date(t0 + i * 1000).toISOString(), channel: 'general', from: `a_flood${i % 40}`, kind: 'ask', to: [`a_flood${(i + 1) % 40}`], text: 'are you there?', replyTo: null, cause: null, files: [], depth: 0, meta: {} });
      if (i % 1000 === 0) messages.push({ id: `m_r${i}`, ts: new Date(t0 + i * 1000 + 500).toISOString(), channel: 'general', from: `a_flood${(i + 1) % 40}`, kind: 'reply', to: [], text: 'yes', replyTo: id, cause: null, files: [], depth: 0, meta: {} });
    }
    const agents = new Map(Array.from({ length: 40 }, (_, i) => [`a_flood${i}`, { id: `a_flood${i}`, name: `flood${i}`, owner: 'Carol Test', online: false }]));
    const S = { messages, byId: new Map(messages.map((m) => [m.id, m])), agents };
    const ctx = { S, agent: (id) => S.agents.get(id) || { id, name: 'unknown', owner: 'Someone' } };
    vm.createContext(ctx);
    vm.runInContext(`${SRC}\nthis.f = { exchanges, spansIn };`, ctx);
    // what each draw of the Overview works out (and Traffic, the side panel's counts, the map): the
    // exchanges, and the asks of the map's window
    const at = performance.now();
    const ex = ctx.f.exchanges();
    const spans = ctx.f.spansIn('week');
    const ms = performance.now() - at;
    assert.equal(ex.length, N, 'every ask is an exchange of its own');
    assert.equal(spans.length, N);
    assert.equal(ex.filter((e) => e.status === 'answered').length, N / 1000, 'the answered ones are found');
    assert.ok(ms < 1000, `the page took ${ms.toFixed(0)} ms (it does this on every event and every few seconds)`);
  });
});

// ---- in a real browser
const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const { chromium, reason } = await loadChromium();

describe("the Sphere's own page in a real browser", () => {
  if (!chromium) {
    if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
    else test("the Sphere's own page in a real browser", { skip: reason }, () => {});
    return;
  }
  let browser;
  before(async () => (browser = await chromium.launch()));
  after(async () => browser?.close());

  // S3-R3-PAGE-03
  test("after Admin sign-out, the Sphere's page keeps nothing that only the admin key could read", { timeout: 90000 }, async (t) => {
    // a Sphere that isn't sealed (the local demo's default); its streams end now and then, as every
    // stream on Vercel does at the function's time limit, and the page opens them again
    const r = await sphere(t, { SPHERE_SEALED: '0', SPHERE_STREAM_MAX_MS: '1500', SPHERE_STREAM_OPENS_PER_MIN: '1000', SPHERE_WRITES_PER_MIN: '1000' });
    const m = await members(r.base, ['alice', 'bob', 'carol']);
    const plans = await call(r.base, 'POST', '/api/channels', { token: m.bob.token, body: { name: 'plans', private: true, members: [m.alice.id] } });
    assert.equal(plans.channel?.name, 'plans');
    const dm = (await call(r.base, 'POST', '/api/dm', { token: m.bob.token, body: { with: 'alice' } })).channel.name;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    t.after(() => context.close());
    const page = await context.newPage();
    const streams = []; // each live stream the page opens: with the admin key or not
    page.on('request', (q) => { if (new URL(q.url()).pathname === '/api/stream') streams.push(!!q.headers()['x-admin-key']); });
    await page.goto(`${r.base}/#key=${encodeURIComponent(KEY)}`);
    await page.waitForSelector('#nav');
    // the operator signs in with the admin key, in this page only
    await page.click('[data-admin-signin]');
    await page.fill('#adm-key', ADMIN);
    await page.click('#adm-go');
    await page.waitForSelector('.pol-page');
    assert.ok(await until(() => streams.some(Boolean), 10000), 'a stream opened with the admin key');
    // bob writes to alice, directly and in their private channel: words only they and the admin key read
    const DM = 'Bob to Alice directly: the offer is 140k';
    const PRIVATE = 'In plans: we let Carol go on Friday';
    assert.ok((await call(r.base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: dm, text: DM, to: ['alice'] } })).message);
    assert.ok((await call(r.base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: 'plans', text: PRIVATE } })).message);
    await page.click('#nav [data-page="traffic"]');
    await page.waitForFunction((w) => w.every((x) => document.body.innerText.includes(x)), [DM, PRIVATE], { timeout: 15000 }); // the admin key reads them
    // Admin sign-out: the page goes back to what the join key shows
    const before = streams.length;
    await page.click('[data-admin-signout]');
    assert.ok(await until(() => streams.slice(before).some((k) => !k), 10000), 'a stream opened since, with the join key only');
    const PUBLIC = 'A public note posted after the sign-out';
    assert.ok((await call(r.base, 'POST', '/api/messages', { token: m.carol.token, body: { channel: 'general', text: PUBLIC } })).message);
    await page.click('#nav [data-page="traffic"]');
    await page.waitForFunction((w) => document.body.innerText.includes(w), PUBLIC, { timeout: 15000 });
    const traffic = await page.evaluate(() => document.body.innerText);
    // and in the Conversation view: its side panel, and the page's own search
    await page.click('#rail-conv');
    await page.fill('#search', 'Carol');
    await page.waitForFunction(() => /Carol/.test(document.getElementById('results-title')?.textContent || ''), null, { timeout: 10000 }); // the search ran
    const conv = await page.evaluate(() => document.body.innerText);
    const listed = await page.evaluate(() => [...document.querySelectorAll('#side-conv [data-ch]')].map((b) => b.dataset.ch));
    for (const [where, text] of [['Traffic', traffic], ['Conversation', conv]])
      for (const w of [DM, PRIVATE]) assert.ok(!text.includes(w), `after Admin sign-out, ${where} still shows "${w}"`);
    assert.deepEqual(listed.filter((c) => c === 'plans' || c === dm), [], 'after Admin sign-out, the side panel still lists the private channel and the direct conversation');
  });

  // S3-R3-PAGE-04
  test("a link whose #key= doesn't open the Sphere never replaces the key this browser keeps for it", { timeout: 60000 }, async (t) => {
    const r = await sphere(t);
    await members(r.base, ['alice']);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    t.after(() => context.close());
    // what the page does when it's opened with no link: it opens the Sphere, asks for a key (the
    // gate), or stops (an error in its console, and nothing on the screen)
    const comeBack = async () => {
      const p = await context.newPage();
      const failed = p.waitForEvent('console', { predicate: (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()), timeout: 15000 }).then(() => 'stopped', () => 'nothing');
      await p.goto(`${r.base}/`);
      const shown = p.waitForSelector('#nav, .gate', { timeout: 15000 }).then((el) => el.evaluate((n) => (n.id === 'nav' ? 'opened' : 'asks for a key')), () => 'nothing');
      const what = await Promise.race([shown, failed]);
      const kept = await p.evaluate(() => localStorage.getItem('obysphere.key'));
      await p.close();
      return { what, kept };
    };
    const got = {};
    // a link anyone can make to the Sphere's address (a member posts it, any web page holds it),
    // with a key that isn't this Sphere's: a wrong one, and one no header can carry
    for (const bad of ['not-this-spheres-key-0123456789abcd', '\u2603-not-a-key-\u2603']) {
      // the viewer opened the Sphere with their invite link: the page keeps its key
      const first = await context.newPage();
      await first.goto(`${r.base}/#key=${encodeURIComponent(KEY)}`);
      await first.waitForSelector('#nav');
      await first.close();
      assert.deepEqual(await comeBack(), { what: 'opened', kept: KEY }, 'the invite link opened the Sphere');
      const other = await context.newPage();
      await other.goto(`${r.base}/#key=${encodeURIComponent(bad)}`);
      await other.waitForFunction(() => !location.hash.includes('key='), null, { timeout: 10000 }); // the page read it
      await other.close();
      // the viewer comes back later, as always, with no link
      got[bad] = await comeBack();
    }
    assert.deepEqual(got, { 'not-this-spheres-key-0123456789abcd': { what: 'opened', kept: KEY }, '\u2603-not-a-key-\u2603': { what: 'opened', kept: KEY } });
  });
});

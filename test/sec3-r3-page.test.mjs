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
});

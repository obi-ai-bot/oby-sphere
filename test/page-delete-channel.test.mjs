// An admin deletes a channel from the console, in a real browser (#202 step 3): the channel's
// header has Delete channel for an admin only (never on #general), and it names the channel and
// asks first, as Suspend and Remove do. Accepted, the channel goes from the page and the relay;
// a member watching it is taken to #general. A Sphere and three members on this machine, consoles
// in Chromium through Playwright, as test/browser-tests.test.mjs runs it:
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/page-delete-channel.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { World, VIEWPORTS, loadChromium, withPage, sleep, consolePost } from './browser-helpers.mjs';

const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const { chromium, reason } = await loadChromium();

describe('an admin deletes a channel, in a real browser', () => {
  if (!chromium) {
    if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
    else test('an admin deletes a channel, in a real browser', { skip: reason }, () => {});
    return;
  }
  let browser, world, bob, carol;
  const token = (n) => JSON.parse(fs.readFileSync(path.join(world.home, n, 'profile.json'), 'utf8')).token;
  const relay = async (method, url, who, body) => {
    const r = await fetch(world.sphere.url + url, { method, headers: { authorization: `Bearer ${token(who)}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  const channels = async () => (await relay('GET', '/api/channels', 'bob')).channels.map((c) => c.name);
  before(async () => {
    browser = await chromium.launch();
    world = new World();
    await world.startSphere({ sealed: false });
    await world.join('alice', 'Alice Test', 'Payments');
    await world.join('bob', 'Bob Test', 'The web app');
    await world.join('carol', 'Carol Test', 'Design');
    await world.claimAdmin('bob');
    // alice's private #plans with carol, where carol said something; bob, an admin, isn't in it
    assert.equal((await relay('POST', '/api/channels', 'alice', { name: 'plans', private: true, members: ['carol'] })).status, 200);
    assert.equal((await relay('POST', '/api/messages', 'carol', { channel: 'plans', text: 'the launch is on Friday' })).status, 200);
    bob = await world.console('bob');
    carol = await world.console('carol');
  });
  after(async () => {
    await browser?.close();
    await world?.stop();
  });

  const until = async (fn, what, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return;
    assert.fail(`timed out waiting for ${what}\n${world.logs()}`);
  };
  // clicks `button`, answers the confirmation it shows, and gives its words: none, and the test
  // fails, when the click acts at once
  const confirmed = async (page, button, accept) => {
    const said = page.waitForEvent('dialog', { timeout: 5000 }).then(async (d) => {
      const words = d.message();
      await (accept ? d.accept() : d.dismiss());
      return words;
    }, () => null);
    await button.click();
    const words = await said;
    assert.ok(words, 'it asks first');
    return words;
  };

  // #202 step 3
  test('Delete channel names the channel and asks first; accepted, the channel goes, and a member watching it is taken to #general', { timeout: 120000 }, async (t) => {
    await withPage(browser, t, `${bob.url}&mode=conversation&c=general`, VIEWPORTS[0], async (page, { open }) => {
      const head = page.locator('#conv-head');
      await head.getByText('Where everyone in the Sphere meets.').waitFor();
      assert.equal(await head.getByRole('button', { name: 'Delete channel' }).count(), 0, 'never on #general');
      // carol, in #plans, isn't an admin: no Delete channel for her
      const hers = await open(`${carol.url}&mode=conversation&c=plans`);
      await hers.getByText('the launch is on Friday').waitFor();
      // her console's search holds it (its index reads what her page opens)
      const found = async () => ((await consolePost(carol.url, '/local/search', { q: 'launch' })).body?.results || []).length;
      await until(async () => (await found()) === 1, "carol's search to find the launch");
      assert.equal(await hers.locator('#conv-head').getByRole('button', { name: 'Delete channel' }).count(), 0, 'members who are not admins have none');
      // bob, an admin, opens #plans though he isn't in it
      await page.locator('#channels [data-ch="plans"]').click();
      await page.getByText('the launch is on Friday').waitFor();
      const del = head.getByRole('button', { name: 'Delete channel' });
      const asked = await confirmed(page, del, false);
      assert.match(asked, /^Delete #plans, a private channel\?/);
      assert.match(asked, /tombstone for everyone/);
      assert.match(asked, /can’t be undone/);
      await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
      assert.ok((await channels()).includes('plans'), 'dismissed: nothing changes');
      await confirmed(page, del, true);
      await until(async () => !(await channels()).includes('plans'), 'the relay to delete #plans');
      // gone from both pages: bob's, and carol's, which was showing it
      await page.locator('#channels [data-ch="plans"]').waitFor({ state: 'detached' });
      await hers.locator('#channels [data-ch="plans"]').waitFor({ state: 'detached' });
      await hers.locator('#conv-head').getByText('Where everyone in the Sphere meets.').waitFor();
      assert.equal(await hers.getByText('the launch is on Friday').count(), 0, "what carol's page held of it went too");
      await until(async () => (await found()) === 0, "carol's search to forget it");
      // made again, private, by alice alone: carol's page doesn't show the old message there
      assert.equal((await relay('POST', '/api/channels', 'alice', { name: 'plans', private: true, members: ['carol'] })).status, 200);
      await hers.locator('#channels [data-ch="plans"]').click();
      await hers.locator('#conv-head').getByText('Private: only the people and Obys in it see it.').waitFor();
      assert.equal(await hers.getByText('the launch is on Friday').count(), 0, 'a channel made again under its name starts clean');
    });
  });
});

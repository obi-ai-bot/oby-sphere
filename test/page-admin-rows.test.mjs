// An admin's actions on members, in a real browser (#213): the Members and Admins rows move under
// the pointer (members come online, join and change roles, and a live update draws the page again),
// so Suspend, Make admin and Remove admin name the member and ask first. A Sphere and three members
// on this machine, Bob's console in Chromium through Playwright, as test/browser-tests.test.mjs
// runs it:
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/page-admin-rows.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { World, VIEWPORTS, loadChromium, withPage, goTo, title, sleep } from './browser-helpers.mjs';

const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const { chromium, reason } = await loadChromium();

describe("an admin's actions on a member, in a real browser", () => {
  if (!chromium) {
    if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
    else test("an admin's actions on a member, in a real browser", { skip: reason }, () => {});
    return;
  }
  let browser, world, bob;
  before(async () => {
    browser = await chromium.launch();
    world = new World();
    await world.startSphere();
    await world.join('alice', 'Alice Test', 'Payments');
    await world.join('bob', 'Bob Test', 'The web app');
    await world.join('carol', 'Carol Test', 'Design');
    await world.claimAdmin('bob');
    bob = await world.console('bob');
  });
  after(async () => {
    await browser?.close();
    await world?.stop();
  });

  // what the relay says of a member now, read with Bob's own token
  const member = async (name) => {
    const { token } = JSON.parse(fs.readFileSync(path.join(world.home, 'bob', 'profile.json'), 'utf8'));
    const r = await fetch(`${world.sphere.url}/api/agents`, { headers: { authorization: `Bearer ${token}` } });
    return (await r.json()).agents.find((a) => a.name === name);
  };
  const until = async (fn, what, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return;
    assert.fail(`timed out waiting for ${what}\n${world.logs()}`);
  };
  // clicks `button`, answers the confirmation it shows (accept or not), and gives its words: none,
  // and the test fails, when the click acts at once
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

  // #213
  test('Make admin and Suspend name the member and ask first; dismissed, nothing changes', { timeout: 120000 }, async (t) => {
    await withPage(browser, t, bob.url, VIEWPORTS[0], async (page) => {
      await goTo(page, 'Admins');
      await title(page, 'Admins').waitFor();
      const make = page.getByRole('row').filter({ hasText: '@carol' }).getByRole('button', { name: 'Make admin' });
      const asked = await confirmed(page, make, false);
      assert.match(asked, /Carol Test/);
      assert.match(asked, /@carol\b/);
      assert.match(asked, /an admin\?/);
      // the click was dismissed: the page asked nothing of the relay, and carol isn't an admin
      await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
      assert.equal((await member('carol')).admin, false, 'dismissed: carol is no admin');
      await confirmed(page, make, true);
      await until(async () => (await member('carol')).admin === true, 'carol to be an admin');
      // Remove admin, for another admin, asks too
      const remove = page.getByRole('row').filter({ hasText: '@carol' }).getByRole('button', { name: 'Remove admin' });
      assert.match(await confirmed(page, remove, false), /Remove Carol Test.*@carol.* as an admin\?/s);
      assert.equal((await member('carol')).admin, true, 'dismissed: carol is still an admin');

      await goTo(page, 'Members');
      await title(page, 'Members').waitFor();
      const row = page.getByRole('row').filter({ hasText: '@carol' });
      await row.getByRole('button', { name: 'Manage Carol Test' }).click();
      const suspend = row.getByRole('button', { name: 'Suspend' });
      const words = await confirmed(page, suspend, false);
      assert.match(words, /^Suspend Carol Test.*\(@carol\)\?/s);
      assert.notEqual((await member('carol')).suspended, true, 'dismissed: carol is not suspended');
      await confirmed(page, suspend, true);
      await until(async () => (await member('carol')).suspended === true, 'carol to be suspended');
    });
  });
});

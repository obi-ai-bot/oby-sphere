// The console's Instruments page, in a real browser, for an instrument that waits for its owner's
// OK (#205): Chromium through Playwright, at desktop and phone width, with the World of
// test/browser-helpers.mjs (a sealed Sphere on this machine, fake runtimes, no network). A command
// instrument appears in alice's instruments folder while her Oby runs: Yours lists it as waiting,
// opens to its file, what it runs and that program's text (characters that show as nothing shown
// as their code), passes axe-core's WCAG 2.2 AA checks without scrolling sideways, and alice's
// Approve offers it. Skips without Playwright, as test/browser-tests.test.mjs does; with
// OBYSPHERE_BROWSER_TESTS=1 it fails instead.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { VIEWPORTS, World, loadChromium, loadAxe, withPage, title, goTo, noSidewaysScroll, until, axeViolations } from './browser-helpers.mjs';

const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const EACH = { timeout: 90000 };
const { chromium, reason } = await loadChromium();
const axe = loadAxe();

if (!chromium) {
  if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
  else test('an instrument that waits, in the console', { skip: reason }, () => {});
} else {
  describe('an instrument that waits for its owner’s OK, in the console', () => {
    let browser, world, alice;
    const dir = () => path.join(world.home, 'alice', 'instruments');
    const put = (name, text) => {
      fs.mkdirSync(dir(), { recursive: true });
      fs.writeFileSync(path.join(dir(), name), text, { mode: 0o600 });
    };
    const offered = async (name) => {
      const r = await fetch(`${world.sphereUrl}/api/agents`, { headers: { authorization: `Bearer ${JSON.parse(fs.readFileSync(path.join(world.home, 'bob', 'profile.json'), 'utf8')).token}` } });
      return ((await r.json()).agents || []).find((a) => a.name === 'alice')?.declared?.instruments?.some((i) => i.name === name);
    };

    before(async () => {
      browser = await chromium.launch();
      world = new World();
      world.fake.control({ text: 'fake answer' });
      const sphere = await world.startSphere();
      world.sphereUrl = sphere.url;
      await world.join('alice', 'Alice Test', 'Knows the release notes');
      await world.join('bob', 'Bob Test', 'Knows the payments service');
      alice = await world.console('alice', { serve: true });
    });
    after(async () => {
      try {
        await browser?.close();
      } finally {
        await world?.stop();
      }
    });

    for (const vp of VIEWPORTS) {
      // #205: what appeared in alice's instruments folder was offered at once; now it waits, and
      // her console shows what it is before her OK
      test(`at ${vp.name} width, Yours shows what waits (its file and what it runs) and offers it once approved`, EACH, async (t) => {
        const name = `waits-${vp.name}`;
        put(`${name}.mjs`, 'console.log("hello")\n');
        put(`${name}.md`, `---\nname: ${name}\ndescription: Says hello.\nkind: command\nrun: [node, ./${name}.mjs]\n---\nSays hello.​\n`);
        await run(t, vp, async (page) => {
          await title(page, 'Overview').waitFor();
          await goTo(page, 'Instruments');
          const row = page.locator('.inst-row').filter({ hasText: name });
          await row.getByText('Waits for your OK').waitFor();
          await row.getByRole('button', { name: new RegExp(`^${name}\\b`) }).click();
          const file = row.getByRole('region', { name: `${name}: its file` }).first();
          await file.waitFor();
          const shown = await file.textContent();
          assert.ok(shown.includes(`run: [node, ./${name}.mjs]`), shown);
          assert.ok(shown.includes('Says hello.⟨U+200B⟩'), `a character that shows as nothing is shown as its code: ${shown}`);
          await row.getByText(path.join(dir(), `${name}.mjs`)).waitFor(); // what it runs
          await row.getByText('console.log("hello")').waitFor(); // and that program's text
          await noSidewaysScroll(page, vp, `${name}, open`);
          if (axe.source) assert.deepEqual(await axeViolations(page, axe.source), [], `${name}, open: WCAG 2.2 AA`);
          assert.ok(!(await offered(name)), 'not offered while it waits');
          await row.getByRole('button', { name: `Approve ${name}` }).click();
          await row.getByText(/^Offered/).waitFor();
          await until(() => offered(name), `${name} offered once approved`);
        });
      });
    }

    const run = (t, vp, fn) => withPage(browser, t, alice.url, vp, fn).catch((e) => {
      e.message += `\n${world.logs()}`;
      throw e;
    });
  });
}

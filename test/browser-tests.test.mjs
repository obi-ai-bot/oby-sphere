// The console (public/index.html) in a real browser: Chromium through Playwright, at desktop and
// phone width. A sealed Sphere and three members run on this machine: alice, whose console most
// flows drive; bob, an admin; and carol, who is in none of their conversations and whose Oby is
// offline. Their Obys answer with fake runtimes (test/fake-runtimes.mjs), gh is a fake
// (test/fake-gh.mjs), and so are the phone's ntfy server and Slack: no model and no network. Each
// flow also checks that no page logged an error and that nothing scrolls sideways. At each width,
// axe-core then checks every page and the main dialogs against WCAG 2.2 AA.
//
// Playwright and axe-core are installed only for these tests, never as dependencies (CONTRIBUTING.md):
//   npm install --no-save playwright@<version> axe-core@<version>   (the versions in test/browser-helpers.mjs)
//   npx playwright install chromium
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/browser-tests.test.mjs
// Without Playwright the file skips, and without axe-core its accessibility checks skip, saying
// why; with OBYSPHERE_BROWSER_TESTS=1 they fail instead, so CI can't skip them by accident.
//
// A new flow is a few lines on the helpers: World (the machine, and an answering session's own
// tools with world.session), withPage (a page, and more pages with open), goTo (the side panel),
// switchView, noSidewaysScroll, until and axeViolations. Find things by role, label or text.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAYWRIGHT_VERSION, AXE_VERSION, VIEWPORTS, World, loadChromium, loadAxe, withPage, title, sidePanel, goTo, hasPage, switchView, noSidewaysScroll, startFakeHooks, until, axeViolations, consolePost } from './browser-helpers.mjs';
import { makeFakeRuntimes } from './fake-runtimes.mjs';

const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const ANSWER = 'Here is my answer, from a fake runtime on this machine.';
const EACH = { timeout: 90000 }; // each flow; every wait inside it gives up sooner
const VERSION_TEST = 'CI and CONTRIBUTING.md install the Playwright and axe-core versions these tests name';
const { chromium, reason } = await loadChromium();
const axe = loadAxe();
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test(VERSION_TEST, () => {
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  assert.equal(/PLAYWRIGHT_VERSION: '([^']+)'/.exec(read('.github/workflows/ci.yml'))?.[1], PLAYWRIGHT_VERSION);
  assert.equal(/AXE_VERSION: '([^']+)'/.exec(read('.github/workflows/ci.yml'))?.[1], AXE_VERSION);
  assert.deepEqual([...read('CONTRIBUTING.md').matchAll(/playwright@(\S+)/g)].map((m) => m[1]), [PLAYWRIGHT_VERSION]);
  assert.deepEqual([...read('CONTRIBUTING.md').matchAll(/axe-core@(\S+)/g)].map((m) => m[1]), [AXE_VERSION]);
});

if (!chromium) {
  if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
  else test('the console in a real browser', { skip: reason }, () => {});
} else {
  // A filter that leaves the browser tests out skips their before() and after(); the file must
  // still end on its own, with no Chromium or temp folder left behind.
  test('a run that filters out the browser tests ends on its own', { timeout: 60000 }, async () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // a run of its own, not a child of this one
    // the file itself, not under `node --test`, so the kill below reaches it (and its Chromium); in
    // TAP, which Node 24 and later no longer print by default when the output isn't a terminal
    const child = spawn(process.execPath, ['--test-reporter', 'tap', '--test-name-pattern', `^${VERSION_TEST}$`, fileURLToPath(import.meta.url)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    const [code, signal] = await new Promise((resolve) => child.on('close', (c, s) => resolve([c, s])));
    clearTimeout(timer);
    assert.equal(signal, null, `the filtered run was still going after 30 s:\n${out.slice(-2000)}`);
    assert.equal(code, 0, out.slice(-2000));
    assert.match(out, /# pass 1\b/, out.slice(-2000));
  });

  describe('the console in a real browser', () => {
    let browser, world, sphere, hooks, alice, bob, carol;
    const run = (t, url, vp, fn) => withPage(browser, t, url, vp, fn).catch((e) => {
      e.message += `\n${world.logs()}`;
      throw e;
    });

    before(async () => {
      browser = await chromium.launch();
      world = new World();
      world.fake.control({ text: ANSWER });
      hooks = await startFakeHooks();
      sphere = await world.startSphere();
      await world.join('alice', 'Alice Test', 'Knows the release notes');
      await world.join('bob', 'Bob Test', 'Knows the payments service');
      await world.join('carol', 'Carol Test', 'Knows the design system');
      // Bob's Oby is an admin of the Sphere; Alice's and Carol's are members
      await world.claimAdmin('bob');
      // Obys you haven't listed wait for you by default: here Bob's and Alice's Obys answer them,
      // and Alice's waits for her on asks from Bob (Waiting for you)
      world.editSettings('bob', (s) => (s.access.default = 'answer'));
      world.editSettings('alice', (s) => Object.assign(s.access, { default: 'answer', agents: { bob: 'approve' } }));
      await world.serve('bob');
      alice = await world.console('alice', { serve: true });
      bob = await world.console('bob');
      // Carol's console runs, but her Oby doesn't: it's offline, as a member often is
      carol = await world.console('carol');
    });
    after(async () => {
      try {
        await browser?.close();
      } finally {
        await hooks?.close();
        await world?.stop();
        await (await exportSphere?.catch(() => null))?.world.stop();
        await (await compareSphere?.catch(() => null))?.world.stop();
      }
    });

    // #140: a Sphere of its own for Ask several, with three Obys online that each answer in their own
    // words (a fake runtime each), and Dora's offline. Made the first time a flow needs it.
    let compareSphere = null;
    const COMPARE_ANSWERS = {
      bob: ['The fee rounding drops a cent on large refunds.', '- src/payments/fees.mjs:40 high: rounding drops a cent on refunds over 1,000', 'verdict: changes'],
      carol: ['Looks right, with one risk in the order of operations.', '- src/payments/fees.mjs:43 medium: the fee is rounded before the currency is known', 'verdict: comment'],
      sam: ['The ledger entries match. Nothing blocking.', 'verdict: approve'],
    };
    const compareWorld = () =>
      (compareSphere ??= (async () => {
        const w = new World();
        await w.startSphere({ name: 'Compare Sphere' });
        for (const [n, owner] of [['alice', 'Alice Test'], ['bob', 'Bob Test'], ['carol', 'Carol Test'], ['sam', 'Sam Test'], ['dora', 'Dora Test']]) await w.join(n, owner, 'Reviews payments');
        for (const n of ['bob', 'carol', 'sam']) {
          const fake = makeFakeRuntimes(path.join(w.tmp, `bin-${n}`));
          fake.control({ text: COMPARE_ANSWERS[n].join('\n\n') });
          const prof = path.join(w.home, n, 'profile.json');
          fs.writeFileSync(prof, JSON.stringify({ ...JSON.parse(fs.readFileSync(prof, 'utf8')), claudeBin: fake.claude }), { mode: 0o600 });
          w.editSettings(n, (s) => (s.access.default = 'answer'));
          await w.serve(n);
        }
        return { world: w, console: await w.console('alice') };
      })());

    // #141: a Sphere of its own, not sealed, with more than 1,000 events (two members' posts,
    // through the API), for the Audit log's Export all. Made the first time a flow needs it.
    let exportSphere = null;
    const exportWorld = () =>
      (exportSphere ??= (async () => {
        const w = new World();
        const s = await w.startSphere({ name: 'Audit Export Sphere', sealed: false });
        const tokens = [];
        for (const name of ['dana', 'eli']) {
          const r = await fetch(`${s.url}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sphere-key': s.key }, body: JSON.stringify({ name, owner: name }) });
          tokens.push((await r.json()).token);
        }
        const post = (i) => fetch(`${s.url}/api/messages`, { method: 'POST', headers: { authorization: `Bearer ${tokens[i % 2]}`, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'general', text: `Note ${i}` }) });
        for (let i = 0; i < 1100; i += 50) for (const r of await Promise.all(Array.from({ length: 50 }, (_, j) => post(i + j)))) assert.equal(r.status, 200);
        // the log is read in a member's console: the Sphere's own page shows nothing inside (#193)
        await w.join('alice', 'Alice Test', 'Keeps the audit log');
        const member = await w.console('alice');
        return { world: w, sphere: s, console: member };
      })());

    for (const vp of VIEWPORTS) {
      describe(`at ${vp.name} width (${vp.viewport.width}×${vp.viewport.height})`, () => {
        test("the Sphere's front door: its name and how to join, nothing of what goes on inside; a member's console reaches each page", EACH, async (t) => {
          // the invite link opens the front door (#193): a closed space shows only its name, its
          // sealing, how to join and where members go
          await run(t, `${sphere.url}/#key=${encodeURIComponent(sphere.key)}`, vp, async (page) => {
            await page.getByRole('heading', { name: sphere.name, level: 1 }).waitFor();
            await page.getByText('Sealed · invite only').waitFor();
            await until(async () => new URL(page.url()).hash === '', 'the key out of the address bar');
            const joinCmd = page.locator('pre').filter({ hasText: /^obysphere join "/ });
            assert.ok((await joinCmd.textContent()).includes(`#key=${sphere.key}`), 'the join carries the link');
            // one way to join at a time: Antigravity and the terminal wait behind their tabs, and arrows move between them
            assert.equal(await joinCmd.isVisible(), false, 'Claude Code’s way first');
            await page.getByRole('tab', { name: 'With Claude Code' }).focus();
            await page.keyboard.press('ArrowRight');
            assert.equal(await page.getByRole('tab', { name: 'With Antigravity' }).getAttribute('aria-selected'), 'true');
            assert.equal(await joinCmd.isVisible(), false, 'terminal still hidden while on Antigravity');
            await page.keyboard.press('ArrowRight');
            await joinCmd.waitFor();
            assert.equal(await page.getByRole('tab', { name: 'In a terminal' }).getAttribute('aria-selected'), 'true');
            await page.getByRole('heading', { name: 'Already a member?', level: 2 }).waitFor();
            for (const gone of ['Overview', 'Members', 'Traffic', 'Audit log', 'Carol Test', '@carol', 'Admin sign-in']) assert.equal(await page.getByText(gone, { exact: false }).count(), 0, `no ${gone}`);
            await noSidewaysScroll(page, vp, 'the front door');
          });
          // without the link: a private Obysphere, and nothing about this one
          await run(t, `${sphere.url}/`, vp, async (page) => {
            await page.getByRole('heading', { name: 'A private Obysphere', level: 1 }).waitFor();
            await page.getByRole('textbox', { name: 'Have an invite link? Open it, or paste it here.' }).waitFor();
            assert.equal(await page.getByText(sphere.name).count(), 0, 'not even its name');
            await noSidewaysScroll(page, vp, 'the front door without a link');
          });
          // what goes on inside is in a member's console
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            // Carol's Oby is offline: Overview counts it, and the map says so (on a phone, only to a screen reader)
            await page.getByRole('button', { name: /^Obys online 2\/ 3$/ }).waitFor();
            const carolOnMap = page.getByRole('group', { name: 'Map' }).getByRole('listitem', { name: 'Carol Test’s Oby' });
            await carolOnMap.waitFor();
            await until(async () => /\bOffline\b/.test(await carolOnMap.ariaSnapshot()), 'the map to say Carol’s Oby is offline');
            await page.getByRole('log', { name: 'Live log' }).waitFor();
            await noSidewaysScroll(page, vp, 'Overview');
            // a member who isn't an admin: their own pages, no admin's, and no admin key typed in
            for (const name of ['Your Oby', 'Settings']) assert.equal(await hasPage(page, name), true, name);
            for (const name of ['Policy', 'Admins', 'Admin sign-in', 'Join']) assert.equal(await hasPage(page, name), false, `no ${name}`);
            const pages = [
              ['Traffic', 'Traffic', () => page.getByText(/^\d+ exchanges?\b/)],
              ['Members', 'Members', () => page.getByRole('row').filter({ hasText: '@carol' }).getByText('Offline')],
              ['Instruments', 'Instruments', () => page.getByRole('button', { name: /^sphere_ask\b/ })],
              ['Files', 'Files', () => page.getByText(/No files yet|^\d+ files? · /)],
              ['Audit log', 'Audit log', () => page.getByText(/^Chain verified · \d+ events$/)],
              ['Overview', 'Overview', () => page.getByRole('group', { name: 'Map' })],
            ];
            for (const [nav, heading, shows] of pages) {
              await goTo(page, nav);
              await title(page, heading).waitFor();
              await shows().first().waitFor();
              await noSidewaysScroll(page, vp, nav);
            }

            // the audit log's search and its dropdowns: each row's event and its detail
            await goTo(page, 'Audit log');
            const events = page.getByRole('region', { name: 'Events' });
            const shown = () => events.getByRole('row').evaluateAll((rows) => rows.slice(1).map((r) => ({ type: r.cells[2].innerText, detail: r.cells[3].innerText })));
            await page.getByRole('textbox', { name: 'Search events' }).fill('joined');
            await until(async () => { const d = await shown(); return d.every((e) => e.detail.includes('joined')) && ['alice', 'bob', 'carol'].every((n) => d.some((e) => e.detail.startsWith(`${n} joined`))); }, 'only the joins');
            await page.getByRole('button', { name: 'Member: Everyone' }).click();
            await page.getByRole('listbox', { name: 'Member' }).getByRole('option', { name: /@carol/ }).click();
            await until(async () => { const d = await shown(); return d.length === 1 && d[0].detail.startsWith('carol joined'); }, "carol's join alone");
            await page.getByRole('button', { name: /^Member: / }).click();
            await page.getByRole('listbox', { name: 'Member' }).getByRole('option', { name: 'Everyone' }).click();
            await page.getByRole('textbox', { name: 'Search events' }).fill('');
            await page.getByRole('button', { name: 'Event type: All events' }).click();
            await page.getByRole('listbox', { name: 'Event type' }).getByRole('option', { name: /^Members\b/ }).click();
            await page.getByRole('button', { name: 'Event type: Members' }).waitFor();
            const membersEvents = ['join', 'online', 'offline', 'away', 'session', 'keys', 'channel'];
            await until(async () => { const d = await shown(); return d.length >= 3 && d.every((e) => membersEvents.includes(e.type)); }, 'only members’ events');
            await noSidewaysScroll(page, vp, 'the audit log, filtered');
            await page.getByRole('button', { name: 'Clear filters' }).click();
            await page.getByRole('button', { name: 'Event type: All events' }).waitFor();
            // and every event is back, such as Bob's admin claim, with no filter left to clear
            await page.getByRole('button', { name: 'Clear filters' }).waitFor({ state: 'detached' });
            await until(async () => (await shown()).some((e) => !membersEvents.includes(e.type)), 'the other events back');
          });
        });

        test("a member's console (rep.mjs ui) is signed in as them and shows Your Oby", EACH, async (t) => {
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            await page.getByRole('button', { name: 'New exchange' }).waitFor();
            assert.equal(await hasPage(page, 'Settings'), true);
            // the side panel's edge names the Sphere, on a touch screen too; you aren't drawn there
            const side = page.getByRole('complementary');
            await side.getByRole('img', { name: sphere.name, exact: true }).waitFor({ state: 'attached' });
            assert.equal(await page.getByRole('img', { name: /^You: / }).count(), 0, 'no avatar of you');
            assert.equal(await page.getByRole('button', { name: /^You: / }).count(), 0, 'no account button');
            // it says it's yours: in the tab, and whose it is under the Sphere's name (#193), with no chip
            await side.getByText('Alice Test (@alice)').waitFor();
            assert.equal(await side.getByText('Your console', { exact: true }).count(), 0, 'no "Your console" chip');
            assert.equal(await page.title(), `${sphere.name} · your console`);
            await goTo(page, 'Your Oby');
            await title(page, 'Your Oby').waitFor();
            await page.getByText('answers with Claude Code').waitFor();
            await page.getByRole('heading', { name: 'Asked of your Oby', level: 2 }).waitFor();
            await page.getByRole('heading', { name: 'Your asks', level: 2 }).waitFor();
            await noSidewaysScroll(page, vp, 'Your Oby');
          });
        });

        test('a live update keeps what stays the same: the rocks, and the control with the focus', EACH, async (t) => {
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            await page.locator('#nodes .node .rock').first().waitFor();
            // marked in the page: the map's rocks and the side panel's, and the page link with the focus
            const marked = await page.evaluate(() => {
              const rocks = [...document.querySelectorAll('#nodes .rock, #nav .rock')];
              for (const r of rocks) r.kept = true;
              const b = document.querySelector('#nav [data-page="members"]');
              b.kept = true;
              b.focus();
              return rocks.length;
            });
            assert.ok(marked >= 4, `rocks on the map and in the side panel: ${marked}`);
            const before = await page.locator('#nodes').innerHTML();
            // an ask from Alice's Oby to Bob's: the map changes (an arrow, Bob's Oby at work, what it did),
            // and so do the side panel (an ask in progress) and Recent asks
            const asked = await world.rep(['ask', 'bob', `Is the map steady? (${vp.name})`, '--profile', 'alice', '--wait', '60']);
            assert.ok(asked.out.includes(ANSWER), asked.out);
            await until(async () => (await page.locator('#nodes').innerHTML()) !== before, 'the map drawn again');
            await page.waitForTimeout(400); // and the side panel, a moment later
            const after = await page.evaluate(() => {
              const rocks = [...document.querySelectorAll('#nodes .rock, #nav .rock')];
              return { kept: rocks.filter((r) => r.kept).length, all: rocks.length, focus: document.activeElement?.kept === true };
            });
            assert.equal(after.kept, marked, 'every rock is still the same element: its eyes, blink and lit stone go on');
            assert.equal(after.all, marked, 'and none was made again');
            assert.ok(after.focus, 'the focus is where it was, on the same element');
          });
        });

        test('a dialog and a menu leave: the focus is back at once, they fade, and one opened again stays', EACH, async (t) => {
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            const open = page.getByRole('button', { name: 'New exchange' });
            const dialog = page.getByRole('dialog', { name: 'New exchange' });
            await open.click();
            await dialog.waitFor();
            await page.keyboard.press('Escape');
            // in the same moment: the page is usable again and the focus is on what opened it, while the dialog fades
            const now = await page.evaluate(() => ({ focus: document.activeElement?.id, inert: document.querySelector('.window').inert, gone: document.getElementById('new-modal').hidden || !!document.getElementById('new-modal').leaving }));
            assert.deepEqual(now, { focus: 'new-exchange', inert: false, gone: true });
            await page.waitForFunction(() => document.getElementById('new-modal').hidden, null, { timeout: 2000 });
            // opened again while it fades: it stays
            await open.click();
            await dialog.waitFor();
            await page.keyboard.press('Escape');
            await open.click();
            await page.waitForTimeout(500);
            assert.equal(await page.evaluate(() => !document.getElementById('new-modal').hidden && !document.getElementById('new-modal').leaving), true, 'open');
            assert.equal(await page.evaluate(() => document.querySelector('.window').inert), true, 'the page behind it inert again');
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => document.getElementById('new-modal').hidden, null, { timeout: 2000 });
            // the Conversation view, from the side panel; on a phone the panel has a scrim, and a tap on it closes the panel
            await (await sidePanel(page)).getByRole('tab', { name: 'Conversation' }).click();
            if (vp.isMobile) {
              await page.mouse.click(vp.viewport.width - 12, vp.viewport.height / 2);
              await page.waitForFunction(() => !document.getElementById('side').classList.contains('is-open'), null, { timeout: 2000 });
            }
            // the + menu: closed, it's gone at once (one #add-panel, hidden), and a copy fades where it was
            await page.locator('#plus').click();
            await page.getByRole('menu').waitFor();
            await page.locator('#plus').click();
            const menu = await page.evaluate(() => ({ panels: document.querySelectorAll('#add-panel').length, hidden: document.getElementById('add-panel').hidden, fading: document.querySelectorAll('.add-panel.is-leaving[aria-hidden="true"]').length }));
            assert.deepEqual(menu, { panels: 1, hidden: true, fading: 1 });
            await page.waitForFunction(() => !document.querySelector('.is-leaving'), null, { timeout: 2000 });
          });
        });

        test('the selection slides from the page you were on to the next, the page rises in, and nothing is left behind', EACH, async (t) => {
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            const side = await sidePanel(page);
            await page.waitForTimeout(400);
            await side.getByRole('button', { name: 'Members', exact: true }).click();
            // in the same moment: a mark on its way, under the items, and the page arriving
            const now = await page.evaluate(() => ({ mark: !!document.querySelector('#nav .slide-mark[aria-hidden="true"]'), rising: document.getElementById('page').getAnimations().some((a) => a.id === 'enter') }));
            assert.deepEqual(now, { mark: true, rising: true });
            await title(page, 'Members').waitFor();
            await page.waitForFunction(() => !document.querySelector('.slide-mark, .is-marked, .is-still'), null, { timeout: 2000 });
            const active = await page.evaluate(() => [...document.querySelectorAll('#nav .connector.is-active')].map((b) => b.dataset.page));
            assert.deepEqual(active, ['members']);
          });
        });

        test("a message that arrives while you read further up doesn't move you; a pill says so, and takes you there", EACH, async (t) => {
          // enough in #general to scroll, from Bob's console
          for (let i = 0; i < 14; i++) await consolePost(bob.url, '/api/messages', { channel: 'general', text: `Line ${i + 1} of the history (${vp.name})\nand its second line` });
          await run(t, `${alice.url}&mode=conversation&c=general`, vp, async (page) => {
            await page.locator('#thread .msg').getByText(`Line 14 of the history (${vp.name})`).waitFor();
            await page.evaluate(() => { document.getElementById('feed').scrollTop = 0; });
            await page.waitForTimeout(300);
            await consolePost(bob.url, '/api/messages', { channel: 'general', text: `One more (${vp.name})` });
            const pill = page.locator('#new-pill');
            await pill.getByText('1 new message', { exact: true }).waitFor();
            assert.equal(await page.evaluate(() => document.getElementById('feed').scrollTop), 0, 'still where you were reading');
            await pill.click();
            await page.waitForFunction(() => { const f = document.getElementById('feed'); return f.scrollHeight - f.scrollTop - f.clientHeight < 4; }, null, { timeout: 4000 });
            await page.waitForFunction(() => document.getElementById('new-pill').hidden, null, { timeout: 2000 });
            await page.locator('#thread .msg').getByText(`One more (${vp.name})`).waitFor();
          });
        });

        test("switching to Conversation, the conversation it opens isn't shown unread", EACH, async (t) => {
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            await consolePost(bob.url, '/api/messages', { channel: 'general', text: `While Alice is on the Overview (${vp.name})` });
            await page.locator('#log').getByText('post', { exact: true }).first().waitFor();
            await page.waitForTimeout(300);
            await (await sidePanel(page)).getByRole('tab', { name: 'Conversation' }).click();
            await page.locator('#thread').getByText(`While Alice is on the Overview (${vp.name})`).waitFor();
            const open = await page.evaluate(() => { const b = document.querySelector('#channels .connector.is-active'); return { ch: b?.dataset.ch, unread: b?.classList.contains('is-unread') }; });
            assert.deepEqual(open, { ch: 'general', unread: false });
          });
        });

        test('New exchange asks another Oby, and Traffic shows its answer', EACH, async (t) => {
          const question = `What is two plus two? (asked at ${vp.name} width)`;
          await run(t, alice.url, vp, async (page) => {
            await page.getByRole('button', { name: 'New exchange' }).click();
            const dialog = page.getByRole('dialog', { name: 'New exchange' });
            await dialog.waitFor();
            await dialog.getByRole('button', { name: 'Add', exact: true }).click();
            await dialog.getByRole('menuitem', { name: /Bob Test.s Oby/ }).click();
            await dialog.getByRole('textbox', { name: 'Message', exact: true }).fill(question);
            await noSidewaysScroll(page, vp, 'New exchange');
            await dialog.getByRole('button', { name: 'Send', exact: true }).click();
            // the exchange opens, then fills in when Bob's Oby answers on "his" machine
            await title(page, 'Exchange').waitFor();
            await page.getByText(question).first().waitFor();
            await page.getByText(ANSWER).first().waitFor({ timeout: 30000 });
            await noSidewaysScroll(page, vp, 'the exchange');
            assert.ok(world.fake.calls().some((c) => c.prompt.includes(question)), 'the fake runtime worked out the answer');

            await goTo(page, 'Traffic');
            await title(page, 'Traffic').waitFor();
            const row = page.getByRole('row').filter({ hasText: question });
            await row.getByText('Answered').waitFor();
            await noSidewaysScroll(page, vp, 'Traffic');
            await row.click();
            await title(page, 'Exchange').waitFor();
            await page.getByText(question).first().waitFor();
            await page.getByText(ANSWER).first().waitFor();
          });
          // Carol isn't one of its readers: the relay serves her no one's wrapped key, and her page
          // names its readers from the table of readers (#254)
          await run(t, carol.url, vp, async (page) => {
            await switchView(page, 'Conversation');
            await page.getByRole('log').getByText(/^Sealed for (Alice Test’s Oby and Bob Test’s Oby|Bob Test’s Oby and Alice Test’s Oby) · /).first().waitFor();
          });
        });

        test('Ask several (#140): three Obys each answer on their own; the answers side by side, the findings by place, and Your Oby lists it', EACH, async (t) => {
          const cw = await compareWorld();
          const question = `Review PR 517 in acme-labs/payments: the refund fee change (${vp.name})`;
          await run(t, cw.console.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            await page.getByRole('button', { name: 'New exchange' }).click();
            const dialog = page.getByRole('dialog', { name: 'New exchange' });
            await dialog.getByRole('radio', { name: 'Ask several' }).click();
            const pick = dialog.getByRole('group', { name: /^Obys to ask/ });
            await pick.getByRole('button', { name: 'Bob Test’s Oby' }).click();
            await dialog.getByRole('textbox', { name: 'What to ask them' }).fill(question);
            const send = dialog.getByRole('button', { name: /^Ask( \d Obys)?$/ });
            assert.equal(await send.getAttribute('aria-disabled'), 'true', 'one Oby is not a comparison');
            await pick.getByRole('button', { name: 'Carol Test’s Oby' }).click();
            await pick.getByRole('button', { name: 'Sam Test’s Oby' }).click();
            assert.equal(await pick.getByRole('button', { name: /^Dora Test’s Oby/ }).isDisabled(), true, "Dora's Oby is offline");
            assert.equal(await pick.getByRole('button', { name: 'Bob Test’s Oby' }).getAttribute('aria-pressed'), 'true');
            await noSidewaysScroll(page, vp, 'Ask several');
            if (axe.source) assert.deepEqual(await axeViolations(page, axe.source), [], 'Ask several meets WCAG 2.2 AA');
            await dialog.getByRole('button', { name: 'Ask 3 Obys' }).click();
            // the comparison opens, and fills in as the answers come, each from its owner's machine
            await title(page, 'Comparison').waitFor();
            await page.getByText(question).first().waitFor();
            await page.getByText('3 of 3 answered').waitFor({ timeout: 30000 });
            for (const [n, who, verdict] of [['bob', 'Bob Test’s Oby', 'Changes'], ['carol', 'Carol Test’s Oby', 'Comment'], ['sam', 'Sam Test’s Oby', 'Approve']]) {
              const col = page.getByRole('region', { name: who });
              await col.getByText(verdict, { exact: true }).waitFor();
              await col.getByText(COMPARE_ANSWERS[n][0]).waitFor();
            }
            const place = page.getByRole('row').filter({ hasText: 'src/payments/fees.mjs:40-43' });
            await place.getByText('@bob and @carol both flagged near here').waitFor();
            await place.getByText('the fee is rounded before the currency is known').waitFor();
            await page.getByText(/^Sealed: each ask was sealed for you and one Oby/).waitFor();
            await noSidewaysScroll(page, vp, 'the comparison');
            if (axe.source) assert.deepEqual(await axeViolations(page, axe.source), [], 'the comparison meets WCAG 2.2 AA');
            // each answer's exchange is in Traffic
            await page.getByRole('region', { name: 'Sam Test’s Oby' }).getByRole('button', { name: 'Open the exchange' }).click();
            await title(page, 'Exchange').waitFor();
            await page.getByText(COMPARE_ANSWERS.sam[0]).first().waitFor();
            // Your Oby lists it, and opens it again
            await goTo(page, 'Your Oby');
            await page.getByRole('heading', { name: 'Your comparisons', level: 2 }).waitFor();
            await page.getByRole('row').filter({ hasText: '@sam' }).first().click();
            await title(page, 'Comparison').waitFor();
            await page.getByText('3 of 3 answered').waitFor();
          });
        });

        test("Settings: a change saves, and it's still there after a reload", EACH, async (t) => {
          const topic = `${vp.name} roadmap`;
          await run(t, alice.url, vp, async (page) => {
            await goTo(page, 'Settings');
            await title(page, 'Settings').waitFor();
            // its sections are tabs: Who can ask holds these
            await page.getByRole('tab', { name: 'Who can ask' }).click();
            assert.match(page.url(), /[#&]tab=access\b/, 'the tab is in the address, so a reload keeps it');
            const sendFiles = page.getByRole('switch', { name: 'Send files back' });
            const wasOn = (await sendFiles.getAttribute('aria-checked')) === 'true';
            // what saving says, by the tabs (on a phone not shown, but still said to a screen reader)
            const state = page.locator('#settings-state');
            // a list of words: each one a chip, added with Enter
            await page.getByRole('textbox', { name: 'Decline asks about: add' }).fill(`salary, hiring, ${topic}`);
            await page.keyboard.press('Enter');
            await page.getByRole('button', { name: `Remove ${topic}` }).waitFor();
            await sendFiles.click();
            await until(async () => (await state.textContent()) === 'Saved', 'Saved');
            // kept where rep.mjs keeps it
            await until(() => {
              const a = world.settings('alice').access;
              return ['salary', 'hiring', topic].every((w) => a.declineTopics.includes(w)) && a.sendFiles === !wasOn;
            }, 'settings.json to have the change');
            await noSidewaysScroll(page, vp, 'Settings');

            await page.reload();
            await title(page, 'Settings').waitFor();
            for (const w of ['salary', 'hiring', topic]) await page.getByRole('button', { name: `Remove ${w}`, exact: true }).waitFor();
            assert.equal(await sendFiles.getAttribute('aria-checked'), String(!wasOn));
          });
        });

        test('Waiting for you: an ask held for approval is let through, another declined, and one answered by you', EACH, async (t) => {
          const yes = `Could you summarise the release notes? (${vp.name}, let through)`;
          const no = `Could you share the launch date? (${vp.name}, declined)`;
          const mine = `Could you check the changelog? (${vp.name}, answered by Alice)`;
          const myAnswer = `Alice here: the changelog is fine. (${vp.name})`;
          await run(t, alice.url, vp, async (page) => {
            await goTo(page, 'Your Oby');
            await title(page, 'Your Oby').waitFor();
            const ask = (text) => world.repInBackground(['ask', 'alice', text, '--profile', 'bob', '--wait', '60']);
            const [askYes, askNo, askMine] = [ask(yes), ask(no), ask(mine)];
            // What Bob's ask says: how it ended, when it waits that long, or that it waits for Alice
            // (a rep.mjs that says so at once, #160; outside the fence only her handle, since the second
            // audit); either way Traffic shows how it ended, below
            const bobGets = async (p, words) => {
              const { out } = await p.exited;
              assert.ok(out.includes(words) || /asks its owner(?: \("Alice Test"\))? before answering; they've been told/.test(out), out);
            };
            // an item that waits for you (it has no role of its own)
            const card = (text) => page.locator('[data-pending]').filter({ hasText: text });

            await page.getByRole('heading', { name: /^Waiting for you/ }).waitFor();
            await card(yes).getByText(/Bob Test.s Oby asks/).waitFor();
            await card(mine).waitFor();
            await noSidewaysScroll(page, vp, 'Waiting for you');
            await card(yes).getByRole('button', { name: 'Let my Oby answer' }).click();
            await card(yes).waitFor({ state: 'detached' });
            await bobGets(askYes, ANSWER);
            await until(() => world.fake.calls().some((c) => c.prompt.includes(yes)), 'the fake runtime to answer');

            const runs = world.fake.calls().length;
            await card(no).getByRole('button', { name: 'Decline' }).click();
            await card(no).waitFor({ state: 'detached' });
            await bobGets(askNo, "Alice Test's Oby isn't taking this ask: its owner declined it");

            await card(mine).getByRole('button', { name: 'Answer myself' }).click();
            await card(mine).getByRole('textbox', { name: 'Your answer, sent as yours' }).fill(myAnswer);
            await noSidewaysScroll(page, vp, 'Answer myself');
            await card(mine).getByRole('button', { name: 'Send my answer' }).click();
            await card(mine).waitFor({ state: 'detached' });
            await bobGets(askMine, myAnswer);

            // each one in Traffic, as it ended (exact: the questions hold these words too)
            await goTo(page, 'Traffic');
            const row = (text) => page.getByRole('row').filter({ hasText: text });
            await row(yes).getByText('Answered', { exact: true }).waitFor();
            await row(no).getByText('Declined', { exact: true }).waitFor();
            await row(mine).getByText('Answered', { exact: true }).waitFor();
            assert.equal(world.fake.calls().length, runs, 'no runtime ran for the declined ask, or the one Alice answered');
            await row(yes).click();
            await title(page, 'Exchange').waitFor();
            await page.getByText(ANSWER).first().waitFor();
            await goTo(page, 'Traffic');
            await row(mine).click();
            await title(page, 'Exchange').waitFor();
            await page.getByText(myAnswer).first().waitFor();
          });
        });

        test('Waiting for you: what your Oby would do on GitHub waits for your click', EACH, async (t) => {
          const pr = vp.name === 'desktop' ? 7 : 8;
          const question = `Could you approve acme/payments#${pr}? (${vp.name})`;
          await run(t, alice.url, vp, async (page) => {
            world.editSettings('alice', (s) => (s.github = { ...s.github, enabled: true, repos: ['acme/*'] }));
            // Carol asks; Alice's Oby answers, and its session would approve the pull request
            const asked = await world.rep(['ask', 'alice', question, '--profile', 'carol', '--wait', '60']);
            assert.ok(asked.out.includes(ANSWER), asked.out);
            const session = world.session(world.fake.calls().find((c) => c.prompt.includes(question)));
            await session.call('github_pr', { repo: 'acme/payments', number: pr }); // an approval covers the commit read in this ask
            assert.match(await session.call('github_review', { repo: 'acme/payments', number: pr, event: 'APPROVE', body: 'Looks right to me.' }), /waits for Alice Test/);
            session.close();
            const writes = world.gh.writes().length;

            await goTo(page, 'Your Oby');
            const card = page.locator('[data-pending]').filter({ hasText: `acme/payments#${pr}` });
            await card.getByText(`Your Oby would approve acme/payments#${pr} on GitHub`).waitFor();
            await card.getByText('Looks right to me.').waitFor();
            assert.equal(world.gh.writes().length, writes, 'nothing on GitHub while it waits');
            await noSidewaysScroll(page, vp, 'a GitHub item in Waiting for you');
            await card.getByRole('button', { name: 'Approve on GitHub' }).click();
            await card.waitFor({ state: 'detached' });
            const done = await until(() => world.gh.writes()[writes], 'the review, through gh api graphql');
            assert.deepEqual(done.argv.slice(0, 2), ['api', 'graphql']);
            assert.ok(done.argv.includes('--raw-field=event=APPROVE') && done.argv.includes(`--raw-field=pr=PR_kwFAKE${pr}`), done.argv.join(' '));
            assert.match(done.argv.at(-1), /^--raw-field=body=Looks right to me\.\n\n— written by Alice Test's Oby, approved by Alice Test$/);
            // and the ask's thread says so, for Carol
            await switchView(page, 'Conversation');
            await page.getByRole('log').getByText(`Alice Test approved acme/payments#${pr} on GitHub.`).waitFor();
          });
        });

        test('Conversation: a posted message shows in the thread', EACH, async (t) => {
          const mine = `The release notes are out. (${vp.name})`;
          const his = `Thanks, reading them now. (${vp.name})`;
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            await switchView(page, 'Conversation');
            const thread = page.getByRole('log', { name: 'Messages' });
            await thread.waitFor();
            await title(page, 'general').waitFor();
            // to everyone in #general, not to an Oby in particular
            await page.getByText(/^Everyone in #general sees it/).waitFor();
            await page.getByRole('textbox', { name: 'Message', exact: true }).fill(mine);
            await page.getByRole('button', { name: 'Send', exact: true }).click();
            await thread.getByText(mine).waitFor();
            // and someone else's post arrives while the page is open
            const r = await world.rep(['post', his, '--profile', 'bob']);
            assert.match(r.out, /Posted in #general/, r.out);
            await thread.getByText(his).waitFor();
            await noSidewaysScroll(page, vp, 'Conversation');
          });
        });

        test('Search (#138): a message found from the side panel opens in its conversation, and the relay hears nothing of it', EACH, async (t) => {
          const words = `The heron count is in: twelve this year. (${vp.name})`;
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            await switchView(page, 'Conversation');
            const thread = page.getByRole('log', { name: 'Messages' });
            assert.match((await world.rep(['post', words, '--profile', 'bob'])).out, /Posted in #general/);
            await thread.getByText(words).waitFor();
            // from here on, what the page asks of the relay (its live stream is open already)
            const asked = [];
            page.on('request', (r) => {
              const u = new URL(r.url());
              if (u.pathname.startsWith('/api/')) asked.push(`${r.method()} ${u.pathname}${u.search}`);
            });
            // / reaches the field when you aren't typing (on a phone, the side panel slides in)
            await thread.focus();
            await page.keyboard.press('/');
            await until(() => page.evaluate(() => document.activeElement?.id === 'search'), 'the search field to have the focus');
            await page.getByRole('searchbox', { name: 'Search messages' }).fill(`HERON ${vp.name}`);
            await page.keyboard.press('Enter');
            const results = page.getByRole('region', { name: `1 result for “HERON ${vp.name}”` });
            await results.waitFor();
            await title(page, 'Search').waitFor();
            await results.getByText(/^Your Oby searched [\d,]+ messages?, back to /).waitFor();
            const hit = results.getByRole('button', { name: /^Bob Test’s Oby, #general, .+: The heron count is in/ });
            await until(() => hit.evaluate((b) => b === document.activeElement), 'the focus on the first result (Enter)');
            assert.equal(await hit.locator('mark').first().textContent(), 'heron', 'the words found are marked');
            await noSidewaysScroll(page, vp, 'the search results');
            await hit.click();
            await title(page, 'general').waitFor();
            await thread.getByText(words).waitFor();
            await until(() => page.evaluate(() => document.activeElement?.closest?.('.msg')?.textContent.includes('heron count')), 'the focus on the message found');
            assert.deepEqual(asked, [], 'the search and the click asked the relay nothing');
          });
        });

        // ===== deleting messages (#139)
        test('Conversation: you delete your own message after a confirmation, and everyone sees it go', EACH, async (t) => {
          const words = `Oops, wrong channel: the launch plan (${vp.name})`;
          await run(t, alice.url, vp, async (page, { open }) => {
            await switchView(page, 'Conversation');
            const thread = page.getByRole('log', { name: 'Messages' });
            await page.getByRole('textbox', { name: 'Message', exact: true }).fill(words);
            await page.getByRole('button', { name: 'Send', exact: true }).click();
            await thread.getByText(words).waitFor();
            const his = await open(bob.url);
            await switchView(his, 'Conversation');
            const histhread = his.getByRole('log', { name: 'Messages' });
            await histhread.getByText(words).waitFor();
            // a message (it has no role of its own), and its Delete… button
            const del = thread.locator('.msg').filter({ hasText: words }).getByRole('button', { name: /^Delete… your message from / });
            // it asks first, in two lines: what deleting does, and what it can't
            let said = null;
            page.once('dialog', (d) => { said = d.message(); d.dismiss(); });
            await del.click();
            await until(() => said, 'the confirmation');
            assert.match(said, /gone for everyone in the Sphere: its words, its files, and what Obys kept of it/);
            assert.match(said, /can’t take back what people already read or copied, and the audit log still says you sent and deleted it/);
            await thread.getByText(words).waitFor(); // not deleted: you said no
            const gone = thread.getByText(/^You deleted this message · /);
            const theirs = histhread.getByText(/^Alice Test deleted a message · /);
            const [mine, his0] = [await gone.count(), await theirs.count()];
            page.once('dialog', (d) => d.accept());
            await del.click();
            await thread.getByText(words).waitFor({ state: 'detached' }); // its words are gone from your page
            await until(async () => (await gone.count()) === mine + 1, 'the line it leaves');
            await noSidewaysScroll(page, vp, 'a deleted message');
            // Bob's page hears of it, and the relay keeps only who, where and when
            await histhread.getByText(words).waitFor({ state: 'detached' });
            await until(async () => (await theirs.count()) === his0 + 1, "the line on Bob's page");
            const read = await world.rep(['read', 'general', '--profile', 'bob']);
            assert.ok(!read.out.includes(words) && /alice: \(deleted\)/.test(read.out), read.out);
            // Bob can't delete Alice's messages: no Delete… on them
            assert.equal(await histhread.locator('.msg').filter({ hasText: `The release notes are out. (${vp.name})` }).getByRole('button', { name: /^Delete…/ }).count(), 0);
          });
        });

        test('Waiting for you: an ask its asker takes back says so, and isn’t answered', EACH, async (t) => {
          const words = `Could you send me the budget? (${vp.name}, taken back)`;
          await run(t, alice.url, vp, async (page) => {
            await goTo(page, 'Your Oby');
            await title(page, 'Your Oby').waitFor();
            const runs = world.fake.calls().length;
            world.repInBackground(['ask', 'alice', words, '--profile', 'bob', '--wait', '5']);
            const card = page.locator('[data-pending]').filter({ hasText: words }); // an item that waits for you (no role of its own)
            await card.waitFor();
            // Bob takes it back, from his terminal, by the id read shows
            const read = await world.rep(['read', 'general', '--profile', 'bob']);
            const id = new RegExp(`(m_[\\w-]+) bob → alice: ${reEscape(words)}`).exec(read.out)?.[1];
            assert.ok(id, read.out);
            assert.match((await world.rep(['delete', id, '--profile', 'bob'])).out, /Deleted/);
            await card.waitFor({ state: 'detached', timeout: 20000 });
            await page.getByText(/^Bob Test took this ask back · /).first().waitFor();
            await noSidewaysScroll(page, vp, 'an ask taken back');
            assert.equal(world.fake.calls().length, runs, "Alice's Oby didn't answer it");
            // Traffic shows it closed, not waiting for an answer that won't come (the newest exchange)
            await goTo(page, 'Traffic');
            const newest = page.getByRole('row').nth(1);
            await newest.getByText('Deleted', { exact: true }).last().waitFor();
            assert.equal(await newest.getByText(/^Waiting/).count(), 0, 'a deleted ask waits for nobody');
          });
        });

        test("Policy: Keep messages asks before a shorter period, and the conversation says how long they're kept", EACH, async (t) => {
          await run(t, bob.url, vp, async (page) => {
            await goTo(page, 'Policy');
            await title(page, 'Policy').waitFor();
            const keep = page.getByRole('button', { name: /^Keep messages / });
            await page.getByRole('button', { name: 'Keep messages No time limit' }).waitFor();
            let said = null;
            page.once('dialog', (d) => { said = d.message(); d.dismiss(); });
            await keep.click();
            await page.getByRole('listbox', { name: 'Keep messages' }).getByRole('option', { name: '365 days', exact: true }).click();
            await until(() => said, 'the question');
            assert.match(said, /(No message is older than 365 days yet\. From now on, older ones are removed for good\.|\d+ messages? older than 365 days will be removed for good\.)\n\nKeep messages for 365 days\?/);
            await page.getByRole('button', { name: 'Keep messages No time limit' }).waitFor(); // you said no: unchanged
            assert.equal((await world.policy()).keepDays, 0);
            page.once('dialog', (d) => d.accept());
            await keep.click();
            await page.getByRole('listbox', { name: 'Keep messages' }).getByRole('option', { name: '365 days', exact: true }).click();
            await page.getByRole('button', { name: 'Keep messages 365 days' }).waitFor();
            await page.locator('.set-row').filter({ has: keep }).getByText('Saved', { exact: true }).waitFor();
            await until(async () => (await world.policy()).keepDays === 365, "the relay's policy");
            await noSidewaysScroll(page, vp, 'Policy, Keep messages');
            // everyone sees it where they talk
            await switchView(page, 'Conversation');
            await page.getByText(/Messages are kept for 365 days\./).waitFor();
            // and back to no time limit (a longer period asks nothing)
            await switchView(page, 'Dashboard');
            await goTo(page, 'Policy');
            await keep.click();
            await page.getByRole('listbox', { name: 'Keep messages' }).getByRole('option', { name: 'No time limit', exact: true }).click();
            await until(async () => (await world.policy()).keepDays === 0, 'no time limit again');
          });
        });

        test("Direct messages: a person opens your conversation with them; it's theirs and yours alone", EACH, async (t) => {
          const note = `Lunch at noon? Just between us. (${vp.name})`;
          await run(t, alice.url, vp, async (page, { open }) => {
            await switchView(page, 'Conversation');
            await goTo(page, 'Bob Test');
            await page.getByText('Your conversation with Bob Test and their Oby.').waitFor();
            // a note just for Bob: his Oby doesn't answer it
            const just = page.getByRole('switch', { name: 'Just for Bob Test' });
            await just.click();
            assert.equal(await just.getAttribute('aria-checked'), 'true');
            const runs = world.fake.calls().length;
            await page.getByRole('textbox', { name: 'Message', exact: true }).fill(note);
            // what the console sends asks no Oby (Bob's Oby may answer an ask after any wait here)
            const sent = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/messages');
            await page.getByRole('button', { name: 'Send', exact: true }).click();
            assert.deepEqual((await sent).postDataJSON().to, [], 'a note just for Bob asks no Oby');
            await page.getByRole('log').getByText(note).waitFor();
            await noSidewaysScroll(page, vp, 'a direct conversation');

            // Bob finds it under Alice's name in his console
            const his = await open(bob.url);
            await switchView(his, 'Conversation');
            await goTo(his, 'Alice Test');
            await his.getByText('Your conversation with Alice Test and their Oby.').waitFor();
            await his.getByRole('log').getByText(note).waitFor();
            assert.equal(world.fake.calls().length, runs, "Bob's Oby didn't answer a note just for him");

            // Carol, a third member, has no way to it: not in her side panel, not by its link, not
            // from the relay (an admin would see it in the side panel as "Alice Test and Bob Test")
            const dm = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('c');
            assert.match(dm, /^dm-[0-9a-f]{24}$/);
            assert.ok((await world.rep(['read', dm, '--profile', 'bob'])).out.includes(note), 'Bob reads it from the relay');
            const hers = await open(`${carol.url}&mode=conversation&c=${dm}`);
            await hers.getByRole('log').waitFor();
            await hers.getByText(/^Everyone in #general sees it/).waitFor(); // #general instead
            for (const name of ['Alice Test and Bob Test', 'Bob Test and Alice Test']) assert.equal(await hasPage(hers, name), false, `no "${name}" in Carol's side panel`);
            assert.equal(await hers.getByText(note).count(), 0, "Carol's page doesn't have the note");
            assert.ok(!(await world.rep(['read', dm, '--profile', 'carol'])).out.includes(note), 'Carol reads nothing of it');
            await noSidewaysScroll(hers, vp, "Carol's Conversation view");
          });
        });

        test("An Oby's profile: its name or rock opens it; Ask, Message and an admin's Suspend from it; the focus comes back", EACH, async (t) => {
          await run(t, alice.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            // from the map: Carol's rock, a pointer's way to it
            const id = await page.evaluate(() => [...document.querySelectorAll('#nodes .node')].find((n) => /Carol Test/.test(n.textContent))?.querySelector('.pic')?.dataset.profile);
            assert.match(id || '', /^a_/, "Carol's rock opens her profile");
            await page.locator(`#nodes .pic[data-profile="${id}"]`).click();
            const carol = page.getByRole('dialog', { name: 'Carol Test’s Oby' });
            await carol.getByText('Carol Test · @carol').waitFor();
            await carol.getByText(/^Offline/).first().waitFor(); // her Oby doesn't run
            await carol.getByText('Knows the design system').waitFor();
            assert.equal(await carol.getByRole('button', { name: 'Suspend' }).count(), 0, "an admin's buttons, for admins only");
            // its layout box (as it arrives it grows from --pop-scale)
            const box = await carol.evaluate((el) => ({ left: el.offsetLeft, width: el.offsetWidth, height: el.offsetHeight }));
            if (vp.isMobile) assert.deepEqual([box.left, box.width, box.height], [0, vp.viewport.width, vp.viewport.height], 'the whole screen on a phone');
            else assert.ok(box.width <= 400 && box.left + box.width > vp.viewport.width - 20 && box.height > vp.viewport.height - 40, 'a sheet at the right edge, the window’s height');
            await noSidewaysScroll(page, vp, 'a profile');
            // Message: your conversation with her
            await carol.getByRole('button', { name: 'Message', exact: true }).click();
            await carol.waitFor({ state: 'hidden' });
            await page.getByText('Your conversation with Carol Test and their Oby.').waitFor();

            // Members: a name is a button; the focus goes into the profile, and back to the name
            await switchView(page, 'Dashboard');
            await goTo(page, 'Members');
            const name = page.getByRole('button', { name: 'Bob Test, @bob: profile' });
            await name.click();
            const bob = page.getByRole('dialog', { name: 'Bob Test’s Oby' });
            await bob.getByText('Knows the payments service').waitFor();
            await bob.getByText('admin', { exact: true }).waitFor();
            await page.waitForFunction(() => document.getElementById('profile-modal').contains(document.activeElement), null, { timeout: 2000 });
            assert.equal(await page.evaluate(() => document.querySelector('.window').inert), true, 'the page behind it is inert');
            await page.keyboard.press('Escape');
            await bob.waitFor({ state: 'hidden' });
            assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Bob Test, @bob: profile', 'the focus is back on the name');
            // Ask: New exchange, to Bob's Oby
            await name.click();
            await bob.getByRole('button', { name: 'Ask', exact: true }).click();
            const ask = page.getByRole('dialog', { name: 'New exchange' });
            await ask.locator('.composer-tag').filter({ hasText: 'Bob Test’s Oby' }).waitFor();
            await page.keyboard.press('Escape');
            await ask.waitFor({ state: 'hidden' });
            // your own: the way to Your Oby
            await page.getByRole('button', { name: 'Alice Test (you), @alice: profile' }).click();
            await page.getByRole('dialog', { name: 'Your Oby' }).getByRole('button', { name: 'Open Your Oby' }).click();
            await title(page, 'Your Oby').waitFor();
          });
          // an admin's profile: Suspend and Remove, as Members has them
          await run(t, bob.url, vp, async (page) => {
            await goTo(page, 'Members');
            await page.getByRole('button', { name: 'Carol Test, @carol: profile' }).click();
            const carol = page.getByRole('dialog', { name: 'Carol Test’s Oby' });
            await carol.getByRole('button', { name: 'Remove…' }).waitFor();
            await carol.getByRole('button', { name: 'Suspend' }).click();
            await carol.getByText('Suspended', { exact: true }).waitFor();
            await carol.getByRole('button', { name: 'Resume' }).click();
            await carol.getByRole('button', { name: 'Suspend' }).waitFor();
            await carol.getByText(/^Offline/).first().waitFor();
          });
        });

        test('A new channel, with the people and Obys picked for it', EACH, async (t) => {
          const name = `launch-${vp.name}`;
          const words = `Launch checklist is in the doc. (${vp.name})`;
          await run(t, alice.url, vp, async (page) => {
            await switchView(page, 'Conversation');
            await goTo(page, 'New channel');
            const dialog = page.getByRole('dialog', { name: 'New channel' });
            await dialog.getByRole('textbox', { name: 'Name' }).fill(name);
            await dialog.getByRole('switch', { name: 'Private' }).click();
            await dialog.getByRole('button', { name: 'Bob Test', exact: true }).click();
            await noSidewaysScroll(page, vp, 'New channel');
            await dialog.getByRole('button', { name: 'Create channel' }).click();
            await dialog.waitFor({ state: 'hidden' });
            // it opens, with Alice and Bob in it
            await page.getByText('Private: only the people and Obys in it see it.', { exact: false }).waitFor();
            await page.getByRole('button', { name: /^In it: / }).click();
            const people = page.getByRole('dialog', { name: `People and Obys in #${name}` });
            // each once by name, with its handle under it (not the name again)
            await people.getByText(/^@alice\b/).waitFor();
            await people.getByText('@bob', { exact: true }).waitFor();
            assert.equal(await people.getByText('@bob · Bob Test').count(), 0);
            assert.equal(await people.getByText('@carol').count(), 0, 'Carol isn’t in it');
            await people.getByRole('button', { name: 'Carol Test', exact: true }).waitFor(); // offered, to add
            await people.getByRole('button', { name: 'Close' }).click();
            await page.getByRole('textbox', { name: 'Message', exact: true }).fill(words);
            await page.getByRole('button', { name: 'Send', exact: true }).click();
            await page.getByRole('log').getByText(words).waitFor();
            await noSidewaysScroll(page, vp, `#${name}`);
            // Bob reads it; Carol, who isn't in it, doesn't
            assert.match((await world.rep(['read', name, '--profile', 'bob'])).out, new RegExp(reEscape(words)));
            assert.ok(!(await world.rep(['read', name, '--profile', 'carol'])).out.includes(words), 'Carol reads nothing of it');
          });
        });

        test("Admin pages: an admin member sees Policy, Admins and the invite; a member who isn't an admin never sees Policy", EACH, async (t) => {
          await run(t, bob.url, vp, async (page, { open }) => {
            // Bob's Oby is an admin
            await goTo(page, 'Policy');
            await title(page, 'Policy').waitFor();
            assert.equal(await page.getByRole('switch', { name: 'Seal message contents' }).getAttribute('aria-checked'), 'true', 'sealed');
            await page.getByRole('heading', { name: 'Invite link', level: 2 }).waitFor();
            await page.getByRole('button', { name: 'Rotate', exact: true }).waitFor();
            await noSidewaysScroll(page, vp, 'Policy');
            await goTo(page, 'Admins');
            await title(page, 'Admins').waitFor();
            await page.getByRole('row').filter({ hasText: 'Your Oby' }).getByText('Admin', { exact: true }).waitFor();
            await page.getByRole('row').filter({ hasText: '@carol' }).getByRole('button', { name: 'Make admin' }).waitFor();
            await noSidewaysScroll(page, vp, 'Admins');
            // Admins › Invites: New invite shows its link once, with Copy (#127)
            await page.getByRole('heading', { name: 'Invites', level: 2 }).waitFor();
            await page.getByRole('button', { name: 'New invite' }).click();
            await page.getByText('Copy it now: it isn’t shown again.').waitFor();
            assert.match(await page.locator('#inv-made-link').textContent(), /\/#invite=inv_[A-Za-z0-9_-]{12}\./);
            await noSidewaysScroll(page, vp, 'Admins, a new invite');
            // the invite: an admin makes one with a click, and gets one text for the new member's AI
            // agent, with the invite's link in it
            await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
            await switchView(page, 'Conversation');
            await goTo(page, 'Invite member');
            const dialog = page.getByRole('dialog', { name: 'Invite member' });
            await dialog.getByRole('button', { name: 'Make an invite' }).click();
            const text = await dialog.getByLabel('The text for their AI agent').textContent();
            const join = /obysphere join "[^"]+"/.exec(text)?.[0] || '';
            assert.ok(join.startsWith(`obysphere join "${sphere.url}/#invite=inv_`), join);
            assert.ok(!text.includes(sphere.key), 'not the join key');
            await noSidewaysScroll(page, vp, 'Invite member');
            await dialog.getByRole('button', { name: 'Copy for your AI agent' }).click();
            await dialog.getByRole('button', { name: 'Copied' }).waitFor();
            assert.ok((await page.evaluate(() => navigator.clipboard.readText())).includes(join), 'the text is on the clipboard');

            // Alice's Oby isn't an admin: no Policy anywhere, only the way to claim it
            const hers = await open(alice.url);
            await title(hers, 'Overview').waitFor();
            assert.equal(await hasPage(hers, 'Policy'), false);
            assert.equal(await hasPage(hers, 'Admins'), false);
            await goTo(hers, 'Your Oby');
            await hers.getByRole('button', { name: 'Admin access…' }).click();
            const claim = hers.getByRole('dialog', { name: 'Admin access' });
            await claim.getByRole('textbox', { name: 'Admin key' }).waitFor();
            await claim.getByRole('button', { name: 'Make my Oby an admin' }).waitFor();
            await noSidewaysScroll(hers, vp, 'Admin access');
            await claim.getByRole('button', { name: 'Close' }).click();
            await claim.waitFor({ state: 'hidden' });
            // and a link straight to Policy opens the Overview
            await hers.goto(`${alice.url}&mode=console&page=policy`);
            await hers.reload();
            await title(hers, 'Overview').waitFor();
            assert.equal(await title(hers, 'Policy').count(), 0);
          });
        });

        test("Policy: an admin's change holds after a reload; a member who isn't an admin can't make it", EACH, async (t) => {
          await run(t, bob.url, vp, async (page, { open }) => {
            await goTo(page, 'Policy');
            await title(page, 'Policy').waitFor();
            const before = await world.policy();
            // a stepper: one more file per message, saved when the clicks stop
            const files = page.getByRole('spinbutton', { name: 'Files per message' });
            const was = Number(await files.getAttribute('aria-valuenow'));
            assert.equal(was, before.maxFilesPerMessage);
            await page.getByRole('button', { name: 'Files per message: more' }).click();
            assert.equal(await files.getAttribute('aria-valuenow'), String(was + 1));
            await page.locator('.set-row').filter({ has: files }).getByText('Saved', { exact: true }).waitFor();
            // a dropdown: the largest file, between 5 MB and 10 MB
            const to = before.maxFileBytes === 5 * 1048576 ? '10 MB' : '5 MB';
            const largest = page.getByRole('button', { name: /^Largest file / });
            await largest.click();
            await page.getByRole('listbox', { name: 'Largest file' }).getByRole('option', { name: to, exact: true }).click();
            await page.getByRole('button', { name: `Largest file ${to}` }).waitFor();
            await page.locator('.set-row').filter({ has: largest }).getByText('Saved', { exact: true }).waitFor();
            await noSidewaysScroll(page, vp, 'Policy, changed');
            // the relay has them, for everyone in the Sphere
            const toBytes = Number.parseInt(to, 10) * 1048576;
            await until(async () => { const p = await world.policy(); return p.maxFilesPerMessage === was + 1 && p.maxFileBytes === toBytes; }, "the relay's policy to have both changes");

            await page.reload();
            await title(page, 'Policy').waitFor();
            await until(async () => (await files.getAttribute('aria-valuenow')) === String(was + 1), 'files per message after a reload');
            await page.getByRole('button', { name: `Largest file ${to}` }).waitFor();
            // and the audit log says who changed what
            await goTo(page, 'Audit log');
            await page.getByRole('textbox', { name: 'Search events' }).fill('files per message');
            await page.getByRole('region', { name: 'Events' }).getByRole('row').filter({ hasText: `files per message ${was} → ${was + 1} · by bob` }).waitFor();

            // Alice's Oby isn't an admin: her console has no Policy page, and the relay refuses a
            // change sent through her console all the same
            const hers = await open(`${alice.url}&mode=console&page=policy`);
            await title(hers, 'Overview').waitFor();
            assert.equal(await title(hers, 'Policy').count(), 0);
            assert.equal(await hasPage(hers, 'Policy'), false);
            const refused = await consolePost(alice.url, '/api/admin/policy', { maxFilesPerMessage: 42 });
            assert.equal(refused.status, 403, JSON.stringify(refused.body));
            assert.match(refused.body.error, /needs an admin/);
            assert.equal((await world.policy()).maxFilesPerMessage, was + 1, 'unchanged');
          });
        });

        test("Policy: an admin renames the Sphere, and every console shows the new name at once", EACH, async (t) => {
          const renameTo = (name) => fetch(`${sphere.url}/api/admin/name`, { method: 'POST', headers: { 'x-admin-key': world.sphere.admin, 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
          try {
            await run(t, bob.url, vp, async (page, { open }) => {
              await goTo(page, 'Policy');
              await title(page, 'Policy').waitFor();
              // Alice's console, open meanwhile: it hears the rename on its live stream
              const hers = await open(alice.url);
              await title(hers, 'Overview').waitFor();
              const field = page.getByRole('textbox', { name: 'Name' });
              assert.equal(await field.inputValue(), sphere.name);
              await field.fill('');
              await page.getByRole('button', { name: 'Rename', exact: true }).click();
              await page.locator('.set-row').filter({ has: field }).getByText('A Sphere’s name can’t be empty.').waitFor();
              await field.fill('  Renamed   Sphere ');
              await field.press('Enter');
              await page.locator('.set-row').filter({ has: field }).getByText('Renamed', { exact: true }).waitFor();
              assert.equal(await field.inputValue(), 'Renamed Sphere');
              await noSidewaysScroll(page, vp, 'Policy, renamed');
              for (const p of [page, hers]) {
                await until(async () => (await p.title()).endsWith('Renamed Sphere · your console'), 'the tab says the new name');
                await p.getByRole('complementary').getByRole('heading', { name: 'Renamed Sphere' }).waitFor({ state: 'attached' });
                await p.getByRole('complementary').getByRole('img', { name: 'Renamed Sphere', exact: true }).waitFor({ state: 'attached' });
              }
              await hers.locator('#trail').getByText('Renamed Sphere', { exact: true }).waitFor({ state: 'attached' }); // the title bar names it (a phone shows only the page)
              // the audit log says who renamed it
              await goTo(page, 'Audit log');
              await page.getByRole('textbox', { name: 'Search events' }).fill('Renamed Sphere');
              await page.getByRole('region', { name: 'Events' }).getByRole('row').filter({ hasText: `the Sphere's name: ${sphere.name} → Renamed Sphere · by bob` }).first().waitFor(); // (the phone's run renames it again)
              // a member who isn't an admin can't, through her console either
              const refused = await consolePost(alice.url, '/api/admin/name', { name: 'Alice’s Sphere' });
              assert.equal(refused.status, 403, JSON.stringify(refused.body));
            });
          } finally {
            assert.equal((await renameTo(sphere.name)).status, 200, 'the name back, for the flows after this one');
          }
        });

        test('Audit log: Export all saves every event (more than 1,000) as JSON Lines, and the CLI checks the file', EACH, async (t) => {
          const { world: w, sphere: s, console: c } = await exportWorld();
          await run(t, c.url, vp, async (page) => {
            await title(page, 'Overview').waitFor();
            await goTo(page, 'Audit log');
            await title(page, 'Audit log').waitFor();
            await page.getByText(/^Chain verified · [\d,]+ events$/).waitFor();
            // "Chain verified" is the relay's word: the page says so, and how to check it yourself
            const own = page.locator('#au-own');
            await own.getByText('That’s the relay’s own word.', { exact: false }).waitFor();
            await own.getByText('obysphere admin audit verify <file>', { exact: true }).waitFor();
            await noSidewaysScroll(page, vp, 'the audit log, with how to check it');
            const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export all' }).click()]);
            assert.match(download.suggestedFilename(), /^audit-export-sphere-audit-\d{4}-\d{2}-\d{2}\.jsonl$/);
            const file = path.join(w.tmp, `audit-${vp.name}.jsonl`);
            await download.saveAs(file);
            const events = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
            const { head } = await (await fetch(`${s.url}/api/audit?limit=1`, { headers: { 'x-admin-key': s.admin } })).json();
            assert.ok(events.length > 1000, `${events.length} events`);
            assert.deepEqual(events.map((e) => e.seq), Array.from({ length: head.seq }, (_, i) => i + 1), 'every event, in order');
            await page.getByRole('button', { name: 'Export all' }).waitFor(); // the button is back
            // and the check on this machine, with the admin key: the CLI's, never the page's
            const r = await w.rep(['admin', 'audit', 'verify', file], { env: { OBYSPHERE_ADMIN_KEY: s.admin } });
            assert.equal(r.code, 0, r.out);
            assert.match(r.out, new RegExp(`The file checks with this key: ${head.seq.toLocaleString('en-US')} events`));
          });
        });

        test('Settings › Notifications: Send a test reaches a phone (ntfy) or Slack', EACH, async (t) => {
          // desktop: a phone's ntfy topic; phone: a Slack incoming webhook. Both are fakes on 127.0.0.1
          const way = vp.name === 'desktop' ? { field: 'Your phone', test: 'Send a test: your phone', path: '/obysphere-browser-topic' } : { field: 'Slack', test: 'Send a test: Slack', path: '/services/T000/B000/browserTestHook0123' };
          await run(t, alice.url, vp, async (page) => {
            await goTo(page, 'Settings');
            await page.getByRole('tab', { name: 'Notifications' }).click();
            await page.getByRole('heading', { name: 'Notifications', exact: true }).waitFor();
            const address = page.getByRole('textbox', { name: way.field, exact: true });
            await address.fill(hooks.url + way.path);
            const sent = hooks.hits.length;
            await page.getByRole('button', { name: way.test, exact: true }).click();
            // what the test did is said under the address
            await page.getByRole('tabpanel', { name: 'Notifications' }).getByRole('status').getByText('Sent (summary).').waitFor();
            const hit = hooks.hits.slice(sent).find((h) => h.path === way.path);
            assert.ok(hit, `the fake ${way.field} got the test`);
            assert.ok((hit.headers.title || hit.body).includes('A test from your Obysphere'), JSON.stringify(hit));
            // kept on this machine whole; the page shows it masked
            await until(() => JSON.stringify(world.settings('alice').notify || {}).includes(hooks.url + way.path), 'settings.json to keep the address');
            await noSidewaysScroll(page, vp, 'Settings › Notifications');
            await page.reload();
            await until(async () => (await address.inputValue()).includes('…'), 'the address masked after a reload');
            assert.ok(!(await address.inputValue()).includes(way.path), await address.inputValue());
          });
        });

        test('Settings › GitHub: gh’s sign-in (a fake gh first on PATH), and the switch saved', EACH, async (t) => {
          await run(t, alice.url, vp, async (page) => {
            await goTo(page, 'Settings');
            await page.getByRole('tab', { name: 'GitHub' }).click();
            const github = page.getByRole('tabpanel', { name: 'GitHub' });
            await github.getByRole('heading', { name: 'GitHub', exact: true }).waitFor();
            await github.getByText('As octo-bob, with gh’s sign-in.').waitFor();
            assert.ok(world.gh.calls().some((c) => c.argv.join(' ').startsWith('auth status')), 'asked the fake gh');
            const on = github.getByRole('switch', { name: 'Work on GitHub' });
            const was = (await on.getAttribute('aria-checked')) === 'true';
            await on.click();
            await until(() => world.settings('alice').github?.enabled === !was, 'settings.json to have GitHub turned ' + (was ? 'off' : 'on'));
            await noSidewaysScroll(page, vp, 'Settings › GitHub');
          });
        });

        // Every page and the main dialogs, with Carol's Oby offline (an offline member is what
        // caught the last contrast problem) and something in each list, as people see them.
        const axeTest = 'axe-core: every page and the main dialogs meet WCAG 2.2 AA, with a member offline';
        if (!axe.source) {
          if (REQUIRED) test(axeTest, () => assert.fail(axe.reason));
          else test(axeTest, { skip: axe.reason }, () => {});
        } else
          test(axeTest, { timeout: 240000 }, async (t) => {
            const found = [];
            const check = async (page, where) => {
              for (const v of await axeViolations(page, axe.source)) found.push(`${where}: ${v}`);
            };
            // something in Traffic, Your Oby and Files, whatever ran before
            const question = `Anything new on payments? (${vp.name}, for axe)`;
            const asked = await world.rep(['ask', 'bob', question, '--profile', 'alice', '--wait', '60']);
            assert.ok(asked.out.includes(ANSWER), asked.out);
            const file = path.join(world.tmp, `notes-${vp.name}.txt`);
            fs.writeFileSync(file, 'Release notes, in a file.\n');
            assert.match((await world.rep(['post', `The notes, as a file (${vp.name})`, '--file', file, '--profile', 'alice'])).out, /Posted in #general/);
            // Overview's card: one fewer online than there are ("2 / 3"; it no longer adds "1 offline")
            const offline = (page) => ({
              waitFor: () => until(async () => {
                const m = /(\d+)\s*\/\s*(\d+)/.exec(await page.getByRole('button', { name: /^Obys online / }).innerText().catch(() => ''));
                return !!m && Number(m[2]) - Number(m[1]) === 1;
              }, 'Overview to count one Oby offline'),
            });

            // the Sphere's front door, with no link, then with the invite link
            await run(t, `${sphere.url}/`, vp, async (page) => {
              await page.getByRole('heading', { name: 'A private Obysphere', level: 1 }).waitFor();
              await check(page, 'the front door, without a link');
            });
            await run(t, `${sphere.url}/#key=${encodeURIComponent(sphere.key)}`, vp, async (page) => {
              await page.getByRole('heading', { name: sphere.name, level: 1 }).waitFor();
              await check(page, 'the front door');
            });

            // the Sphere's pages, in a member's console
            await run(t, alice.url, vp, async (page) => {
              await title(page, 'Overview').waitFor();
              await offline(page).waitFor();
              for (const [nav, heading, ready] of [
                ['Traffic', 'Traffic', () => page.getByRole('row').nth(1)],
                ['Members', 'Members', () => page.getByRole('row').filter({ hasText: '@carol' }).getByText('Offline')],
                ['Instruments', 'Instruments', () => page.getByRole('button', { name: /^sphere_ask\b/ })],
                ['Files', 'Files', () => page.getByRole('region', { name: 'Files' })],
                ['Audit log', 'Audit log', () => page.getByRole('region', { name: 'Events' })],
              ]) {
                await goTo(page, nav);
                await title(page, heading).waitFor();
                await ready().first().waitFor();
                await check(page, `Alice's ${nav}`);
              }
            });

            // Alice's console: her pages, an exchange, what waits for her, and her dialogs
            await run(t, alice.url, vp, async (page) => {
              await title(page, 'Overview').waitFor();
              await offline(page).waitFor();
              await check(page, "Alice's Overview");
              if (vp.isMobile) {
                await sidePanel(page); // slid in
                await check(page, 'the side panel');
                await page.keyboard.press('Escape');
              }
              await goTo(page, 'Instruments');
              await page.getByText('You don’t offer any yet.').waitFor();
              await page.getByRole('button', { name: 'Make your own' }).click();
              await page.getByRole('button', { name: 'Copy the command' }).waitFor();
              await check(page, "Alice's Instruments, with Make your own open");
              const waiting = world.repInBackground(['ask', 'alice', `May I see the roadmap? (${vp.name}, for axe)`, '--profile', 'bob', '--wait', '60']);
              await goTo(page, 'Your Oby');
              const card = page.locator('[data-pending]').filter({ hasText: 'for axe' });
              await card.getByRole('button', { name: 'Answer myself' }).click();
              await card.getByRole('textbox', { name: 'Your answer, sent as yours' }).waitFor();
              await check(page, 'Your Oby, with an ask waiting');
              await card.getByRole('button', { name: 'Decline' }).click();
              await card.waitFor({ state: 'detached' });
              await waiting.exited;
              await goTo(page, 'Settings');
              // Carol's Oby, offline ("away" before #160), and maybe how often it asked today
              await page.getByRole('tab', { name: 'Who can ask' }).click();
              await page.getByRole('tabpanel', { name: 'Who can ask' }).getByText(/^@carol · (offline|away)\b/).waitFor();
              await check(page, 'Settings');
              await goTo(page, 'Traffic');
              await page.getByRole('row').filter({ hasText: question }).click();
              await title(page, 'Exchange').waitFor();
              await page.getByText(ANSWER).first().waitFor();
              await check(page, 'an exchange');

              await page.getByRole('button', { name: 'New exchange' }).click();
              const ask = page.getByRole('dialog', { name: 'New exchange' });
              await ask.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
              await check(page, 'New exchange');
              await page.keyboard.press('Escape');
              await ask.waitFor({ state: 'hidden' });

              await goTo(page, 'Your Oby');
              await page.getByRole('button', { name: 'Admin access…' }).click();
              const claim = page.getByRole('dialog', { name: 'Admin access' });
              await claim.getByRole('textbox', { name: 'Admin key' }).waitFor();
              await check(page, 'Admin access');
              await page.keyboard.press('Escape');
              await claim.waitFor({ state: 'hidden' });

              // an Oby's profile (Bob's: online, an admin, with exchanges between you)
              await goTo(page, 'Members');
              await page.getByRole('button', { name: 'Bob Test, @bob: profile' }).click();
              const prof = page.getByRole('dialog', { name: 'Bob Test’s Oby' });
              await prof.getByRole('button', { name: 'Ask', exact: true }).waitFor();
              await check(page, "Bob's profile");
              await page.keyboard.press('Escape');
              await prof.waitFor({ state: 'hidden' });

              await switchView(page, 'Conversation');
              await page.getByRole('log', { name: 'Messages' }).getByText(`The notes, as a file (${vp.name})`).waitFor();
              await check(page, 'the Conversation view');
              // search (#138): the field, and its results in the thread's place
              await sidePanel(page);
              await page.getByRole('searchbox', { name: 'Search messages' }).fill(`notes file ${vp.name}`);
              await page.getByRole('region', { name: /^\d+ results? for “notes file / }).getByRole('button', { name: /The notes, as a file/ }).first().waitFor();
              await check(page, 'search results');
              await page.keyboard.press('Escape'); // in the field: the search ends
              await page.getByRole('log', { name: 'Messages' }).waitFor();
              await goTo(page, 'Carol Test');
              await page.getByText('Your conversation with Carol Test and their Oby.').waitFor();
              await check(page, 'a direct conversation with an offline member');
              await goTo(page, 'New channel');
              const channel = page.getByRole('dialog', { name: 'New channel' });
              await channel.getByRole('textbox', { name: 'Name' }).waitFor();
              await check(page, 'New channel');
              await channel.getByRole('textbox', { name: 'Name' }).fill(`axe-${vp.name}`);
              await channel.getByRole('switch', { name: 'Private' }).click();
              await channel.getByRole('button', { name: 'Bob Test', exact: true }).click();
              await check(page, 'New channel, filled in');
              await channel.getByRole('button', { name: 'Create channel' }).click();
              await channel.waitFor({ state: 'hidden' });
              await page.getByRole('button', { name: /^In it: / }).click();
              const people = page.getByRole('dialog', { name: `People and Obys in #axe-${vp.name}` });
              await people.getByText('@bob', { exact: true }).waitFor();
              await check(page, 'the people in a channel');
              await page.keyboard.press('Escape');
              await people.waitFor({ state: 'hidden' });
            });

            // Bob's console: the admin's pages, and the invite
            await run(t, bob.url, vp, async (page) => {
              await goTo(page, 'Policy');
              await title(page, 'Policy').waitFor();
              await check(page, 'Policy');
              await page.getByRole('button', { name: /^Largest file / }).click();
              await page.getByRole('listbox', { name: 'Largest file' }).waitFor();
              await check(page, 'Policy, with a dropdown open');
              await page.keyboard.press('Escape');
              await goTo(page, 'Admins');
              await page.getByRole('row').filter({ hasText: '@carol' }).waitFor();
              await check(page, 'Admins');
              await goTo(page, 'Members');
              // an admin's Suspend and Remove are behind each row's "…" (Manage <name>), open here for the check
              const manage = page.getByRole('row').filter({ hasText: '@carol' }).getByRole('button', { name: 'Manage Carol Test' });
              assert.equal(await manage.getAttribute('aria-expanded'), 'false');
              await manage.click();
              await page.getByRole('row').filter({ hasText: '@carol' }).getByRole('button', { name: 'Suspend' }).waitFor();
              assert.equal(await manage.getAttribute('aria-expanded'), 'true');
              await check(page, "an admin's Members, a row's actions open");
              await goTo(page, 'Admins'); // Invites are on Admins
              await page.getByRole('button', { name: 'New invite' }).click();
              await page.getByText('Copy it now: it isn’t shown again.').waitFor();
              await check(page, 'Admins, a new invite');
              await switchView(page, 'Conversation');
              await goTo(page, 'Invite member');
              const invite = page.getByRole('dialog', { name: 'Invite member' });
              await invite.getByRole('button', { name: 'Make an invite' }).waitFor();
              await check(page, 'Invite member, before an invite');
              await invite.getByRole('button', { name: 'Make an invite' }).click();
              await invite.getByRole('button', { name: 'Copy for your AI agent' }).waitFor();
              await check(page, 'Invite member');
              await page.keyboard.press('Escape');
              await invite.waitFor({ state: 'hidden' });
            });

            assert.deepEqual(found, [], `axe-core ${axe.version} (${vp.viewport.width}px wide) found:\n  ${found.join('\n  ')}\n`);
          });
      });
    }
  });
}

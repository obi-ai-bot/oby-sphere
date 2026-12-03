// The headers both pages are served with (#217): the Sphere's front door (public/sphere.html, from
// the relay) and the console (public/index.html, from `rep.mjs ui`). A relay, one member and its
// console on this machine; and, when the browser tests run, both pages in Chromium. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, relay, tempDir, freePort, until } from './relay-hardening-helpers.mjs';
import { loadChromium } from './browser-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REP = path.join(ROOT, 'rep.mjs');
// one directive of a CSP, as its sources
const directive = (csp, name) => new RegExp(`(?:^|;)\\s*${name} ([^;]*)`).exec(csp || '')?.[1].trim().split(/\s+/) ?? null;

let tmp, r, ui, pages;
const procs = new Set();
before(async () => {
  tmp = tempDir('page-headers');
  const home = path.join(tmp.dir, 'reps');
  const work = path.join(tmp.dir, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'relay') }, { tmp: tmp.dir });
  const env = { ...process.env, OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_CHROME: '0' };
  const joined = await new Promise((resolve) => {
    const p = spawn(process.execPath, [REP, 'join', `${r.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', work], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', () => resolve(out));
  });
  assert.match(joined, /joined/, joined);
  const port = await freePort();
  ui = spawn(process.execPath, [REP, 'ui', '--profile', 'alice', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(ui);
  let out = '';
  ui.stdout.on('data', (d) => (out += d));
  ui.stderr.on('data', (d) => (out += d));
  assert.ok(await until(() => /your console for/.test(out), 15000), `the console starts:\n${out}`);
  // each page as its server sends it
  pages = { 'the front door': `${r.base}/`, 'the console': `http://127.0.0.1:${port}/` };
});
after(async () => {
  for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
  await r?.stop();
  tmp?.remove();
});
const get = async (url) => {
  const res = await fetch(url);
  return { headers: res.headers, html: await res.text() };
};

describe('the headers of both pages', () => {
  // #217: style-src allowed any inline <style>, so markup that got into a page somehow (whatever
  // the escaping missed) could restyle it: hide a warning, lay a button over another, or read an
  // attribute's value out a character at a time through selectors
  test("a <style> element applies only with the response's nonce (style-src-elem), and the page's own carries it", async () => {
    for (const [name, url] of Object.entries(pages)) {
      const { headers, html } = await get(url);
      const csp = headers.get('content-security-policy');
      const nonce = /'nonce-([^']+)'/.exec(directive(csp, 'script-src')?.join(' ') || '')?.[1];
      assert.ok(nonce, `${name}: a script nonce: ${csp}`);
      const elem = directive(csp, 'style-src-elem');
      assert.ok(elem, `${name}: a style-src-elem: ${csp}`);
      assert.ok(elem.includes(`'nonce-${nonce}'`), `${name}: ${elem}`);
      assert.ok(!elem.includes("'unsafe-inline'") && !elem.includes('*'), `${name}: ${elem}`);
      const styles = html.match(/<style\b[^>]*>/g) || [];
      assert.ok(styles.length >= 1, `${name}: its style sheet`);
      for (const s of styles) assert.equal(s, `<style nonce="${nonce}">`, name);
      // a second load gets a nonce of its own
      const again = /'nonce-([^']+)'/.exec((await get(url)).headers.get('content-security-policy'))?.[1];
      assert.notEqual(again, nonce, name);
    }
  });
});

describe('what a page lets the browser do ahead of a click', () => {
  // #217: a browser looks up the host of each link on a page before anyone clicks it; a link a
  // member wrote then tells whoever runs its domain's DNS that someone opened the page, and when
  test('neither page lets the browser look up its links ahead of a click (X-DNS-Prefetch-Control: off)', async () => {
    for (const [name, url] of Object.entries(pages)) assert.equal((await get(url)).headers.get('x-dns-prefetch-control'), 'off', name);
  });
});

// ---- in a real browser
const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const { chromium, reason } = await loadChromium();

describe('the headers of both pages, in a real browser', () => {
  if (!chromium) {
    if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
    else test('the headers of both pages, in a real browser', { skip: reason }, () => {});
    return;
  }
  let browser;
  before(async () => (browser = await chromium.launch()));
  after(async () => browser?.close());

  // #217
  test("the page's own styles apply, and a <style> put into the page does not", { timeout: 60000 }, async () => {
    for (const [name, url] of Object.entries(pages)) {
      const page = await browser.newPage();
      const refused = [];
      page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy/.test(m.text())) refused.push(m.text()); });
      await page.goto(url);
      await page.waitForLoadState('load');
      const before = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      assert.notEqual(before, 'rgba(0, 0, 0, 0)', `${name}: its own style sheet applies`);
      assert.deepEqual(refused, [], `${name}: nothing of its own refused`);
      // markup that got in: a <style> of its own
      const after = await page.evaluate(() => {
        const s = document.createElement('style');
        s.textContent = 'body { background-color: rgb(255, 0, 255) !important; }';
        document.head.append(s);
        return getComputedStyle(document.body).backgroundColor;
      });
      assert.equal(after, before, `${name}: a <style> without the nonce doesn't apply`);
      await page.close();
    }
  });
});

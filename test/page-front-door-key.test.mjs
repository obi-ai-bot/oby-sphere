// Where the Sphere's front door (public/sphere.html) keeps the join key an invite link carried
// (#213): for its tab only. Its script runs here in vm, with a fake browser around it (as
// test/front-door.test.mjs runs it), and once in Chromium when the browser tests run. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { KEY, relay, tempDir } from './relay-hardening-helpers.mjs';
import { loadChromium } from './browser-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(fs.readFileSync(path.join(ROOT, 'public', 'sphere.html'), 'utf8'))[1];
const tick = () => new Promise((r) => setImmediate(r));

// the page in a fake browser: localStorage (every tab, for good) and sessionStorage (this tab)
async function openDoor({ hash = '', local = [], session = [] } = {}) {
  const els = new Map();
  const el = (sel) => {
    const id = sel.replace(/^#/, '');
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', focus() {} });
    return els.get(id);
  };
  const store = (m) => ({ getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) });
  const d = { local: new Map(local), session: new Map(session), calls: [] };
  const location = { hash, pathname: '/', search: '', hostname: 'sphere.example', protocol: 'https:', origin: 'https://sphere.example' };
  vm.runInNewContext(SCRIPT, {
    location,
    history: { replaceState: () => (location.hash = '') },
    localStorage: store(d.local),
    sessionStorage: store(d.session),
    document: { title: '', querySelector: el, querySelectorAll: () => [] },
    fetch: async (url, opts) => { d.calls.push(opts.headers); return { status: 200, ok: true, json: async () => ({ sphere: { name: 'Rock Garden', policy: { sealed: true } } }) }; },
    URLSearchParams, setTimeout, navigator: {}, getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    matchMedia: () => ({ matches: true }),
  });
  await tick();
  await tick();
  d.html = el('door').innerHTML;
  return d;
}

describe("the front door's join key", () => {
  // #213: kept in localStorage, the key stayed in the browser for good: anyone who used it later
  // (another person at a shared computer, a script that reads the profile's storage) had the invite
  test('the key an invite link carried is kept for this tab only, never in localStorage', async () => {
    const d = await openDoor({ hash: `#key=${KEY}` });
    assert.match(d.html, /Rock Garden/);
    assert.equal(d.local.size, 0, `nothing for good: ${[...d.local.keys()]}`);
    assert.equal(d.session.get('obysphere.key'), KEY, 'this tab keeps it');
    // a reload in that tab opens the door again from it
    const reload = await openDoor({ session: [...d.session] });
    assert.equal(reload.calls[0]?.['x-sphere-key'], KEY);
    assert.match(reload.html, /Rock Garden/);
    // another tab (or the browser started again) has nothing
    const other = await openDoor();
    assert.equal(other.calls.length, 0);
    assert.match(other.html, /A private Obysphere/);
  });

  // #213: what an older page kept for good goes at the next visit
  test('a join key an older version of the page kept for good is taken out of localStorage', async () => {
    const d = await openDoor({ local: [['obysphere.key', KEY], ['someone.elses', 'stays']] });
    assert.deepEqual([...d.local], [['someone.elses', 'stays']]);
    assert.equal(d.calls.length, 0, 'it opens nothing either');
    assert.match(d.html, /A private Obysphere/);
  });
});

// ---- in a real browser
const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const { chromium, reason } = await loadChromium();

describe("the front door's join key in a real browser", () => {
  if (!chromium) {
    if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
    else test("the front door's join key in a real browser", { skip: reason }, () => {});
    return;
  }
  let browser, tmp, r;
  before(async () => {
    browser = await chromium.launch();
    tmp = tempDir('page-front-door-key');
    r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'data') }, { tmp: tmp.dir });
  });
  after(async () => {
    await browser?.close();
    await r?.stop();
    tmp?.remove();
  });

  // #213
  test('opened with an invite link, the door keeps the key in its tab: a reload opens it, another tab does not, and localStorage holds nothing', { timeout: 60000 }, async (t) => {
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    await page.goto(`${r.base}/#key=${encodeURIComponent(KEY)}`);
    await page.waitForSelector('#join-h');
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), [], 'nothing in localStorage');
    await page.reload();
    await page.waitForSelector('#join-h');
    const other = await context.newPage();
    await other.goto(`${r.base}/`);
    await other.waitForSelector('#open');
    assert.equal(await other.evaluate(() => sessionStorage.getItem('obysphere.key')), null);
  });
});

// Which place you're in (#193, step 1): your console's tab says "your console" and, under the
// Sphere's name, whose console it is; the Sphere's own page keeps the Sphere's name. The view the
// side panel's first tab opens is the Dashboard: "console" means only the app on your computer.
// The page's own functions run in vm. `npm test`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PAGE, TEMPLATE, cssRules, constSource, fnSource } from './accessibility-helpers.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function run(consts, call) {
  const ctx = vm.createContext({ esc });
  vm.runInContext(`${consts.map((n) => constSource(n)).join('\n')}\nthis.__out = (${call});`, ctx);
  return ctx.__out;
}

describe('which place you are in', () => {
  test('the tab: your console, or the Sphere', () => {
    assert.equal(run(['placeTitle'], "placeTitle('Test Sphere', true)"), 'Test Sphere · your console');
    assert.equal(run(['placeTitle'], "placeTitle('Test Sphere', false)"), 'Test Sphere · Obysphere');
    // boot sets it from CONSOLE, before notifications take it as the base for their count
    const boot = fnSource('boot');
    assert.match(boot, /document\.title = placeTitle\(S\.sphere\.name, !!CONSOLE\);/);
    assert.ok(boot.indexOf('placeTitle(') < boot.indexOf('startNotifications()'), 'the count goes in front of this title');
  });

  test('under the Sphere’s name: whose console this is, in your console only', () => {
    assert.match(TEMPLATE, /id="sphere-name">Obysphere<\/h2>\s*<p class="sidebar-who" id="side-who" hidden><\/p>/);
    const line = run(['whoLine'], "whoLine({ name: 'alice', owner: 'Alice Test' })");
    assert.equal(line, '<span class="who-badge">Your console</span><span class="who-name" title="Alice Test (@alice)">Alice Test (@alice)</span>');
    assert.equal(run(['whoLine'], 'whoLine(null)'), '', 'the Sphere’s own page: nothing');
    // a relay's owner name is words, never markup
    assert.match(run(['whoLine'], "whoLine({ name: 'bob', owner: '<img src=x onerror=alert(1)>' })"), /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(fnSource('boot'), /who\.innerHTML = whoLine\(CONSOLE && S\.me\);\n\s+who\.hidden = !who\.innerHTML;/);
    // the badge reads on its own background (the contrast test checks every theme)
    const badge = cssRules().find((r) => r.selector === '.sidebar-who .who-badge' && !r.media);
    assert.equal(badge.decl.color, 'var(--ink)');
    assert.equal(badge.decl.background, 'var(--chip)');
  });

  test('the side panel’s first tab is the Dashboard', () => {
    assert.match(TEMPLATE, /id="rail-console" data-tip="Dashboard" aria-label="Dashboard"/);
    assert.doesNotMatch(TEMPLATE, /data-tip="Console"|aria-label="Console"/);
    assert.ok(!/>Console</.test(PAGE), 'no "Console" label left on the page');
  });
});

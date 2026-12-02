// You aren't a picture in your own console: no avatar at the foot of the side panel's rail and no
// account button in the title bar. What the account menu held is in the side panel already (Your
// Oby, Settings, and Policy and Admins for an admin); a member's Admin access… is on Your Oby,
// beside Settings. The page's own functions run in vm. `npm test`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PAGE, TEMPLATE, STYLE, fnSource, constSource } from './accessibility-helpers.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// the page's functions, run with what's given; anything else they call returns ''
function run(names, call, given = {}) {
  const base = { esc, ...given };
  const ctx = vm.createContext(new Proxy(base, {
    has: () => true,
    get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : k in globalThis ? globalThis[k] : () => ''),
  }));
  vm.runInContext(`${names.map((n) => fnSource(n)).join('\n')}\nthis.__out = (${call});`, ctx);
  return base.__out;
}

describe('no avatar of you in your console', () => {
  test('neither corner draws you, and nothing is left of the account menu', () => {
    assert.doesNotMatch(TEMPLATE, /id="rail-me"|class="rail-foot"/, 'the rail ends with its tabs');
    assert.doesNotMatch(TEMPLATE, /id="bar-account"/, 'the title bar ends with New exchange');
    for (const gone of ['renderAccount', 'toggleAccount', 'account-button', 'account-menu', 'account-who', 'rail-me']) {
      assert.ok(!PAGE.includes(gone), `${gone} is gone`);
    }
    assert.doesNotMatch(STYLE, /\.account\b|\.rail-foot\b/);
    assert.throws(() => fnSource('person'), 'the initials of you were only for those two');
    // the side panel still has every page the menu had
    const nav = constSource('NAV');
    for (const k of ['you', 'settings', 'policy', 'admins']) assert.match(nav, new RegExp(`\\['${k}', `), k);
  });

  test('a member claims admin from Your Oby, beside Settings; an admin sees no such button', () => {
    const page = (admin, CONSOLE = {}) => run(['pageYou'], 'pageYou()', {
      S: { me: { id: 'a_alice', name: 'alice', owner: 'Alice Test' }, agents: new Map(), admin },
      CONSOLE,
      head: (title, sub, actions) => `<header>${actions}</header>`,
    });
    const member = /<header>(.*?)<\/header>/.exec(page(false))[1];
    assert.equal(member, '<div class="page-acts"><button class="set-button" data-admin-claim>Admin access…</button><button class="set-button" data-page="settings">Settings</button></div>');
    const admin = /<header>(.*?)<\/header>/.exec(page(true))[1];
    assert.equal(admin, '<div class="page-acts"><button class="set-button" data-page="settings">Settings</button></div>', 'Policy and Admins are in the side panel');
    assert.equal(/<header>(.*?)<\/header>/.exec(page(false, null))[1], '', 'the Sphere’s own page: no console, no claim');
    // the button opens the same dialog the menu item did
    assert.match(fnSource('wireYou'), /document\.querySelector\('#page \[data-admin-claim\]'\);\n\s+if \(claim\) claim\.onclick = \(\) => openAdmin\('claim'\);/);
  });

  test('the + menu is the only menu the keyboard code knows', () => {
    assert.match(fnSource('a11yFocused'), /const owner = t\.closest\?\.\('#add-panel\[role="menu"\]'\) \? \$\('#plus'\) : null;/);
    assert.doesNotMatch(fnSource('a11yEscape'), /Account/);
    assert.doesNotMatch(fnSource('a11ySetup'), /Account/);
  });
});

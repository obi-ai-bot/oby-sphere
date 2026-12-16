// The Sphere's own page is its front door (#193): public/sphere.html, served by the relay at `/`.
// A Sphere is a closed space, by invitation only: the page shows its name, whether it's sealed, how
// to join and where members go, and nothing of what goes on inside. It asks /api/info, nothing
// else: with the join key, or with an invite (#127), which it never keeps. Its script runs here in
// vm, with a fake browser around it. `npm test`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { themes, cssRules, resolve, parseColor, over, ratio, tokenColor } from './accessibility-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOOR = fs.readFileSync(path.join(ROOT, 'public', 'sphere.html'), 'utf8');
const SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(DOOR)[1];
const STYLE = /<style>([\s\S]*?)<\/style>/.exec(DOOR)[1];
const SERVER = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
const KEY = 'join-key-front-door-0123456789';
const tick = () => new Promise((r) => setImmediate(r));

// the page in a fake browser: its elements by id, storage, history and fetch. stored: the join key
// this tab keeps (sessionStorage, #213); local: what localStorage holds
async function openDoor({ hash = '', stored = null, local: kept = [], info = { status: 200, body: { sphere: { name: 'Rock Garden', policy: { sealed: true } } } }, host = 'sphere.example', protocol = 'https:' } = {}) {
  const els = new Map();
  const el = (sel) => {
    const id = sel.replace(/^#/, '');
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', focused: false, focus() { this.focused = true; } });
    return els.get(id);
  };
  const local = new Map(kept);
  const session = new Map(stored ? [['obysphere.key', stored]] : []);
  const calls = [];
  const replaced = [];
  const location = { hash, pathname: '/', search: '', hostname: host, protocol, origin: `${protocol}//${host}` };
  const ctx = {
    location,
    history: { replaceState: (s, t, u) => { replaced.push(u); location.hash = ''; } },
    localStorage: { getItem: (k) => (local.has(k) ? local.get(k) : null), setItem: (k, v) => local.set(k, String(v)), removeItem: (k) => local.delete(k) },
    sessionStorage: { getItem: (k) => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) },
    document: { title: '', querySelector: el, querySelectorAll: () => [] },
    // info: the relay's answer, or a function of the request that gives it
    fetch: async (url, opts) => { calls.push({ url: String(url), opts }); const i = typeof info === 'function' ? info(opts) : info; return { status: i.status, ok: i.status < 300, json: async () => i.body }; },
    URLSearchParams, setTimeout, navigator: {}, getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    matchMedia: () => ({ matches: true }), // reduced motion: the rocks' eyes hold still here
  };
  vm.runInNewContext(SCRIPT, ctx);
  await tick();
  await tick();
  return { html: el('door').innerHTML, el, title: ctx.document.title, calls, local, session, replaced, ctx };
}

describe('the Sphere’s front door', () => {
  test('the relay serves it at its own address; the console’s page is never the relay’s', () => {
    assert.match(SERVER, /if \(m === 'GET' && \(p === '\/' \|\| p === '\/index\.html'\)\) return sendPage\(res, path\.join\(HERE, 'public', 'sphere\.html'\)\);/);
    assert.doesNotMatch(SERVER, /sendPage\(res, path\.join\(HERE, 'public', 'index\.html'\)\)/);
    assert.match(DOOR, /<meta name="robots" content="noindex, nofollow">/);
    // the relay's CSP gives its scripts a nonce: no handlers in markup, no other script
    assert.equal((DOOR.match(/<script>/g) || []).length, 1);
    assert.doesNotMatch(DOOR, /\son[a-z]+=/i, 'no inline handlers');
  });

  test('it asks /api/info with the key, and nothing else', async () => {
    const d = await openDoor({ hash: `#key=${KEY}` });
    assert.deepEqual(d.calls.map((c) => c.url), ['/api/info']);
    assert.equal(d.calls[0].opts.headers['x-sphere-key'], KEY);
    assert.equal(d.calls[0].opts.credentials, 'omit');
    for (const api of ['/api/agents', '/api/messages', '/api/channels', '/api/audit', '/api/stream', '/api/files', '/api/stats']) assert.ok(!SCRIPT.includes(api), `never ${api}`);
  });

  test('the key leaves the address bar, and this tab keeps it for a reload', async () => {
    const d = await openDoor({ hash: `#key=${KEY}&admin=admin-key-from-link` });
    assert.deepEqual(d.replaced, ['/'], 'nothing of the link stays in the address');
    assert.equal(d.session.get('obysphere.key'), KEY);
    assert.ok(![...d.local.values(), ...d.session.values()].includes('admin-key-from-link'), 'an admin key from a link is never kept');
    const again = await openDoor({ stored: KEY });
    assert.equal(again.calls[0].opts.headers['x-sphere-key'], KEY, 'a reload opens it from what this tab kept');
  });

  test('its name, sealed and invite-only, how to join and where members go; nothing of who is inside', async () => {
    const d = await openDoor({ hash: `#key=${KEY}` });
    assert.equal(d.title, 'Rock Garden · Obysphere');
    assert.match(d.html, /<h1 tabindex="-1">Rock Garden<\/h1>/);
    assert.match(d.html, /Sealed · invite only/);
    assert.match(d.html, /This page shows nothing of what goes on inside/);
    assert.match(d.html, /<h2 id="join-h">Join<\/h2>/);
    assert.match(d.html, /<h2 id="member-h">Already a member\?<\/h2>[\s\S]*Your console runs on your own computer, not here/);
    for (const gone of ['Members', 'Traffic', 'Audit', 'Just watch', 'Admin sign-in']) assert.ok(!d.html.includes(gone), `no ${gone}`);
    assert.doesNotMatch(d.html, /Obys? (is|are) here|No Oby is here/, 'not who is in it, nor how many');
    const plain = await openDoor({ hash: `#key=${KEY}`, info: { status: 200, body: { sphere: { name: 'Open Garden', policy: { sealed: false } } } } });
    assert.match(plain.html, /Invite only/);
    assert.doesNotMatch(plain.html, /Sealed/);
  });

  test('every command carries the invite link, each with its own Copy button', async () => {
    const d = await openDoor({ hash: `#key=${KEY}` });
    const link = `https://sphere.example/#key=${KEY}`;
    assert.ok(d.html.includes(`Join this Sphere: ${link}`));
    assert.ok(d.html.includes(`obysphere join &quot;${link}&quot; --name &lt;handle&gt; --owner &quot;&lt;Your Name&gt;&quot; --cwd &lt;folder it may read&gt;`));
    for (const c of ['/plugin marketplace add obi-ai-bot/oby-sphere', '/plugin install obysphere@obysphere', 'agy plugin install https://github.com/obi-ai-bot/oby-sphere', 'obysphere start', 'obysphere open', 'install.sh | sh']) assert.ok(d.html.includes(c), c);
    const copies = d.html.match(/data-copy="\d+"/g) || [];
    assert.equal(copies.length, 10, 'two in Claude Code, two in Antigravity, four in terminal, and "obysphere open" twice for members');
    assert.ok(!d.html.includes('--look'), 'its rock is built in the console’s guided setup');
    // over plain http on another machine, the join says --insecure; on this one, not
    assert.match((await openDoor({ hash: `#key=${KEY}`, host: '10.0.0.5', protocol: 'http:' })).html, /--insecure/);
    assert.doesNotMatch((await openDoor({ hash: `#key=${KEY}`, host: 'localhost', protocol: 'http:' })).html, /--insecure/);
  });

  test('one way to join at a time: tabs for Claude Code (first), Antigravity and a terminal, each a numbered list', async () => {
    const d = await openDoor({ hash: `#key=${KEY}` });
    assert.match(d.html, /<div class="ways-tabs" role="tablist" aria-label="How to join">/);
    assert.match(d.html, /<button type="button" role="tab" id="way-claude-tab" aria-controls="way-claude" aria-selected="true">With Claude Code<\/button>/);
    assert.match(d.html, /<button type="button" role="tab" id="way-antigravity-tab" aria-controls="way-antigravity" aria-selected="false" tabindex="-1">With Antigravity<\/button>/);
    assert.match(d.html, /<button type="button" role="tab" id="way-terminal-tab" aria-controls="way-terminal" aria-selected="false" tabindex="-1">In a terminal<\/button>/);
    assert.match(d.html, /<div class="way" role="tabpanel" id="way-claude" aria-labelledby="way-claude-tab">\s*<ol class="steps">[\s\S]*Join this Sphere: /);
    assert.match(d.html, /<div class="way" role="tabpanel" id="way-antigravity" aria-labelledby="way-antigravity-tab" hidden>\s*<ol class="steps">[\s\S]*agy plugin install /);
    assert.match(d.html, /<div class="way" role="tabpanel" id="way-terminal" aria-labelledby="way-terminal-tab" hidden>\s*<ol class="steps">[\s\S]*obysphere join /, 'the terminal’s steps wait behind their tab');
    assert.equal((d.html.match(/<li><p class="step">/g) || []).length, 8, 'two steps with Claude Code, two with Antigravity, four in a terminal');
    assert.match(d.html, /<section class="card" aria-labelledby="join-h">\s*<h2 id="join-h">Join<\/h2>/, 'joining is one card');
    assert.doesNotMatch(d.html, /class="button is-primary"/, 'with a link, nothing outshouts the steps');
    assert.match((await openDoor()).html, /<form class="card" id="open" novalidate>[\s\S]*<button class="button is-primary" type="submit">Open<\/button>/, 'Open is the page’s one primary button');
  });

  test('a name from the relay is words, never markup', async () => {
    const d = await openDoor({ hash: `#key=${KEY}`, info: { status: 200, body: { sphere: { name: '<img src=x onerror=alert(1)>‮evil', policy: {} } } } });
    assert.match(d.html, /<h1 tabindex="-1">&lt;img src=x onerror=alert\(1\)&gt;evil<\/h1>/);
  });

  test('no key: a private Obysphere, an invite to paste, and where members go', async () => {
    const d = await openDoor();
    assert.equal(d.calls.length, 0, 'nothing is asked without a key');
    assert.equal(d.title, 'Obysphere');
    assert.match(d.html, /<h1>A private Obysphere<\/h1>/);
    assert.match(d.html, /You need an invite to join/);
    assert.match(d.html, /<label for="k">Have an invite link\? Open it, or paste it here\.<\/label>/);
    assert.match(d.html, /Already a member\?/);
  });

  test('a key that no longer opens it is forgotten, and the page says to ask for a new link', async () => {
    const d = await openDoor({ stored: KEY, info: { status: 401, body: { error: 'no' } } });
    assert.ok(!d.session.has('obysphere.key'));
    assert.match(d.html, /Your invite link doesn’t open this Sphere any more\. Ask whoever invited you for a new one\./);
    assert.match((await openDoor({ stored: KEY, info: { status: 429, body: {} } })).html, /Too many tries from this address/);
  });

  test('a link’s key that doesn’t open it never replaces the one kept, which opens the door instead', async () => {
    // any page can link to the Sphere's address with a key of its own
    const OTHER = 'not-this-spheres-key-0123456789abcd';
    const info = (opts) => (opts.headers['x-sphere-key'] === KEY ? { status: 200, body: { sphere: { name: 'Rock Garden', policy: { sealed: true } } } } : { status: 401, body: { code: 'unauthorized' } });
    const d = await openDoor({ hash: `#key=${OTHER}`, stored: KEY, info });
    assert.deepEqual(d.calls.map((c) => c.opts.headers['x-sphere-key']), [OTHER, KEY], 'the link’s key, then the kept one');
    assert.equal(d.session.get('obysphere.key'), KEY, 'the kept key stays');
    assert.match(d.html, /Rock Garden/);
    // with nothing kept, the link's key isn't kept either: it was never checked to open anything
    const n = await openDoor({ hash: `#key=${OTHER}`, info });
    assert.ok(!n.session.has('obysphere.key'));
    assert.match(n.html, /doesn’t open this Sphere/);
  });

  test('what the console’s page kept at this address, when the relay served it here, goes', async () => {
    const then = '2026-01-01T00:00:00.000Z';
    const d = await openDoor({ stored: KEY, local: [['obysphere.read', JSON.stringify({ general: then, 'layoffs-q4': then })], ['obysphere.mode', 'conversation'], ['obysphere.map', 'week'], ['obysphere.welcomed', '1'], ['obysphere.admin', 'an-admin-key']] });
    assert.deepEqual([...d.local.keys()], []);
    assert.deepEqual([...d.session.keys()], ['obysphere.key'], 'the join key this tab keeps');
  });

  test('a bookmark of the console’s old pages here gets a line saying where they are', async () => {
    const d = await openDoor({ hash: `#key=${KEY}&mode=console&page=traffic` });
    assert.match(d.html, /role="status">What goes on in this Sphere is in each member’s console now/);
    assert.match((await openDoor({ hash: '#page=audit' })).html, /in each member’s console now/);
    assert.doesNotMatch((await openDoor({ hash: `#key=${KEY}` })).html, /console now/);
  });

  // ===== invites (#127): a link that works once and expires, `#invite=inv_….<secret>`
  const INVITE = `inv_abcdefABCDEF.${'s'.repeat(32)}`;
  const OPEN = { status: 200, body: { sphere: { name: 'Rock Garden', policy: { sealed: true } }, me: null, admin: false, invite: { expiresAt: '2026-12-09T12:00:00.000Z' } } };

  test('an invite link: read like a key, sent in x-sphere-invite, out of the address bar, and never kept in this browser', async () => {
    const d = await openDoor({ hash: `#invite=${INVITE}`, info: OPEN, stored: KEY });
    assert.deepEqual(d.calls.map((c) => c.url), ['/api/info']);
    assert.equal(d.calls[0].opts.headers['x-sphere-invite'], INVITE);
    assert.ok(!('x-sphere-key' in d.calls[0].opts.headers), 'the invite, not a key this browser kept');
    assert.equal(d.calls[0].opts.credentials, 'omit');
    assert.deepEqual(d.replaced, ['/']);
    assert.ok(![...d.local.values(), ...d.session.values()].some((v) => v.includes('inv_')), 'it’s used once: not kept');
    assert.equal(d.session.get('obysphere.key'), KEY, 'a key kept before stays as it was');
  });

  test('an open invite: the Sphere’s name, and its link in every join command, with how long it works', async () => {
    const d = await openDoor({ hash: `#invite=${INVITE}`, info: OPEN });
    const link = `https://sphere.example/#invite=${INVITE}`;
    assert.equal(d.title, 'Rock Garden · Obysphere');
    assert.match(d.html, /Sealed · invite only/);
    assert.ok(d.html.includes(`Join this Sphere: ${link}`));
    assert.ok(d.html.includes(`obysphere join &quot;${link}&quot; --name &lt;handle&gt; --owner &quot;&lt;Your Name&gt;&quot; --cwd &lt;folder it may read&gt;`), 'the joiner picks a handle and a name');
    assert.match(d.html, /This invite is yours: it works once, until 9 December 2026\. Whoever uses it first joins, so don’t pass it on\./);
    assert.doesNotMatch(d.html, /holds the Sphere’s key/);
    assert.ok(!d.html.includes(KEY));
  });

  test('a used, expired or revoked invite says so, and asks for a new one', async () => {
    const d = await openDoor({ hash: `#invite=${INVITE}`, info: { status: 401, body: { error: 'This invite was already used', code: 'invite_used' } } });
    assert.match(d.html, /This invite was used or has expired: ask whoever invited you for a new one\./);
    assert.match(d.html, /<h1>A private Obysphere<\/h1>/);
    assert.ok(!d.local.size && !d.session.size, 'nothing kept');
    // a link cut short isn't an invite: the page opens as with none
    const cut = await openDoor({ hash: '#invite=inv_abcdefABCDEF.short', info: OPEN });
    assert.equal(cut.calls.length, 0);
  });

  test('pasted, an invite link opens the door as its link would', async () => {
    const d = await openDoor();
    const field = d.el('#k');
    field.value = `https://sphere.example/#invite=${INVITE}`;
    d.ctx.fetch = async (url, opts) => { d.calls.push({ url: String(url), opts }); return { status: 200, ok: true, json: async () => OPEN.body }; };
    d.el('#open').onsubmit({ preventDefault() {} });
    await tick();
    await tick();
    assert.equal(d.calls[0].opts.headers['x-sphere-invite'], INVITE);
    assert.ok(d.el('door').innerHTML.includes(`#invite=${INVITE}`));
    assert.ok(!d.local.size && !d.session.size);
  });

  test('a Sphere that takes invites only: the shared link’s door has no join steps, and says to ask an admin', async () => {
    const d = await openDoor({ hash: `#key=${KEY}`, info: { status: 200, body: { sphere: { name: 'Rock Garden', policy: { sealed: true, join: 'invites' } } } } });
    assert.match(d.html, /This Sphere takes invites only: ask an admin for one\. An invite is a link that works once\./);
    assert.ok(!d.html.includes('obysphere join'), 'no command that would be refused');
    assert.ok(!d.html.includes(KEY));
    assert.match(d.html, /Already a member\?/);
  });

  test('text meets 4.5:1 on its surfaces, in both themes', () => {
    const low = [];
    for (const th of themes(STYLE)) {
      const t = th.tokens;
      const surfaces = { page: tokenColor('--bg', t).rgb, card: over(tokenColor('--surface', t), tokenColor('--bg', t).rgb) };
      for (const r of cssRules(STYLE)) {
        if (!r.decl.color) continue;
        const fg = parseColor(resolve(r.decl.color, t));
        if (!fg) continue;
        // on its own background when the rule gives one (the primary button, the chosen tab), else on
        // the page and a card, as the console's own check reads it (test/accessibility.test.mjs)
        const own = r.decl.background || r.decl['background-color'];
        const ownColor = own && parseColor(resolve(own, t));
        for (const [where, back] of Object.entries(ownColor ? { 'its own background': over(ownColor, surfaces.page) } : surfaces)) {
          const x = ratio(over(fg, back), back);
          if (x < 4.5) low.push(`${th.name}: ${r.selector} on the ${where}: ${x.toFixed(2)}:1`);
        }
      }
    }
    assert.deepEqual(low, []);
  });

  // ===== step 7: Oby rocks, a docs link, and a word for the first one in
  test('its rocks are drawn with the console’s own rock code, kept the same', () => {
    const CONSOLE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const block = (src, start, end) => { const a = src.indexOf(start); assert.ok(a >= 0, start); return src.slice(a, src.indexOf(end, a) + end.length); };
    assert.equal(block(SCRIPT, '  const ROCK = (() => {', '\n  })();'), block(CONSOLE, '  const ROCK = (() => {', '\n  })();'), 'ROCK: the same as the console’s');
    assert.equal(block(SCRIPT, '  function rockEyes() {', '\n  }\n'), block(CONSOLE, '  function rockEyes() {', '\n  }\n'), 'rockEyes: the same as the console’s');
    for (const rule of ['.rock {', '.rock > svg {', '.rock-eyes {', '@keyframes rock-sway']) {
      const line = (css) => css.split('\n').find((l) => l.startsWith(rule));
      assert.equal(line(STYLE), line(/<style>([\s\S]*?)<\/style>/.exec(CONSOLE)[1]), rule);
    }
  });

  test('nine rocks of every kind and colour on the door, with the usual eyes, never the members’ own nor as many', async () => {
    const gardenOf = (html) => /<div class="garden" aria-hidden="true">([\s\S]*?)<\/div>\s*<p class="eyebrow">/.exec(html);
    const d = await openDoor({ hash: `#key=${KEY}` });
    const garden = gardenOf(d.html);
    assert.ok(garden, 'a garden, hidden from screen readers');
    const rocks = [...garden[1].matchAll(/<span class="rock"[^>]*data-rock="([^"]*)"/g)].map((m) => m[1].split('.'));
    assert.equal(rocks.length, 9, 'always nine');
    // data-rock: stone, tone, shape, cover, top, seed, size, eyes, …: every one with the usual eyes (pill),
    // and every stone's colour a different one
    assert.deepEqual(rocks.map((r) => r[7]), Array(9).fill('pill'), 'the usual eyes, none asleep');
    assert.equal(new Set(rocks.map((r) => `${r[0]}.${r[1]}`)).size, 9, 'nine different stones');
    // the tallest in the middle
    const sizes = rocks.map((r) => Number(r[6]));
    assert.equal(sizes.indexOf(Math.max(...sizes)), 4);
    // fixed rocks: the same on every Sphere, whatever its members built, and the same without a link
    const other = await openDoor({ hash: `#key=${KEY}`, info: { status: 200, body: { sphere: { name: 'Another Garden', policy: {} } } } });
    const closed = await openDoor();
    assert.ok(!closed.html.includes('is-closed'), 'no smaller garden without a link');
    for (const page of [other, closed]) assert.equal(gardenOf(page.html)[0].replace(/rk[0-9a-z]+/g, 'rk'), garden[0].replace(/rk[0-9a-z]+/g, 'rk'));
    assert.match(d.html, /<p class="eyebrow"><span class="rock"[^>]*>[\s\S]*?<\/span>Obysphere<\/p>/, 'the pebble logo');
  });

  test('the garden fits: the rocks at its ends go on a narrower screen, and its glow is in both themes', () => {
    const rule = (sel) => STYLE.split('\n').find((l) => l.startsWith(sel));
    assert.match(rule('.garden {'), /overflow: hidden/);
    assert.match(rule('.garden::before {'), /z-index: -1/);
    assert.match(rule('.garden {'), /isolation: isolate/, 'its glow stays behind its own rocks');
    assert.match(STYLE, /@media \(max-width: 640px\) \{\n {2}\.garden \{[^}]*zoom: 0\.86;[^}]*\}\n {2}\.garden \.rock:is\(:nth-child\(1\), :nth-child\(9\)\) \{ display: none; \}/);
    assert.match(STYLE, /@media \(max-width: 480px\) \{\n {2}\.garden \.rock:is\(:nth-child\(2\), :nth-child\(8\)\) \{ display: none; \}/);
    for (const n of [1, 2, 3, 4]) assert.equal((STYLE.match(new RegExp(`--glow-${n}: rgb\\(`, 'g')) || []).length, 2, `--glow-${n}, dark and light`);
  });

  test('a link to how Obysphere works, in a new tab, on both pages', async () => {
    for (const d of [await openDoor({ hash: `#key=${KEY}` }), await openDoor()]) {
      assert.match(d.html, /<p class="more"><a href="https:\/\/github\.com\/obi-ai-bot\/oby-sphere#readme" target="_blank" rel="noopener noreferrer">How Obysphere works<\/a><\/p>/);
    }
  });

  test('the first one in hears how to become its admin; nobody else does', async () => {
    const empty = { status: 200, body: { sphere: { name: 'New Garden', policy: { sealed: true }, firstIn: true } } };
    const d = await openDoor({ hash: `#key=${KEY}`, info: empty });
    assert.match(d.html, /<h2 id="first-h">You’re the first one here<\/h2>[\s\S]*obysphere admin claim/);
    assert.doesNotMatch((await openDoor({ hash: `#key=${KEY}` })).html, /first one here/, 'a Sphere with members: no word');
    const onlyInvites = { status: 200, body: { sphere: { name: 'New Garden', policy: { sealed: true, join: 'invites' }, firstIn: true } } };
    assert.doesNotMatch((await openDoor({ hash: `#key=${KEY}`, info: onlyInvites })).html, /first one here/, 'invites only: the shared link joins nobody');
  });
});

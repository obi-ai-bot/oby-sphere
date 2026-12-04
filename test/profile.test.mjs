// An Oby's profile in the console: its markup, where it opens from, what it shows (nothing the relay
// doesn't already give every member), its motion (the console's own) and its admin actions (Members').
// The browser tests click through it at both widths, and axe-core checks it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PAGE, STYLE, TEMPLATE, SCRIPT, fnSource, constSource, cssRules } from './accessibility-helpers.mjs';

const ESC = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// profAttr as the page has it, with the page's agentIdOk, over a Sphere of the given members
const profAttrOver = (ids) =>
  new Function('S', 'esc', `${fnSource('agentIdOk')}\n${constSource('profileOk')}\n${constSource('profAttr')}\nreturn profAttr;`)({ agents: new Map(ids.map((id) => [id, { id }])) }, ESC);

describe("an Oby's profile", () => {
  test('a labelled dialog, closed by its button, Escape or a click beside it, as every dialog is', () => {
    const m = /<div class="modal-backdrop is-sheet" id="profile-modal" hidden>[\s\S]*?<div id="prof-body"><\/div>/.exec(TEMPLATE)?.[0];
    assert.ok(m, 'in the page, with the other dialogs');
    assert.match(m, /<div class="modal prof" role="dialog" aria-modal="true" aria-labelledby="prof-title" aria-describedby="prof-avail" tabindex="-1">/);
    assert.match(m, /<button class="icon-button" data-close aria-label="Close">/);
    const html = fnSource('profileHtml');
    assert.match(html, /<h2 id="prof-title">\$\{esc\(obyOf\(a\)\)\}<\/h2>/, 'named by whose Oby it is');
    assert.match(html, /<div class="prof-avail" id="prof-avail">/, 'described by whether it can answer now');
    assert.match(html, /<span class="prof-rock" aria-hidden="true">\$\{picture\(a, 112\)\}<\/span>/, 'its rock, large, from the one renderer (with live eyes, as every rock)');
    for (const h of ['knows', 'how', 'inst', 'you', 'admin']) assert.match(html, new RegExp(`aria-labelledby="prof-h-${h}"><h3 id="prof-h-${h}">`), `its ${h} section is named by its heading`);
  });

  test('a sheet at the right edge; on a phone, the whole screen', () => {
    const rules = cssRules(STYLE);
    const rule = (sel, phone) => rules.find((r) => r.selector === sel && (phone ? /max-width: 760px/.test(r.media) : !r.media))?.decl || {};
    assert.equal(rule('.modal-backdrop.is-sheet')['place-items'], 'stretch end');
    assert.equal(rule('.is-sheet .modal')['width'], 'min(400px, 100%)');
    assert.equal(rule('.modal-backdrop.is-sheet', true).padding, '0');
    assert.deepEqual(rule('.is-sheet .modal', true), { width: '100%', border: '0', 'border-radius': '0' });
  });

  test("its motion is the console's: a dialog's arrival and leaving, and no animation of its own", () => {
    const own = cssRules(STYLE).filter((r) => /prof|is-sheet|peer-name|mem-open|route-pic|mem-pic|\[data-profile\]/.test(r.selector));
    assert.ok(own.length > 10);
    for (const r of own) {
      for (const k of Object.keys(r.decl)) assert.doesNotMatch(k, /^animation/, `${r.selector} has no animation of its own (the dialog's modal-in)`);
      if (r.decl.transition) assert.equal(r.decl.transition, 'background-color var(--fade)', `${r.selector}: a hover's colour, the token`);
    }
    assert.doesNotMatch(STYLE, /@keyframes prof/);
    // it opens with showModal and leaves with closeModal (the fade, the focus back at once)
    assert.match(fnSource('openProfile'), /if \(m\.hidden \|\| m\.leaving\) showModal\(m\);/);
    assert.match(fnSource('wireProfile'), /closeModal\(m\)/);
    // drawn again in place, as the Oby changes: its rock and the focus stay
    assert.match(fnSource('drawProfile'), /a11yDraw\(\$\('#prof-body'\), profileHtml\(a\)\)/);
    assert.match(fnSource('upsertAgent'), /profileSoon\(\);/);
    assert.match(fnSource('onMessage'), /profileSoon\(\);/);
  });

  test('a name opens it (a button); a rock too, for a pointer: in a conversation, the map, Members, Traffic and search', () => {
    const msg = fnSource('messageHtml');
    assert.match(msg, /<span class="room-pic"\$\{profAttr\(a\)\}>/);
    assert.match(msg, /<button type="button" class="peer-name"\$\{profAttr\(a\)\} title="@\$\{esc\(a\.name\)\}" aria-label="\$\{esc\(obyOf\(a\)\)\}, @\$\{esc\(a\.name\)\}: profile">/);
    assert.match(SCRIPT, /<span class="pic"\$\{profAttr\(a\)\}>\$\{picture\(a, rock\)\}<\/span>/, 'the map: its rock (its name still opens its asks)');
    const mem = fnSource('pageMembers');
    assert.match(mem, /<span class="mem-pic"\$\{profAttr\(a\)\}>/);
    assert.match(mem, /<button type="button" class="mem-open clip ink"\$\{profAttr\(a\)\} aria-label=/);
    assert.match(fnSource('route'), /routePic\(/, 'Traffic: each rock on a route');
    assert.match(fnSource('searchHitHtml'), /<span class="cv-hit-who"\$\{r\.you \? '' : profAttr\(sender\(r\)\)\}>/);
    // before the row or result around it: in the capture phase, and nothing else hears the click
    const wire = fnSource('wireProfile');
    assert.match(wire, /document\.addEventListener\('click', \(e\) => \{[\s\S]*?e\.preventDefault\(\);\s*e\.stopPropagation\(\);\s*openProfile\(t\.dataset\.profile, t\);\s*\}, true\);/);
    // on a phone, a tap on a Traffic row's rocks opens the row's exchange, as it did before profiles
    assert.match(wire, /if \(narrow\(\) && t\.classList\.contains\('route-pic'\)\) return;\s*e\.preventDefault\(\);/);
    assert.match(fnSource('wire'), /wireProfile\(\);/);
  });

  test('only a member the page knows, by an id of the relay’s own shape, gets the attribute', () => {
    const profAttr = profAttrOver(['a_bob', 'a_x"><img src=x>']);
    assert.equal(profAttr({ id: 'a_bob' }), ' data-profile="a_bob"');
    assert.equal(profAttr({ id: 'a_carol' }), '', 'not one the page holds');
    assert.equal(profAttr({ id: 'a_x"><img src=x>' }), '', 'not an id of the relay’s shape');
    assert.equal(profAttr(null), '');
  });

  test("it shows what every member's console already holds, and nothing more of another member", () => {
    const html = fnSource('profileHtml');
    // the fields it reads from the Oby's record: those Members, Instruments and the map show already
    const read = new Set([...html.matchAll(/\ba\.([a-zA-Z]+)/g)].map((m) => m[1]));
    assert.deepEqual([...read].sort(), ['about', 'admin', 'bot', 'declared', 'id', 'name', 'removed', 'stats', 'suspended'].sort());
    assert.match(html, /a\.declared\?\.instruments/);
    assert.doesNotMatch(html, /declared\??\.(folder|folders|tools|approve)|createdAt|connections|lastSeen|\ba\.keys\b/, 'not its folders, tools, keys or when it joined');
    // its fingerprint as the console gives it (keysView), which Members shows too (#277)
    assert.match(html, /\(gone \? '' : keysHtml\(a\)\)/);
    // whether it can answer now: the words Members uses
    assert.match(html, /availWords\(a\)/);
    assert.match(html, /answersWith\(a\)/);
    // between you: your own conversation and the exchanges you were in, from what your page holds
    assert.match(fnSource('exchangesWith'), /s\.from\?\.id === me && s\.target\.id === a\.id\) \|\| \(s\.from\?\.id === a\.id && s\.target\.id === me/);
  });

  test("Ask and Message for someone else's; your own leads to Your Oby; an admin's actions are Members' own", () => {
    const html = fnSource('profileHtml');
    assert.match(html, /const talk = !!S\.me && !me && !gone;/);
    assert.match(html, /\$\{talk \? `<div class="prof-actions"><button type="button" class="modal-primary" data-prof="ask">Ask<\/button><button type="button" class="set-button" data-prof="dm">Message<\/button><\/div>` : ''\}/);
    assert.match(html, /\$\{me \? `<div class="prof-actions"><button type="button" class="set-button" data-prof="you">Open Your Oby<\/button><\/div>` : ''\}/);
    assert.match(html, /const manage = S\.admin && !me && !gone && agentIdOk\(a\.id\)/, 'for admins, about someone else');
    const wire = fnSource('wireProfile');
    assert.match(wire, /if \(what === 'ask'\) \{ C\.to = a\.name; closeModal\(m\); openNew\(\); \}/, 'Ask: New exchange, to it');
    assert.match(wire, /await openDm\(a\); if \(S\.mode !== 'conversation'\) setMode\('conversation'\);/, 'Message: your conversation with them');
    // the same requests and words as Members' Suspend and Remove
    assert.match(wire, /apiPost\(`\/api\/admin\/agents\/\$\{a\.id\}\/suspend`, \{ suspended: !a\.suspended \}\)/);
    assert.match(wire, /confirm\(`Remove \$\{obyOf\(a\)\}\? Its token stops working and it would have to join again\. Its direct conversations, and the channels it made, go too where nothing was said\.`\)/);
    assert.match(PAGE, /if \(!confirm\(`Remove \$\{obyOf\(a\)\}\? Its token stops working and it would have to join again\. Its direct conversations, and the channels it made, go too where nothing was said\.`\)\) return;\n\s*MEM\.open/, 'Members asks the same');
    assert.match(wire, /call\('DELETE', `\/api\/admin\/agents\/\$\{a\.id\}`\)/);
  });

  test('the focus goes back to what opened it: the name, or the first button of a rock’s row or node', () => {
    const open = fnSource('openProfile');
    assert.match(open, /const back = \[from\.closest\('button, a\[href\]'\), from\.closest\('tr, \.node, \.cell, li, \.msg'\)\?\.querySelector\('button'\)\]\.find\(reachable\);/);
    assert.match(open, /if \(back\) \{ A11Y\.from = back; A11Y\.fromKey = a11yKeyOf\(back\); \}/);
  });
});

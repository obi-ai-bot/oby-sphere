// The console's UX review: the map's arrows between close neighbours, routes drawn as the hops
// went, members said once (no handle line, no model), Settings in tabs with the repositories in
// your folders counted and filtered, and the Audit log paged from the relay, which filters the
// whole log. The page's own functions run in vm (as map.test.mjs runs them); the relay's paging
// against a relay on 127.0.0.1. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fnSource, constSource } from './accessibility-helpers.mjs';
import { relay, call, members, tempDir } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// the page's functions and consts, run with what's given; anything else they call returns ''
function run(names, call, given = {}, consts = []) {
  const base = { esc, ...given };
  const ctx = vm.createContext(new Proxy(base, {
    has: () => true,
    get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : k in globalThis ? globalThis[k] : () => ''),
  }));
  vm.runInContext(`${consts.map((c) => constSource(c)).join('\n')}\n${names.map((n) => fnSource(n)).join('\n')}\nthis.__out = (${call});`, ctx);
  return base.__out;
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

describe('the map: every arrow shows', () => {
  const ring = (n, w = 528, h = 360) => plain(run(['mapRing'], `mapRing(${n}, ${w / 2}, ${(h - 24) / 2}, ${w / 2 - 84}, ${Math.min((h - 24) / 2 - 84, h - 24 - 84 - (h - 24) / 2)})`));

  test('Obys sit evenly along the ring, the first at the top, two side by side', () => {
    assert.equal(ring(3).length, 3);
    for (const n of [8, 10, 16]) {
      const pts = ring(n);
      assert.equal(pts.length, n);
      const gaps = pts.map((p, i) => dist(p, pts[(i + 1) % n]));
      // by length along the ellipse, so neighbours are as far apart on its flat sides as at its ends
      assert.ok(Math.max(...gaps) / Math.min(...gaps) < 1.15, `${n} Obys: gaps ${gaps.map((g) => g.toFixed(0)).join(', ')}`);
    }
    const [top] = ring(10);
    assert.ok(Math.abs(top.x - 264) < 0.5 && top.y < 100, 'the first (yours) at the top');
    const two = ring(2);
    assert.ok(Math.abs(two[0].y - two[1].y) < 1 && Math.abs(two[0].x - two[1].x) > 300, 'two: left and right');
    assert.deepEqual(ring(1), [{ x: 264, y: 168 }]);
  });

  test("the top Oby's lines stay inside the panel", () => {
    const src = fnSource('updateTopo');
    assert.match(src, /ry = Math\.max\(30, Math\.min\(cy - 84, h - 24 - 84 - cy\)\)/);
    const [top] = ring(10);
    assert.ok(top.y - 26 - 56 >= 0, `the rock's top at ${top.y - 26}, its three lines above it`);
  });

  test('between close neighbours the line still shows, and its head points the right way', () => {
    const arc = (A, B) => plain(run(['mapArc'], 'mapArc(A, B, 30)', { A, B }, ['MAP_LINE']));
    for (const d of [40, 57, 64, 90, 200]) {
      const A = { x: 100, y: 100 }, B = { x: 100 + d, y: 100 };
      const { s, C, e } = arc(A, B);
      // its line reaches out from the rock, about 24 px each side of the count in its middle
      assert.ok(dist(s, C) >= 23.9 && dist(C, e) >= 23.9, `${d} px apart: ${dist(s, C).toFixed(1)} and ${dist(C, e).toFixed(1)}`);
      // it leaves A's edge and ends short of B's, never inside either rock
      assert.ok(Math.abs(dist(A, s) - 30) < 0.01 && Math.abs(dist(B, e) - 34) < 0.01);
      // the head points at B, from where the line comes in
      const into = { x: e.x - C.x, y: e.y - C.y }, toB = { x: B.x - e.x, y: B.y - e.y };
      assert.ok(into.x * toB.x + into.y * toB.y > 0, `${d} px apart: the head points at B`);
    }
    // A→B and B→A bend to different sides, so they don't lie on each other
    const ab = arc({ x: 0, y: 0 }, { x: 60, y: 0 }), ba = arc({ x: 60, y: 0 }, { x: 0, y: 0 });
    assert.ok(Math.sign(ab.C.y) !== Math.sign(ba.C.y));
    // the dot that travels along it uses the same curve
    assert.match(fnSource('packet'), /const mid = mapArc\(from, to, topoR\)\.C;/);
  });
});

describe('a route says who asked whom, as it went', () => {
  const hop = (from, to, posted) => ({ from: { id: from }, target: { id: to }, posted });
  const hops = (spans, root = 'a') => plain(run(['routeHops'], 'routeHops(E)', { E: { root: { from: root }, spans } }));

  test('a chain is a chain', () => {
    assert.deepEqual(hops([hop('a', 'd', 1), hop('d', 'e', 2), hop('e', 'f', 3)]), { chain: ['a', 'd', 'e', 'f'], also: [] });
  });
  test("a branch isn't drawn as a hop that never happened: the longest chain, then the other asks", () => {
    // Alice asks Dan; Dan asks Erin, who asks Frank; Dan also asks Ivan (it was drawn a → d → e → f → i)
    const r = hops([hop('a', 'd', 1), hop('d', 'e', 2), hop('e', 'f', 3), hop('d', 'i', 4)]);
    assert.deepEqual(r, { chain: ['a', 'd', 'e', 'f'], also: [['d', 'i']] });
    // the first asked wins a tie; an Oby asked twice counts once
    assert.deepEqual(hops([hop('a', 'b', 1), hop('a', 'c', 2), hop('b', 'c', 3)]), { chain: ['a', 'b'], also: [['a', 'c']] });
    // in the order they were asked, whatever order the spans come in
    assert.deepEqual(hops([hop('a', 'c', 2), hop('a', 'b', 1)]), { chain: ['a', 'b'], also: [['a', 'c']] });
  });
});

describe('a member, said once', () => {
  test("a message's head: the name (its handle in the tooltip), what it did, the time; an answer says where it ran, not with what", () => {
    const src = fnSource('messageHtml');
    assert.doesNotMatch(src, /room-from/, 'no "@bob · Bob Test" line');
    assert.match(src, /<span title="@\$\{esc\(a\.name\)\}">\$\{esc\(obyOf\(a\)\)\}<\/span>/);
    assert.doesNotMatch(src, /mt\.model|plainModel/);
    assert.match(src, /const bits = \[`On \$\{esc\(machineOf\(a\)\)\}`\];/);
  });

  test("the Sphere's page: a member opens to what its Oby knows, and why it can't answer now", () => {
    const more = (a) => plain(run(['memberMore'], 'memberMore(A)', {
      A: a, availWords: (x) => (x.suspended ? 'Suspended' : x.away ? 'Away until Mon 9:00' : x.online ? 'Online' : 'Offline since 14:21'),
      awayOf: (x) => x.away || null, ownerName: (x) => x.owner,
    }));
    assert.deepEqual(more({ about: 'The mobile app', online: true, owner: 'Bob Test' }), ['The mobile app'], 'online: its dot says so');
    assert.deepEqual(more({ about: 'The mobile app', online: false }), ['The mobile app', 'Offline since 14:21']);
    assert.deepEqual(more({ online: true, away: { until: 'x' } }), ['Away until Mon 9:00']);
    assert.deepEqual(more({ online: true, inSession: true, owner: 'Bob Test' }), ['Bob Test is here now']);
    assert.deepEqual(more({ online: true }), [], 'nothing to open');
    const row = fnSource('memberRow');
    assert.doesNotMatch(row, /answersWith|a\.owner\)\}/, 'no runtime, no model, no name again');
    assert.match(row, /S\.me \|\| !memberMore\(a\)\.length \? '' : ` aria-expanded=/, 'a row with nothing more is not a disclosure');
    assert.match(fnSource('renderMembers'), /if \(!memberMore\(a\)\.length\) return;/);
  });

  test('Members, Admins and a channel’s people: one name, and the handle', () => {
    assert.doesNotMatch(fnSource('pageMembers'), /Answers with|answersWith/);
    assert.match(fnSource('pageAdmins'), /<div class="clip muted" style="font-size:12px">@\$\{esc\(a\.name\)\}<\/div>/);
    assert.match(fnSource('openMembersModal'), /<small>@\$\{esc\(a\.name\)\}\$\{a\.bot \? ' · bot' : ''\}/);
  });
});

describe('Settings: tabs', () => {
  const SECTIONS = constSource('SET_SECTIONS');
  test('settings:<tab> opens Settings at that tab; an unknown one opens it as it was', () => {
    const go = (page, tab = 'runtimes') => plain(run(['setPage'], `(setPage(P), { page: S.page, tab: SET.tab })`, {
      P: page, S: { page: 'overview', mode: 'console' }, SET: { tab }, $: () => ({ classList: { remove() {} }, scrollTop: 0 }), document: { querySelector: () => null },
    }, ['SET_SECTIONS']));
    assert.deepEqual(go('settings:github'), { page: 'settings', tab: 'github' });
    assert.deepEqual(go('settings:nope', 'access'), { page: 'settings', tab: 'access' });
    assert.deepEqual(go('traffic', 'access'), { page: 'traffic', tab: 'access' });
    assert.ok(SECTIONS.includes("['github', 'GitHub'"));
  });

  test('the tab is in the address', () => {
    assert.match(fnSource('syncHash'), /if \(S\.mode === 'console' && S\.page === 'settings'\) p\.set\('tab', SET\.tab\);/);
    assert.match(fnSource('renderSettings'), /if \(!SET_SECTIONS\.some\(\(\[k\]\) => k === SET\.tab\)\) SET\.tab = SET_SECTIONS\[0\]\[0\];/);
    // Your Oby's "Settings" for an ask stuck on access opens This computer
    assert.match(fnSource('pendingHtml'), /data-page="settings:machine"/);
  });

  test("a field with an error opens its tab first: there's no fixing what you can't see", () => {
    assert.match(fnSource('markError'), /const tab = setTabOf\(field\);\s*if \(tab && tab !== SET\.tab\) showSetTab\(tab\);/);
    const tabOf = (field, found = null) => run(['setTabOf'], 'setTabOf(F)', {
      F: field, dotted: (f) => f, CSS: { escape: (x) => x },
      document: { getElementById: () => ({ querySelector: (sel) => (found && sel.includes(`"${found[0]}"`) ? { closest: () => ({ id: `set-sec-${found[1]}` }) } : null) }) },
    }, ['SET_TAB_OF']);
    assert.equal(tabOf('github.repos', ['github.repos', 'github']), 'github');
    assert.equal(tabOf('routing.rules.0.model', ['routing.rules', 'answers']), 'answers', 'the nearest key above it that has a control');
    assert.equal(tabOf('notify.quiet.from'), 'notify', 'by the part of the file it’s in');
    assert.equal(tabOf('somethingNew'), null);
  });

  test('obysphere open --page settings:github, in both CLIs', () => {
    for (const file of ['rep.mjs', 'obysphere.mjs']) {
      const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const ctx = vm.createContext({ URLSearchParams });
      vm.runInContext(`${fnSource('consolePage', src)}\nthis.f = consolePage;`, ctx);
      const f = ctx.f;
      assert.equal(f('settings:github'), 'page=settings&tab=github', file);
      assert.equal(f('page=settings&tab=notify'), 'page=settings&tab=notify', file);
      assert.equal(f('settings'), 'page=settings', file);
      assert.equal(f('you'), 'page=you', file);
      assert.equal(f('settings:git hub'), null, `${file}: a tab is a word`);
      assert.equal(f('page=settings&tab=x&code=1'), null, `${file}: only a page of the console`);
    }
  });
});

describe('Settings › GitHub: the repositories in your folders', () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `acme/repo-${String(i + 1).padStart(2, '0')}`);
  const html = (n, ghFound = { open: false, q: '' }) => run(['githubFoldersHtml'], 'githubFoldersHtml()', { SET: { github: { folderRepos: list(n) }, ghFound } }, ['GH_FOUND_FEW']);

  test('a count, the first few, and the rest behind Show all: never a paragraph', () => {
    const shut = html(46);
    assert.match(shut, /<span id="gh-found-l">Always included: the ones in your folders<\/span><span class="gh-found-n" aria-hidden="true">46<\/span>/);
    assert.match(shut, /<ul class="gh-found-list" aria-labelledby="gh-found-l">/);
    assert.equal((shut.match(/<li /g) || []).length, 6);
    assert.match(shut, /<button type="button" class="gh-found-more" data-gh-found aria-expanded="false">Show all 46<\/button>/);
    assert.doesNotMatch(shut, /, acme\//, 'not a list of names joined by commas');
    assert.doesNotMatch(shut, /gh-found-q/, 'no filter while it’s shut');
    // a few: all of them, nothing to open
    const few = html(4);
    assert.equal((few.match(/<li /g) || []).length, 4);
    assert.doesNotMatch(few, /data-gh-found/);
    assert.equal(html(0), '');
  });

  test('open: every one, and a filter once there are many, saying how many match', () => {
    const open = html(46, { open: true, q: 'repo-1' });
    assert.equal((open.match(/<li /g) || []).length, 46);
    assert.equal((open.match(/<li class="chip-tag">/g) || []).length, 10, 'repo-1 and repo-10 to 19 shown, the rest hidden');
    assert.match(open, /<input type="text" id="gh-found-q" placeholder="Filter 46 repositories" aria-label="Filter the repositories in your folders"[^>]*value="repo-1">/);
    assert.match(open, /<p class="gh-found-match" role="status">10 of 46<\/p>/);
    assert.match(open, /aria-expanded="true">Show fewer</);
    assert.match(html(46, { open: true, q: 'zzz' }), /role="status">None match</);
    // ten: open, but no filter for so few
    assert.doesNotMatch(html(10, { open: true, q: '' }), /gh-found-q/);
    // a repository's name is text, never markup
    assert.ok(!run(['githubFoldersHtml'], 'githubFoldersHtml()', { SET: { github: { folderRepos: ['a/<img src=x>'] }, ghFound: { open: false, q: '' } } }, ['GH_FOUND_FEW']).includes('<img'));
  });

  test('the filter narrows the list in place, so the field keeps its caret', () => {
    assert.match(fnSource('wireSettings'), /if \(el\.id === 'gh-found-q'\) \{ SET\.ghFound\.q = el\.value; ghFoundFilter\(\); return; \}/);
    assert.match(fnSource('ghFoundFilter'), /li\.hidden = !on;/);
  });
});

describe('the Audit log: no count in the side panel, pages from the relay', () => {
  test('the side panel counts the log no more', () => {
    assert.doesNotMatch(fnSource('renderNav'), /audit:/);
  });

  test('the filter, as the relay takes it', () => {
    const now = new Date(2026, 11, 2, 15, 0).getTime();
    const q = (f) => String(run(['auditQueryOf', 'auditSince'], 'auditQueryOf(F, NOW)', { F: f, NOW: now, URLSearchParams }, ['AUDIT_GROUPS', 'auditTypesOf']));
    assert.equal(q({ q: '', type: 'all', member: '', time: 'all' }), '');
    assert.equal(q({ q: ' carol  joined ', type: 'members', member: 'a_carol', time: 'hour' }), `type=join%2Conline%2Coffline%2Caway%2Csession%2Ckeys%2Cchannel&member=a_carol&since=${encodeURIComponent(new Date(now - 3600e3).toISOString())}&q=carol++joined`);
    assert.equal(q({ q: '', type: 't:deny', member: 'operator', time: 'all' }), 'type=deny&member=operator');
  });

  const AU = (more = {}) => ({ q: '', type: 'all', member: '', time: 'all', loaded: true, page: [], matched: 0, older: 0, newer: 0, cursor: null, fresh: 0, local: null, ...more });
  const ev = (seq, type = 'post', detail = 'bob · #general · 9 B') => ({ seq, ts: new Date().toISOString(), type, actor: 'a_bob', target: null, detail });
  const live = (au, e) => plain(run(['auditLive', 'auditFilter', 'auditSince'], '(auditLive(E), AU)', { AU: au, E: e, auditNameOf: () => 'bob Bob Test' }, ['AUDIT_GROUPS', 'auditTypesOf', 'AU_PAGE']));

  test('a live event joins the newest page at the top, and the page keeps 100', () => {
    const page = Array.from({ length: 100 }, (_, i) => ev(100 - i));
    const r = live(AU({ page, matched: 100 }), ev(101));
    assert.deepEqual([r.page.length, r.page[0].seq, r.page.at(-1).seq, r.matched, r.older], [100, 101, 2, 101, 1]);
  });
  test('on an older page it is counted, with a way back to the newest', () => {
    const r = live(AU({ page: [ev(50)], matched: 200, newer: 100, cursor: { before: 51 } }), ev(201));
    assert.deepEqual([r.page.length, r.fresh, r.newer, r.matched], [1, 1, 101, 201]);
  });
  test("one the filter leaves out isn't counted", () => {
    const r = live(AU({ page: [ev(1)], matched: 1, type: 'refused' }), ev(2));
    assert.deepEqual([r.page.length, r.matched], [1, 1]);
  });

  test('an older relay (no `matched`): its newest 1,000, filtered and paged here', () => {
    const local = Array.from({ length: 250 }, (_, i) => ev(250 - i, i % 2 ? 'post' : 'join'));
    const at = (cursor, f = {}) => {
      const au = AU({ local, ...f });
      run(['auditLocalPage', 'auditFilter', 'auditSince'], 'auditLocalPage(C)', { AU: au, C: cursor, auditNameOf: () => '' }, ['AUDIT_GROUPS', 'auditTypesOf', 'AU_PAGE']);
      return { first: au.page[0]?.seq, n: au.page.length, matched: au.matched, newer: au.newer, older: au.older, cursor: au.cursor };
    };
    assert.deepEqual(at(null), { first: 250, n: 100, matched: 250, newer: 0, older: 150, cursor: null });
    assert.deepEqual(at({ before: 151 }), { first: 150, n: 100, matched: 250, newer: 100, older: 50, cursor: { before: 151 } });
    assert.deepEqual(at({ after: 150 }), { first: 250, n: 100, matched: 250, newer: 0, older: 150, cursor: null }, 'back up to the newest');
    assert.deepEqual(at(null, { type: 't:join' }), { first: 250, n: 100, matched: 125, newer: 0, older: 25, cursor: null });
    assert.match(fnSource('auditResults'), /This Sphere’s relay is older than paging, so search and filters cover its newest/);
  });

  test('Newest, Newer and Older, with where the page sits; the latest request wins', () => {
    const html = run(['auditResults'], 'auditResults()', { AU: AU({ page: [ev(300), ev(299)], matched: 1234, newer: 100, older: 1132 }), clock: () => '12:00:00', auditFiltering: () => true }, []);
    assert.match(html, /<span>1,234 events match<\/span><button type="button" data-au-reset>Clear filters<\/button>/);
    assert.match(html, /role="region" aria-label="Events, 101–102 of 1,234" tabindex="0" id="au-table"/);
    assert.match(html, /data-au-page="newest">Newest<\/button>\s*<button type="button" class="set-button sm" data-au-page="newer">Newer<\/button>\s*<span class="au-range num">101–102 of 1,234<\/span>\s*<button type="button" class="set-button sm" data-au-page="older">Older<\/button>/);
    const first = run(['auditResults'], 'auditResults()', { AU: AU({ page: [ev(2), ev(1)], matched: 2 }), clock: () => '12:00:00', auditFiltering: () => false }, []);
    assert.doesNotMatch(first, /au-pager/, 'one page: no pager');
    assert.match(fnSource('loadAudit'), /const n = \+\+AU\.req;[\s\S]*if \(n !== AU\.req\) return;/);
    assert.match(fnSource('wireAudit'), /q\.oninput = \(\) => \{ AU\.q = q\.value; updateAudit\(\); auditRefilter\(250\); \};/);
  });
});

describe("the relay's audit log, in pages, filtered across all of it", () => {
  let T, R, M;
  const procs = new Set();
  before(async () => {
    T = tempDir('audit-pages');
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'data'), SPHERE_WRITES_PER_MIN: '1000' }, { tmp: T.dir, procs });
    M = await members(R.base, ['alice', 'bob', 'carol']);
    for (let i = 0; i < 60; i++) {
      const who = ['alice', 'bob', 'carol'][i % 3];
      const r = await call(R.base, 'POST', '/api/messages', { token: M[who].token, body: { channel: 'general', text: `note ${i}` } });
      assert.equal(r.status, 200, JSON.stringify(r));
    }
  });
  after(async () => {
    await R?.stop(); // stopped before its folder goes: it may still be writing
    for (const p of procs) p.kill();
    T.remove();
  });
  const get = (q) => call(R.base, 'GET', `/api/audit?${q}`, { token: M.alice.token });

  test('the newest page, then the one before it, then the one after that: no event twice, none missed', async () => {
    const all = await get('limit=1000');
    const total = all.events.length;
    assert.ok(total >= 63, `${total} events`);
    assert.deepEqual([all.matched, all.older, all.newer], [total, 0, 0]);
    const newest = await get('limit=20');
    assert.deepEqual(newest.events.map((e) => e.seq), all.events.slice(-20).map((e) => e.seq));
    assert.deepEqual([newest.matched, newest.older, newest.newer], [total, total - 20, 0]);
    const before = await get(`limit=20&before=${newest.events[0].seq}`);
    assert.deepEqual(before.events.map((e) => e.seq), all.events.slice(-40, -20).map((e) => e.seq));
    assert.deepEqual([before.older, before.newer], [total - 40, 20]);
    const back = await get(`limit=20&after=${before.events.at(-1).seq}`);
    assert.deepEqual(back.events.map((e) => e.seq), newest.events.map((e) => e.seq));
    // past either end: nothing, and where it is
    const none = await get('limit=20&before=1');
    assert.deepEqual([none.events.length, none.older, none.newer], [0, 0, total]);
    const end = await get(`limit=20&after=${all.head.seq}`);
    assert.deepEqual([end.events.length, end.older, end.newer], [0, total, 0]);
  });

  test('after=, as Export all and audit verify page it, is as before', async () => {
    const page = await get('after=0&limit=10');
    assert.deepEqual(page.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.ok(page.head && page.verified === true && Number.isInteger(page.total));
    assert.equal((await get('limit=0')).events.length, Math.min(200, (await get('limit=1000')).events.length), 'limit 0: the default 200');
  });

  test('type, member, since and q filter the whole log, and the pages follow the filter', async () => {
    const posts = await get('type=post&limit=1000');
    assert.equal(posts.matched, 60);
    assert.ok(posts.events.every((e) => e.type === 'post'));
    const carol = await get(`member=${M.carol.id}&type=post&limit=7`);
    assert.equal(carol.matched, 20);
    assert.ok(carol.events.every((e) => e.actor === M.carol.id && e.type === 'post'));
    assert.deepEqual([carol.events.length, carol.older, carol.newer], [7, 13, 0]);
    const older = await get(`member=${M.carol.id}&type=post&limit=7&before=${carol.events[0].seq}`);
    assert.ok(older.events.every((e) => e.actor === M.carol.id));
    assert.deepEqual([older.events.length, older.older, older.newer], [7, 6, 7]);
    // words: every one, any case, in the detail or the name of whoever did it
    const words = await get('q=CAROL%20%23general&limit=1000');
    assert.ok(words.matched >= 20 && words.events.every((e) => /carol/i.test(e.detail) && e.detail.includes('#general')), JSON.stringify(words.events.slice(0, 2)));
    const joins = await get('q=joined%20carol&limit=1000');
    assert.deepEqual(joins.events.map((e) => e.type), ['join']);
    assert.equal((await get('q=nothing-says-this&limit=5')).matched, 0);
    // since: from a time on
    const all = (await get('limit=1000')).events;
    const mid = all[Math.floor(all.length / 2)];
    const since = await get(`since=${encodeURIComponent(mid.ts)}&limit=1000`);
    assert.ok(since.events.every((e) => Date.parse(e.ts) >= Date.parse(mid.ts)) && since.matched >= all.length - Math.floor(all.length / 2) - 1);
    // the admin key, as a member of its own
    assert.equal((await get('member=operator&limit=5')).status, 200);
  });

  test('a filter that isn’t one is refused, saying what it takes', async () => {
    for (const [q, re] of [['type=ASK', /type: event types/], ['type=ask,%3Cimg%3E', /type: event types/], ['member=bob', /member: an agent id, or operator/], ['since=yesterday', /since: a time/], ['before=x', /before: an event's seq/], ['after=x', /after: an event's seq/]]) {
      const r = await get(q);
      assert.equal(r.status, 400, q);
      assert.match(r.error, re, q);
    }
  });
});

// ---------------------------------------------------------------- the proposals (P1–P9)

describe('P1: a direct conversation, by who is in it', () => {
  const S = { channels: new Map([['dm-8dfa31dd30c71ded11df00b5', { name: 'dm-8dfa31dd30c71ded11df00b5', kind: 'dm', members: ['a_alice', 'a_erin'] }], ['general', { name: 'general', kind: 'public' }]]) };
  const detail = (t) => run(['auditDetail'], 'auditDetail(T)', { T: t, S, label: (a) => a.owner, agent: (id) => ({ id, owner: { a_alice: 'Alice Test', a_erin: 'Erin Test' }[id] }) });
  test('in the live log and the Audit log', () => {
    assert.equal(detail('erin · #dm-8dfa31dd30c71ded11df00b5 · 49 B'), 'erin · Alice Test and Erin Test, directly · 49 B');
    assert.equal(detail('alice · #general · 38 B'), 'alice · #general · 38 B');
    assert.equal(detail('bob · #dm-0123456789abcdef01234567 · 9 B'), 'bob · #dm-0123456789abcdef01234567 · 9 B', 'one this page doesn’t know stays as it is');
    assert.equal(detail(undefined), '');
    assert.match(fnSource('logRow'), /esc\(auditDetail\(e\.detail\)\)/);
    assert.match(fnSource('auditResults'), /esc\(auditDetail\(e\.detail\)\)/);
  });
});

describe('P2: a crowded map', () => {
  const fit = (n, w = 528) => plain(run(['mapFit', 'mapRing'], `mapFit(mapRing(${n}, ${w / 2}, 168, ${w / 2 - 84}, 84))`));
  test('up to about 8 Obys, as before; past that, smaller rocks and narrower names', () => {
    assert.deepEqual(fit(4), { crowded: false, rock: 52, nameW: 150 });
    assert.deepEqual(fit(2), { crowded: false, rock: 52, nameW: 150 });
    const ten = fit(10);
    assert.ok(ten.crowded && ten.rock < 52 && ten.rock >= 30 && ten.nameW < 150, JSON.stringify(ten));
    const phone = fit(10, 356);
    assert.ok(phone.crowded && phone.rock >= 30 && phone.rock < ten.rock, JSON.stringify(phone));
  });
  test("each Oby's state shows on hover and focus, and a screen reader still hears it; names are people's, in full to a screen reader", () => {
    assert.match(fnSource('updateTopo'), /t\.classList\.toggle\('is-crowded', crowded\);/);
    assert.match(fnSource('updateTopo'), /\$\{crowded && !isMe\(a\) \? ` aria-label="\$\{esc\(obyOf\(a\)\)\}"` : ''\}>\$\{esc\(crowded && !isMe\(a\) \? label\(a\) : obyOf\(a\)\)\}<\/button>/);
    const css = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.match(css, /\.topo\.is-crowded \.node:not\(:hover, :focus-within\) :is\(\.node-where, \.node-did\) \{ position: absolute; width: 1px; height: 1px;[^}]*clip: rect\(0 0 0 0\)/, 'hidden as .sr-only hides, not display: none');
    assert.match(css, /\.topo\.is-crowded \.node:is\(:hover, :focus-within\) \{ z-index: 3; \}/);
  });
});

describe('P3, P4, P5: the side panel, and the top of Overview', () => {
  test('the side panel counts only the asks open now; Your Oby keeps its waiting badge', () => {
    const nav = fnSource('renderNav');
    assert.match(nav, /const counts = \{ traffic: open \|\| '' \};/);
    assert.doesNotMatch(nav, /members: |instruments: |files: |admins: |audit: /);
    assert.match(nav, /<span class="sr-only"> in progress<\/span>/);
    assert.match(nav, /waiting for you/);
  });
  test('Overview is titled Overview: the Sphere’s name and health are in the side panel', () => {
    const ov = fnSource('renderOverview');
    assert.match(ov, /a11yDraw\(\$\('#ov-head'\), head\('Overview', keptFor\(\) \? esc\(keptFor\(\)\) : ''\)\);/);
    assert.match(fnSource('renderHealth'), /\$\{S\.sphere\.policy\?\.sealed \? 'Sealed' : 'Not sealed'\}/);
    assert.match(fnSource('updateKpis'), /kpi\('Obys online', `\$\{online\}<small>\/ \$\{all\.length\}<\/small>`, '', 'members'\)/, 'no "7 offline" under "3 / 10"');
  });
  test('Recent asks: asks only, posts are in the live log', () => {
    const ov = fnSource('renderOverview');
    assert.match(ov, /<h2>Recent asks<\/h2>/);
    assert.match(ov, /exchanges\(\)\.filter\(\(e\) => e\.root\.kind === 'ask'\)\.slice\(0, 6\)/);
  });
});

describe('P6: keeping messages, two limits side by side', () => {
  test('for a time (or no time limit), then at most so many', () => {
    const rows = plain(run(['polSections'], 'polSections()[0][1].map((r) => [r.key, r.title, r.menu ? r.menu.map(r.fmt) : null])', { S: { sphere: { store: 'fs', policy: { retainMessages: 5000 } } }, POL_MB: 1048576, POL_GB: 1073741824 }, ['polSize', 'polCount', 'polKeep']));
    assert.deepEqual(rows.slice(0, 2).map((r) => r.slice(0, 2)), [['keepDays', 'Keep messages'], ['retainMessages', 'Keep at most']]);
    assert.deepEqual(rows[0][2], ['No time limit', '7 days', '30 days', '90 days', '365 days'], 'not "The newest 5,000", which is the other limit');
    assert.equal(rows.filter((r) => r[0] === 'retainMessages').length, 1);
  });
});

describe('P7, P8: tables on a phone, and Traffic in pages', () => {
  test('Traffic: no Took column on a phone; the newest 100, then 100 more', () => {
    assert.match(fnSource('exchangeTable'), /<th class="r hide-phone">Took<\/th>/);
    const ex = Array.from({ length: 250 }, (_, i) => ({ id: `m_${i}`, status: 'answered', spans: [], root: { kind: 'ask' } }));
    const html = run(['pageTraffic'], 'pageTraffic("")', {
      S: { page: 'traffic' }, TR: { page: '', shown: 100 }, TR_PAGE: 100, exchanges: () => ex, trafficFilter: () => null,
      head: (t, sub) => `<h1>${t}</h1><p>${sub}</p>`, exchangeTable: (list) => `<table rows="${list.length}"></table>`,
    });
    assert.match(html, /<p>250 exchanges<\/p><table rows="100"><\/table><button type="button" class="list-more" data-traffic-more>Show 100 more <span class="muted">of 150<\/span><\/button>/);
    assert.match(fnSource('wirePage'), /TR\.shown \+= TR_PAGE;\s*renderPage\(false\);/);
  });
  test('Members: Suspend and Remove behind one "…" per row (test/admin.test.mjs renders it)', () => {
    assert.match(fnSource('wirePage'), /el\.querySelectorAll\('\[data-mem-more\]'\)/);
  });
});

describe('P9: light, when the computer is', () => {
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const style = /<style>([\s\S]*?)<\/style>/.exec(page)[1];
  test('every white-alpha colour is the ink’s, so it flips with the theme', () => {
    assert.doesNotMatch(style, /rgba\(\s*255,\s*255,\s*255,/);
    assert.match(style, /--fg: 255 255 255;/);
    assert.match(style, /@media \(prefers-color-scheme: light\) \{\n  :root \{\n    color-scheme: light;\n    --fg: 0 0 0;/);
    // the timeline's key, drawn inline, too
    assert.doesNotMatch(fnSource('pageExchange'), /rgba\(255,255,255/);
    // its contrast is checked for every theme by test/accessibility.test.mjs
  });
  test("a picture's letters stay white on its colour, and the Sphere's tile stays black with a light letter", () => {
    assert.match(style, /\.owner-avatar \{[^}]*background: #3a5a8c; color: rgb\(255 255 255 \/ 0\.92\)/);
    assert.match(style, /\.sphere-tile \{[^}]*background: #000; color: #ececec/);
  });
});

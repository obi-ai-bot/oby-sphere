// Settings › Runtimes: a row for each runtime this computer has, or could have, on one grid. Its dot,
// its name, its state, and at the right edge its tag, (i) and version; a command to install it or
// sign it in gets a line of its own under the state, as wide in every row. On a phone: dot, name
// and the end on one line, the state and its command under the name. `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fnSource, constSource, SCRIPT, cssRules } from './accessibility-helpers.mjs';

// the page's functions and consts, run with what's given; anything else they call returns ''
function run(names, call, given = {}, consts = []) {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const base = { esc, ...given };
  const ctx = vm.createContext(new Proxy(base, {
    has: () => true,
    get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : k in globalThis ? globalThis[k] : () => ''),
  }));
  vm.runInContext(`${consts.map((c) => constSource(c)).join('\n')}\n${names.map((n) => fnSource(n)).join('\n')}\nthis.__out = (${call});`, ctx);
  return base.__out;
}

test('each runtime’s row: dot, name, state and its end, then its command on a line of its own', () => {
  const runtimes = [
    { id: 'claude', label: 'Claude Code', installed: true, signedIn: true, auth: { plan: 'team' }, version: '2.1.316' },
    { id: 'codex', label: 'Codex', installed: false, install: 'npm install -g @openai/codex' },
    { id: 'cursor', label: 'Cursor', installed: true, signedIn: false, signIn: 'cursor-agent login', version: '2026.05.15-3f71873' },
    { id: 'antigravity', label: 'Antigravity', installed: true, signedIn: true, auth: { plan: 'pro' }, version: '1.4.0' },
  ];
  const html = run(['runtimesHtml'], 'runtimesHtml()', {
    SET: {}, runtimeIds: () => runtimes.map((r) => r.id), envRuntime: (id) => runtimes.find((r) => r.id === id),
    rtLabel: (id) => runtimes.find((r) => r.id === id).label, trustedOnly: (id) => id !== 'claude', ctlInfo: () => '',
    andList: (xs) => xs.join(', '), sentence: (t) => t,
  }, ['cmdHtml', 'TRUSTED_TAG']);
  const rows = [...html.matchAll(/<div class="set-rt">([\s\S]*?)\n {6}<\/div>/g)].map((m) => m[1]);
  assert.equal(rows.length, 4);
  // the order the grid places them in: a command last, so it takes the next line
  const parts = (row) => [...row.matchAll(/class="(status|set-rt-name|set-rt-state|set-rt-end|set-cmd)"/g)].map((m) => m[1]);
  assert.deepEqual(parts(rows[0]), ['status', 'set-rt-name', 'set-rt-state', 'set-rt-end']);
  assert.deepEqual(parts(rows[1]), ['status', 'set-rt-name', 'set-rt-state', 'set-rt-end', 'set-cmd']);
  assert.deepEqual(parts(rows[2]), ['status', 'set-rt-name', 'set-rt-state', 'set-rt-end', 'set-cmd']);
  assert.deepEqual(parts(rows[3]), ['status', 'set-rt-name', 'set-rt-state', 'set-rt-end']);
  assert.match(rows[0], /<span class="set-rt-state">Signed in · Team plan<\/span>\s*<span class="set-rt-end"><span class="set-rt-ver">2\.1\.316<\/span><\/span>/);
  assert.match(rows[1], /<span class="set-rt-state">Not installed\. In Terminal:<\/span>\s*<span class="set-rt-end"><span class="set-tag">Trusted Obys only<\/span><\/span>/);
  assert.match(rows[1], /<code class="mono">npm install -g @openai\/codex<\/code><button type="button" class="set-button sm" data-copy="npm install -g @openai\/codex" aria-label="Copy: npm install -g @openai\/codex">Copy<\/button>/);
  assert.match(rows[2], /<span class="set-rt-end"><span class="set-tag">Trusted Obys only<\/span><span class="set-rt-ver">2026\.05\.15-3f71873<\/span><\/span>/);
  assert.match(rows[2], /<code class="mono">cursor-agent login<\/code>/);
  assert.match(rows[3], /<span class="set-rt-state">Signed in · Pro plan<\/span>\s*<span class="set-rt-end"><span class="set-tag">Trusted Obys only<\/span><span class="set-rt-ver">1\.4\.0<\/span><\/span>/);
});

test('one grid: the end always at the right edge, a command from the state column to it, at every width', () => {
  const rules = cssRules();
  const at = (selector, media = '') => rules.filter((r) => r.selector === selector && r.media === media).reduce((o, r) => ({ ...o, ...r.decl }), {});
  const phone = rules.find((r) => r.selector === '.set-rt' && r.media)?.media;
  assert.ok(phone && /max-width/.test(phone), 'a phone’s own grid');
  assert.equal(at('.set-rt').display, 'grid');
  assert.equal(at('.set-rt')['grid-template-columns'], '12px 104px minmax(0, 1fr) auto');
  assert.equal(at('.set-rt-state')['grid-column'], '3');
  assert.equal(at('.set-rt-end')['grid-column'], '4');
  assert.equal(at('.set-rt-end')['justify-self'], 'end');
  assert.equal(at('.set-rt-end:empty').display, 'none');
  // the command: under the state, to the right edge, as wide in every row (no cap of its own)
  const cmd = at('.set-root .set-rt .set-cmd');
  assert.deepEqual([cmd['grid-column'], cmd['max-width'], cmd.margin], ['3 / -1', 'none', '0']);
  assert.ok(!rules.some((r) => /\.set-rt\b/.test(r.selector) && (r.decl['margin-left'] === 'auto' || r.decl.flex)), 'nothing left from the flex row');
  // a phone: dot, name and end on the first line; state and command under the name
  assert.equal(at('.set-rt', phone)['grid-template-columns'], '12px minmax(0, 1fr) auto');
  assert.equal(at('.set-rt > .status, .set-rt-name, .set-rt-end', phone)['grid-row'], '1');
  assert.equal(at('.set-rt-end', phone)['grid-column'], '3');
  assert.equal(at('.set-rt-state', phone)['grid-column'], '2 / -1');
  assert.equal(at('.set-root .set-rt .set-cmd', phone)['grid-column'], '2 / -1');
  assert.ok(SCRIPT.includes('${cmd ? cmdHtml(cmd) : \'\'}'));
});

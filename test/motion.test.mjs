// The console's motion system: one set of durations and curves (tokens on :root), used by every
// transition and animation; nothing that moves where reduced motion is asked for; keyframes that
// animate what the browser composites or paints, never layout; and a change between light and
// dark that switches every colour at once. Read from public/index.html, with the page's functions
// run in a sandbox: no browser. `npm test`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const CSS = /<style>([\s\S]*?)<\/style>/.exec(PAGE)[1].replace(/\/\*[\s\S]*?\*\//g, '');
const SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(PAGE)[1];

// every rule as { media, selector, body }, at rules flattened
function rules(css, media = '') {
  const out = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const head = css.slice(i, open).trim();
    let depth = 1, j = open + 1;
    for (; j < css.length && depth; j++) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; }
    const body = css.slice(open + 1, j - 1);
    if (head.startsWith('@media') || head.startsWith('@supports')) out.push(...rules(body, `${media} ${head}`.trim()));
    else out.push({ media, selector: head, body });
    i = j;
  }
  return out;
}
const RULES = rules(CSS);
const decls = (body) => body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => { const k = d.indexOf(':'); return [d.slice(0, k).trim(), d.slice(k + 1).trim()]; });
// the rock's own rules are shared with the Sphere's front door (public/sphere.html, kept the same by test/front-door.test.mjs)
const SHARED = /^\.rock-eyes$|rock-sway/;
const fnSource = (name) => {
  const start = SCRIPT.search(new RegExp(`\\n  (?:async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} is in the page`);
  let depth = 0;
  for (let i = SCRIPT.indexOf('{', start); i < SCRIPT.length; i++) {
    if (SCRIPT[i] === '{') depth++;
    else if (SCRIPT[i] === '}' && --depth === 0) return SCRIPT.slice(start, i + 1);
  }
  throw new Error(`${name} has no end`);
};

describe('the motion tokens', () => {
  const root = Object.fromEntries(decls(RULES.find((r) => r.selector === ':root' && !r.media).body));

  test('each kind of change has its duration, and leaving is quicker than arriving', () => {
    const ms = (k) => { const m = /^(\d+)ms$/.exec(root[k]); assert.ok(m, `${k} is a duration in ms: ${root[k]}`); return Number(m[1]); };
    const t = Object.fromEntries(['--t-quick', '--t-pop', '--t-panel', '--t-move', '--t-spring', '--t-glow'].map((k) => [k, ms(k)]));
    assert.ok(t['--t-quick'] <= 150, 'a hover answers within 150ms');
    assert.ok(t['--t-quick'] < t['--t-pop'] && t['--t-pop'] < t['--t-panel'] && t['--t-panel'] < t['--t-move'], 'quick, then a menu, then a dialog, then a move');
    assert.ok(t['--t-move'] <= 300, 'nothing in the interface takes longer than 300ms to move');
    for (const k of ['--ease-out', '--ease-move']) assert.match(root[k], /^cubic-bezier\(/, k);
    assert.equal(root['--fade'], 'var(--t-quick) var(--ease-out)', 'a hover is the quick duration');
  });

  test('the spring is drawn with linear() where the browser can, and ends at 1', () => {
    const r = RULES.find((x) => /@supports \(animation-timing-function: linear\(0, 1\)\)/.test(x.media) && x.selector === ':root');
    assert.ok(r, 'a spring under @supports');
    const pts = /--ease-spring: linear\(([^)]*)\)/.exec(r.body)[1].split(',').map(Number);
    assert.equal(pts[0], 0);
    assert.equal(pts[pts.length - 1], 1);
    assert.ok(Math.max(...pts) < 1.05, 'it settles past its end by less than 5%');
    assert.ok(pts.length >= 25, 'enough points to look like a spring');
  });

  test('every transition and animation takes its duration and curve from the tokens', () => {
    const bad = [];
    for (const r of RULES) {
      if (r.selector.startsWith('@keyframes') || SHARED.test(r.selector)) continue;
      for (const [k, v] of decls(r.body)) {
        if (!/^(transition|animation)(-duration|-timing-function|-delay)?$/.test(k)) continue;
        if (/\binfinite\b/.test(v) || /^(none|0m?s)$/.test(v)) continue; // a loop keeps its own beat; no delay is no delay
        const literal = v.replace(/var\([^)]*\)/g, '').match(/\b\d+(\.\d+)?m?s\b|cubic-bezier|\bease(-in|-out|-in-out)?\b|\blinear\b/g);
        if (literal) bad.push(`${r.selector} { ${k}: ${v} }`);
      }
    }
    assert.deepEqual(bad, [], 'durations and curves are tokens');
  });

  test('nothing transitions everything, and keyframes never animate layout', () => {
    for (const r of RULES) for (const [k, v] of decls(r.body)) if (/^transition(-property)?$/.test(k)) assert.doesNotMatch(v, /(^|,\s*)all\b/, r.selector);
    const keyframes = [...CSS.matchAll(/@keyframes ([\w-]+) \{([\s\S]*?\})\s*\}/g)];
    assert.ok(keyframes.length > 5);
    for (const [, name, body] of keyframes) assert.doesNotMatch(body, /(^|[;{\s])(left|top|right|bottom|width|height|margin[\w-]*|padding[\w-]*|inset)\s*:/, `@keyframes ${name} animates layout`);
  });

  test('with reduced motion nothing travels, grows or springs, and what fades still fades', () => {
    const r = RULES.find((x) => x.media === '@media (prefers-reduced-motion: reduce)' && x.selector === ':root');
    assert.ok(r, 'a reduced-motion :root');
    const d = Object.fromEntries(decls(r.body));
    assert.equal(d['--rise'], '0px');
    assert.equal(d['--pop-scale'], '1');
    assert.equal(d['--t-move'], '0ms');
    assert.equal(d['--ease-spring'], 'var(--ease-out)');
    // arriving messages and menus are a fade there, not nothing: no rule turns their animation off
    const off = RULES.filter((x) => /prefers-reduced-motion: reduce/.test(x.media) && /animation:\s*none/.test(x.body)).map((x) => x.selector).join(' ');
    for (const sel of ['.msg.is-new', '.live-line', '.ctl-pop', '.modal']) assert.ok(!off.includes(sel), `${sel} still fades`);
    // entrances travel by --rise and grow from --pop-scale, so the tokens above reach them
    for (const name of ['msg-in', 'add-panel-in', 'modal-in', 'ctl-in', 'ctl-in-up']) assert.match(new RegExp(`@keyframes ${name} \\{[^}]*var\\(--rise\\)`).exec(CSS)?.[0] || '', /var\(--rise\)/, name);
  });

  test('a menu that opens upward rises toward its button', () => {
    assert.ok(RULES.some((r) => r.selector === '.ctl-pop.is-up' && /animation-name:\s*ctl-in-up/.test(r.body)));
    assert.match(CSS, /@keyframes ctl-in-up \{ from \{ opacity: 0; transform: translateY\(var\(--rise\)\); \} \}/);
    assert.match(CSS, /@keyframes ctl-in \{ from \{ opacity: 0; transform: translateY\(calc\(var\(--rise\) \* -1\)\); \} \}/);
  });
});

describe('a change between light and dark', () => {
  test('switches every colour at once: transitions are off for two frames', () => {
    const r = RULES.find((x) => x.selector.startsWith(':root.is-retheming *'));
    assert.ok(r, 'a rule for the switch');
    assert.match(r.selector, /:root\.is-retheming \*::before/);
    assert.match(r.body, /transition: none !important/);
    const listeners = {}, frames = [], classes = new Set();
    const ctx = {
      matchMedia: (q) => ({ addEventListener: (k, f) => { listeners[q] = f; } }),
      requestAnimationFrame: (f) => frames.push(f),
      document: { documentElement: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } } },
    };
    vm.runInNewContext(`${fnSource('retheme')}; retheme();`, ctx);
    assert.deepEqual(Object.keys(listeners).sort(), ['(forced-colors: active)', '(prefers-color-scheme: light)', '(prefers-contrast: more)']);
    listeners['(prefers-color-scheme: light)']();
    assert.ok(classes.has('is-retheming'), 'on at the switch');
    frames.shift()();
    assert.ok(classes.has('is-retheming'), 'still on for the first frame');
    frames.shift()();
    assert.ok(!classes.has('is-retheming'), 'off after the second');
    assert.match(SCRIPT, /\n  rockEyes\(\);\n  retheme\(\);\n/, 'started with the page');
  });
});

describe('the map, drawn again', () => {
  test('one ResizeObserver and one IntersectionObserver watch it: a map drawn again is watched instead of the old one', () => {
    const b = fnSource('buildTopo');
    assert.match(b, /topoSeen\.resize \|\|= new ResizeObserver/);
    assert.match(b, /topoSeen\.sight \|\|= new IntersectionObserver/);
    assert.match(b, /for \(const o of \[topoSeen\.resize, topoSeen\.sight\]\) \{ o\.disconnect\(\); o\.observe\(t\); \}/);
    assert.doesNotMatch(b, /new ResizeObserver\([^)]*\)\)\.observe|new IntersectionObserver\([^)]*\)\)\.observe/, 'none made and left behind');
  });
});

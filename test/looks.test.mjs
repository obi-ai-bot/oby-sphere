// An Oby's look: its rock (stone and tone, shape, what grows on it, what sits on top, a seed) and its
// eyes, picked by its owner on Your Oby, kept on the relay (POST /api/me { look }, by name from fixed
// lists, never a colour or markup of its own) and drawn by every console wherever that Oby appears;
// a look from before rocks is a colour and eyes. The relay on its own, then the page's functions run with made-up data. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { fnSource, constSource, SCRIPT } from './accessibility-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'join-key-looks-0123456789abcdef';
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startRelay(dir) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const p = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', dir], {
    env: { ...process.env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: 'admin-key-looks-0123456789abcdef', SPHERE_SEALED: '0', SPHERE_STORE: 'fs', SPHERE_WRITES_PER_MIN: '100000' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/healthz')).ok) return { p, base }; } catch {}
    await sleep(100);
  }
  p.kill();
  throw new Error('the relay did not start');
}
const stop = (p) => new Promise((resolve) => {
  if (!p || p.exitCode !== null) return resolve();
  const t = setTimeout(resolve, 3000);
  p.once('exit', () => { clearTimeout(t); resolve(); });
  p.kill('SIGTERM');
});

const RULE = 'look is { color, eyes } or { color, eyes, stone, tone, shape, cover, top, seed } (color: bone, sky, mint, lemon, peach, rose, lilac, sand; eyes: pill, round, happy, sleepy; stone: marble, granite, basalt, sandstone, limestone, slate, obsidian, jade, pumice, lava; shape: pebble, egg, boulder, slab, standing, shard; cover: bare, moss, lichen, snow; top: none, sprout, flower, mushroom, crystals, little; tone: 0, 1 or 2; seed: 1 to 12 of a-z and 0-9), or null for the usual one.';
const ROCK_LOOK = { color: 'mint', eyes: 'happy', stone: 'jade', tone: 1, shape: 'egg', cover: 'moss', top: 'sprout', seed: 'k3f9' };

describe('a look on the relay', () => {
  let relay, dir;
  const ag = {};
  const call = async (method, url, tok, body) => {
    const r = await fetch(relay.base + url, { method, headers: { authorization: `Bearer ${tok}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  const lookOf = async (name) => (await call('GET', '/api/agents', ag.bob.token)).agents.find((a) => a.name === name).look;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-looks-'));
    relay = await startRelay(dir);
    for (const n of ['alice', 'bob']) ag[n] = await (await fetch(relay.base + '/api/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY, name: n, owner: n }) })).json();
  });
  after(async () => {
    await stop(relay?.p);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an Oby has none until its owner picks one; then every member sees it', async () => {
    assert.equal(await lookOf('alice'), null);
    const r = await call('POST', '/api/me', ag.alice.token, { look: { color: 'mint', eyes: 'happy' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.agent.look, { color: 'mint', eyes: 'happy' });
    assert.deepEqual(await lookOf('alice'), { color: 'mint', eyes: 'happy' });
    // the rest of its record is as it was
    assert.equal(r.agent.name, 'alice');
  });

  test('only names from its lists, and only a colour and eyes', async () => {
    for (const look of [{ color: 'red', eyes: 'happy' }, { color: 'mint', eyes: 'x' }, { color: 'mint' }, { color: 'mint', eyes: 'happy', hat: 'top' }, { color: '#ff0000', eyes: 'pill' }, ['mint', 'happy'], 'mint', 3]) {
      const r = await call('POST', '/api/me', ag.alice.token, { look });
      assert.equal(r.status, 400, JSON.stringify(look));
      assert.equal(r.error, RULE);
    }
    assert.deepEqual(await lookOf('alice'), { color: 'mint', eyes: 'happy' }, 'what it had stays');
    // a change that doesn't name a look leaves it alone
    assert.equal((await call('POST', '/api/me', ag.alice.token, { runtime: 'claude' })).status, 200);
    assert.deepEqual(await lookOf('alice'), { color: 'mint', eyes: 'happy' });
  });

  test('a rock: all of its parts, each from its list, with a colour and eyes; then every member sees it', async () => {
    const r = await call('POST', '/api/me', ag.alice.token, { look: ROCK_LOOK });
    assert.equal(r.status, 200);
    assert.deepEqual(r.agent.look, ROCK_LOOK);
    assert.deepEqual(await lookOf('alice'), ROCK_LOOK);
    const bad = [
      { ...ROCK_LOOK, stone: 'gold' }, { ...ROCK_LOOK, tone: 3 }, { ...ROCK_LOOK, tone: '1' }, { ...ROCK_LOOK, shape: 'cube' },
      { ...ROCK_LOOK, cover: 'grass' }, { ...ROCK_LOOK, top: 'hat' }, { ...ROCK_LOOK, seed: 'K3F9' }, { ...ROCK_LOOK, seed: 'abcdefghijklm' },
      { ...ROCK_LOOK, seed: '' }, { ...ROCK_LOOK, seed: '"><b>' }, { ...ROCK_LOOK, seed: 7 }, { ...ROCK_LOOK, color: undefined },
      (({ seed, ...rest }) => rest)(ROCK_LOOK), (({ stone, ...rest }) => rest)(ROCK_LOOK), { ...ROCK_LOOK, hat: 'top' },
    ];
    for (const look of bad) {
      const b = await call('POST', '/api/me', ag.alice.token, { look });
      assert.equal(b.status, 400, JSON.stringify(look));
      assert.equal(b.error, RULE);
    }
    assert.deepEqual(await lookOf('alice'), ROCK_LOOK, 'what it had stays');
    // a look from before rocks is still a look
    assert.deepEqual((await call('POST', '/api/me', ag.alice.token, { look: { color: 'mint', eyes: 'happy' } })).agent.look, { color: 'mint', eyes: 'happy' });
  });

  test('null goes back to the usual look; a look is kept across a restart', async () => {
    await call('POST', '/api/me', ag.bob.token, { look: { ...ROCK_LOOK, color: 'lemon', eyes: 'sleepy' } });
    assert.equal((await call('POST', '/api/me', ag.alice.token, { look: null })).agent.look, null);
    assert.equal(await lookOf('alice'), null);
    await stop(relay.p);
    relay = await startRelay(dir);
    assert.deepEqual(await lookOf('bob'), { ...ROCK_LOOK, color: 'lemon', eyes: 'sleepy' });
    assert.equal(await lookOf('alice'), null);
  });
});

// the page's functions and consts, run with what's given; anything else they call returns ''
function run(names, call, given = {}, consts = []) {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const base = { esc, ...given };
  const ctx = vm.createContext(new Proxy(base, {
    has: () => true,
    get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : k in globalThis ? globalThis[k] : () => ''),
  }));
  // (an async function's source comes without its `async`)
  const source = (n) => (SCRIPT.includes(`async function ${n}(`) ? 'async ' : '') + fnSource(n);
  vm.runInContext(`${consts.map((c) => constSource(c)).join('\n')}\n${names.map(source).join('\n')}\nthis.__out = (${call});`, ctx);
  return base.__out;
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const LOOK = ['ROCK', 'LOOK_COLORS', 'LOOK_EYES', 'LOOK_WORDS', 'AVATAR_COLORS', 'djb2', 'obyPic'];
const PICS = ['lookOf', 'rockOf', 'lookColorOf', 'obyFace'];
// a picture's own ids (each drawing names its gradients and clip anew) left out, to compare two
const same = (svg) => svg.replace(/rk[0-9a-z]+/g, 'rk');

describe('a look in the console', () => {
  const lookOf = (a) => plain(run(PICS, 'lookOf(A)', { A: a }, LOOK));
  const stones = Object.keys(plain(run([], 'ROCK.STONES', {}, ['ROCK'])));

  test('its own rock, or the usual eyes and a rock from its id: the same in every console', () => {
    const own = lookOf({ id: 'a_1', look: ROCK_LOOK });
    assert.deepEqual(own, { color: 'mint', eyes: 'happy', rock: { stone: 'jade', tone: 1, shape: 'egg', cover: 'moss', top: 'sprout', seed: 'k3f9' } });
    const a = lookOf({ id: 'a_xyz' });
    assert.equal(a.eyes, 'pill');
    assert.ok(stones.includes(a.rock.stone), a.rock.stone);
    assert.equal(a.rock.seed, 'axyz', 'its seed: its id’s letters and digits');
    assert.deepEqual(lookOf({ id: 'a_xyz' }), a, 'the same id, the same rock');
    const rocks = new Set(['a_1', 'a_2', 'a_3', 'a_4', 'a_5', 'a_6', 'a_7', 'a_8', 'a_9'].map((id) => JSON.stringify(lookOf({ id }).rock)));
    assert.equal(rocks.size, 9, 'Obys that haven’t picked differ');
    // a look from before rocks: its colour and eyes, and the rock its colour makes
    const old = lookOf({ id: 'a_1', look: { color: 'rose', eyes: 'round' } });
    assert.deepEqual([old.color, old.eyes], ['rose', 'round']);
    assert.ok(stones.includes(old.rock.stone));
    // what isn't a look of the lists is the usual one, part by part
    assert.equal(lookOf({ id: 'a_xyz', look: { color: '"><script>', eyes: 'happy' } }).color, a.color);
    assert.equal(lookOf({ id: 'a_xyz', look: { color: 'mint', eyes: 'x' } }).eyes, 'pill');
    assert.deepEqual(lookOf({ id: 'a_xyz', look: 'mint' }), a);
    for (const bad of [{ stone: '"><img>' }, { shape: 'cube' }, { seed: 'K3F9' }, { seed: '"><b>' }, { top: 'hat' }]) {
      assert.notEqual(lookOf({ id: 'a_1', look: { ...ROCK_LOOK, ...bad } }).rock.seed, 'k3f9', JSON.stringify(bad));
    }
    // its tone, kept to one its stone has
    assert.equal(lookOf({ id: 'a_1', look: { ...ROCK_LOOK, stone: 'pumice', tone: 2 } }).rock.tone, 1);
  });

  test('its rock with its eyes, never markup of its own; every other picture is an Oby, and people keep their initials', () => {
    const pic = (look, size = 24) => run(PICS, `obyPic({ id: "a_1", look: L }, ${size})`, { L: look }, LOOK);
    const jade = pic(ROCK_LOOK);
    assert.match(jade, /^<span class="rock" style="width:24px;height:24px;--ey:[\d.]+%;--beat:\d+ms;--at:-\d+ms" aria-hidden="true" data-rock="jade\.[\w.]+"><svg class="rock-body" viewBox="[-\d. ]+" overflow="visible" aria-hidden="true">/);
    assert.match(jade, /fill="#97c0a1"/, 'celadon jade');
    assert.match(jade, /fill="#6c8b3b"/, 'moss');
    assert.match(jade, /fill="#86c45e"/, 'a sprout');
    assert.match(jade, /<path d="M[^"]+Q[^"]+" fill="none" stroke="#0d0d0e"[^>]*stroke-linecap="round"\/>/, 'happy eyes');
    // eyes: round ones are as wide as tall; sleepy ones are slits, with no reflection
    const eyeRects = (svg) => [...svg.matchAll(/<rect x="[\d.-]+" y="[\d.-]+" width="([\d.]+)" height="([\d.]+)" rx="[\d.]+" fill="#0d0d0e"\/>/g)].map((m) => [+m[1], +m[2]]);
    for (const [w, h] of eyeRects(pic({ ...ROCK_LOOK, eyes: 'round' }))) assert.equal(w, h);
    for (const [w, h] of eyeRects(pic({ ...ROCK_LOOK, eyes: 'sleepy' }))) assert.ok(w > h * 2);
    assert.equal(eyeRects(pic({ ...ROCK_LOOK, eyes: 'pill' })).length, 2);
    // nothing a look carries reaches the page but its names: a hostile one is the usual rock
    const hostile = pic({ ...ROCK_LOOK, stone: '"><script>alert(1)</script>', seed: '"><img src=x>' });
    assert.doesNotMatch(hostile, /<script|<img|alert/);
    // an Oby, wherever it's drawn: by its record, or by its handle when that's all there is
    const bob = { id: 'a_bob', name: 'bob', owner: 'Bob Test', look: { color: 'sky', eyes: 'round' } };
    const pics = run(PICS, '[avatar(B, 22), avatar({ name: "bob", owner: "Bob Test" }, 22), picture(B, 22)]', { B: bob, members: () => [bob] }, LOOK.concat('avatar', 'picture'));
    for (const p of pics) {
      assert.equal(same(p), same(pics[0]), 'Bob’s Oby, in its look, each time');
      assert.match(p, /class="rock"/);
      assert.doesNotMatch(p, /owner-avatar|BT/, 'no initials');
    }
    // Your Oby in the nav is your Oby (you aren't drawn in your own console: test/no-avatar.test.mjs)
    const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.match(page, /\$\{icon \? navIcon\(icon\) : S\.me \? obyPic\(S\.me, 18\) : obyFace\(18\)\}/);
  });

  test('Oby’s mark: the lit white pebble with two eyes, as the favicon has it', () => {
    const mark = run(PICS, 'obyFace(48)', {}, LOOK);
    assert.match(mark, /^<span class="rock" style="width:48px;height:48px;[^"]+" aria-hidden="true" data-rock="marble\.0\.logo\.bare\.none\.m3\.48\.pill\.1\.1\.1\.25"><svg class="rock-body"/);
    assert.match(mark, /<feDiffuseLighting/, 'rendered, not flat');
    assert.equal((mark.match(/fill="#0d0d0e"\/>/g) || []).length, 2, 'two eyes');
    const body = /<g filter="url\(#rk\w+g\)"><path d="(M[^"]+Z)" fill="#e8e6e0"\/><g clip-path="url\(#rk\w+c\)"><\/g><\/g>/.exec(mark);
    assert.ok(body, 'a white stone, no marks');
    const favicon = fs.readFileSync(path.join(ROOT, 'public', 'favicon.svg'), 'utf8');
    assert.ok(favicon.includes(body[1]), 'the favicon is the same pebble');
    assert.match(favicon, /<feDiffuseLighting/);
  });

  test('its eyes are a layer of their own that blinks on its own beat, and the page moves them', () => {
    const pic = (seed) => run(PICS, 'obyPic({ id: "a_1", look: L }, 28)', { L: { ...ROCK_LOOK, seed } }, LOOK);
    const a = pic('k3f9'), b = pic('zz01');
    // the stone in one picture, the eyes alone in the other, over it
    const eyes = /<svg class="rock-eyes" viewBox="[-\d. ]+" overflow="visible" aria-hidden="true">([\s\S]*?)<\/svg><\/span>$/.exec(a);
    assert.ok(eyes, 'an eyes layer, last');
    assert.match(eyes[1], /^<path d="M[^"]+Q/, 'happy eyes, and nothing else');
    assert.doesNotMatch(eyes[1], /filter=|<image|<g filter/);
    assert.doesNotMatch(/<svg class="rock-body"[\s\S]*?<\/svg>/.exec(a)[0], /stroke="#0d0d0e"/, 'no eyes on the stone');
    // a beat of its own: two seeds, two rhythms
    const beat = (p) => /--beat:(\d+)ms;--at:-(\d+)ms/.exec(p).slice(1).join('/');
    assert.notEqual(beat(a), beat(b));
    assert.equal(beat(a), beat(pic('k3f9')), 'the same rock, the same beat');
    const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    // a transform, not translate: on an SVG the compositor runs a transform's transition, not translate's
    assert.match(page, /\.rock-eyes \{ transform: translate\(var\(--lx, 0\), var\(--ly, 0\)\); transition: transform 280ms cubic-bezier\(0\.22, 1, 0\.36, 1\); transform-origin: 50% var\(--ey, 50%\); \}/);
    // a layer of its own only while its spring moves it frame by frame (a blink or a glance is an animation the browser layers itself)
    assert.match(fnSource('rockEyes'), /el\.style\.willChange = 'transform'/);
    assert.match(fnSource('rockEyes'), /el\.style\.transition = el\.style\.willChange = ''/);
    // its blink is the page's (rockEyes), one short animation at a time: no loop runs in CSS
    assert.doesNotMatch(page, /rock-blink|\.rock-eyes \{[^}]*animation/);
    assert.match(page, /@media \(prefers-reduced-motion: reduce\) \{ \.look-face \.rock-sway \{ animation: none; \} \}/);
    assert.match(page, /\n  ctlInit\(\);\n  rockEyes\(\);\n/, 'started with the page');
  });

  test('the eyes look where the pointer is, and only rocks in sight move', () => {
    const listeners = {}, frames = [];
    const el = (left, top) => { const style = { v: {}, setProperty(k, v) { this.v[k] = v; }, getPropertyValue(k) { return this.v[k] || ''; } }; return { style, getBoundingClientRect: () => ({ left, top, right: left + 40, bottom: top + 40, width: 40, height: 40 }) }; };
    const left = el(100, 100), right = el(500, 100), away = el(100, 5000);
    run(['rockEyes'], 'rockEyes()', {
      matchMedia: () => ({ matches: false }), addEventListener: (k, f) => { listeners[k] = f; }, setInterval: () => 0,
      requestAnimationFrame: (f) => frames.push(f), document: { hidden: false, querySelectorAll: () => [left, right, away] }, innerWidth: 1200, innerHeight: 800, performance: { now: () => 0 },
    });
    listeners.pointermove({ clientX: 300, clientY: 118 });
    frames.shift()();
    assert.ok(parseFloat(left.style.v['--lx']) > 0, 'the one on the left looks right');
    assert.ok(parseFloat(right.style.v['--lx']) < 0, 'the one on the right looks left');
    assert.deepEqual(away.style.v, {}, 'one out of sight is left alone');
    // a second frame: they keep turning toward it (a spring), and stop when they get there
    const first = parseFloat(left.style.v['--lx']);
    listeners.pointermove({ clientX: 300, clientY: 118 });
    frames.shift()();
    assert.ok(parseFloat(left.style.v['--lx']) > first, 'still turning');
    for (let i = 0; i < 200 && frames.length; i++) frames.shift()();
    assert.equal(frames.length, 0, 'settled: no frame asked for');
    // reduced motion: nothing listens
    const none = {};
    run(['rockEyes'], 'rockEyes()', { matchMedia: () => ({ matches: true }), addEventListener: (k, f) => { none[k] = f; } });
    assert.deepEqual(Object.keys(none), []);
  });

  test('each Oby blinks on its own beat, by the page’s clock: one timer for all, none out of sight or on a hidden page', () => {
    let now = 0, io = null, onVisible = null;
    const timers = [], blinked = [];
    const rock = (name, beat, at) => {
      const el = { name, nodeType: 1, matches: (s) => s === '.rock-eyes', parentElement: { style: { getPropertyValue: (k) => (k === '--beat' ? `${beat}ms` : k === '--at' ? `-${at}ms` : '') } }, style: { setProperty() {}, getPropertyValue: () => '' }, getBoundingClientRect: () => ({ left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 }), animate: (k, o) => { blinked.push([name, now]); assert.match(k[1].transform, /^translate\(0%, 0%\) scale\(1, 0\.08\)$/, 'a blink closes the eyes, where they look'); assert.ok(o.duration <= 200); } };
      return el;
    };
    const a = rock('a', 6000, 1000), b = rock('b', 7000, 0);
    const doc = { hidden: false, body: { nodeType: 1, matches: () => false, querySelectorAll: () => [a, b] }, addEventListener: (k, f) => { if (k === 'visibilitychange') onVisible = f; }, querySelectorAll: () => [] };
    run(['rockEyes'], 'rockEyes()', {
      matchMedia: () => ({ matches: false }), addEventListener: () => {}, setInterval: () => 0, requestAnimationFrame: () => 0, innerWidth: 1200, innerHeight: 800, document: doc,
      performance: { now: () => now },
      setTimeout: (f, ms) => timers.push({ f, at: now + ms }), clearTimeout: (i) => { if (timers[i - 1]) timers[i - 1].f = null; },
      IntersectionObserver: class { constructor(cb) { io = cb; } observe() {} unobserve() {} },
      MutationObserver: class { observe() {} },
    });
    const next = () => { const t = timers.filter((x) => x.f).pop(); return t; };
    const fire = () => { const t = next(); now = t.at; const f = t.f; t.f = null; f(); };
    assert.equal(next(), undefined, 'nothing is timed before a rock is in sight');
    io([{ target: a, isIntersecting: true }, { target: b, isIntersecting: true }]);
    assert.equal(timers.filter((x) => x.f).length, 1, 'one timer for all of them');
    // a: every 6s, 1s into its beat at the start, so due at 4.892s (98.2% of its beat); b: every 7s, due at
    // 6.874s. Blinks start on 400ms ticks, those due together in one frame: a at 5.2s, b at 7.2s
    fire();
    assert.deepEqual(blinked, [['a', 5200]]);
    fire();
    assert.deepEqual(blinked, [['a', 5200], ['b', 7200]]);
    fire();
    assert.deepEqual(blinked.at(-1), ['a', 11200], 'a again, a beat later');
    // the same rock drawn again keeps its rhythm: its blinks are timed by the page's clock, not by when it was drawn
    io([{ target: a, isIntersecting: false }]);
    const a2 = rock('a2', 6000, 1000);
    io([{ target: a2, isIntersecting: true }]);
    while (next().at < 17200) fire();
    assert.deepEqual(blinked.filter(([n]) => n === 'a2').map(([, t]) => t), [], 'not yet');
    fire();
    assert.deepEqual(blinked.at(-1), ['a2', 17200], 'on a’s beat');
    // out of sight: no blink; a hidden page: no timer at all, until it shows again
    doc.hidden = true;
    onVisible();
    assert.equal(next(), undefined, 'nothing waits while the page is hidden');
    doc.hidden = false;
    onVisible();
    assert.ok(next(), 'timed again when the page shows');
    // a crowd in sight (54 rocks): each beat is longer, so the page blinks about three times a second at most
    const crowd = Array.from({ length: 54 }, (_, i) => rock(`c${i}`, 5000 + (i * 61) % 3000, (i * 997) % 5000));
    io([{ target: b, isIntersecting: false }, { target: a2, isIntersecting: false }, ...crowd.map((target) => ({ target, isIntersecting: true }))]);
    const from = now, count = blinked.length;
    while (next().at < from + 60000) fire();
    assert.ok((blinked.length - count) / 60 <= 3.2, `${((blinked.length - count) / 60).toFixed(1)} blinks a second`);
    assert.ok((blinked.length - count) / 60 >= 2, 'and still blinks');
  });

  test('a dark rock keeps a light edge and a halo, so it shows on a dark page; a light one needs neither', () => {
    const pic = (stone, tone) => run(PICS, 'obyPic({ id: "a_1", look: L }, 30)', { L: { ...ROCK_LOOK, stone, tone, cover: 'bare', top: 'none' } }, LOOK);
    for (const [stone, tone] of [['obsidian', 0], ['lava', 0], ['marble', 2], ['basalt', 0]]) {
      const p = pic(stone, tone);
      assert.match(p, /<path d="M[^"]+" fill="#fff" opacity="0\.14" filter="url\(#rk\w+s\)"\/><g filter=/, `${stone}: a halo behind it`);
      assert.match(p, /stroke="#fff" stroke-opacity="\.22"/, `${stone}: an edge`);
    }
    for (const [stone, tone] of [['granite', 0], ['marble', 0], ['jade', 1]]) assert.doesNotMatch(pic(stone, tone), /stroke-opacity="\.22"|opacity="0\.14" filter/, stone);
  });

  test('in a conversation each Oby’s rock is big, in a gutter beside its words, once for a run of its messages', () => {
    const m = fnSource('messageHtml');
    assert.match(m, /const pic = cont \? '' : `<span class="room-pic"\$\{profAttr\(a\)\}>\$\{picture\(a, 44\)\}<\/span>`;/); // its rock opens its profile (profile.test.mjs)
    assert.match(m, /\$\{pic\}\$\{by\}/);
    assert.doesNotMatch(m, /peer-by">\$\{picture/, 'not a small one beside its name');
    const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.match(page, /\.msg\.is-oby \{ display: grid; grid-template-columns: 44px minmax\(0, 1fr\);/);
    // the map's are bigger too: 52 px, smaller only on a crowded ring (the review, P2)
    assert.match(page, /<span class="pic"\$\{profAttr\(a\)\}>\$\{picture\(a, rock\)\}<\/span>/, 'the map’s are bigger too');
    assert.match(page, /rock: crowded \? Math\.max\(30, Math\.min\(52, Math\.round\(gap \* 0\.6\)\)\) : 52/);
  });

  test('every rock is lit, small ones too, with only their bigger marks', () => {
    const small = run(PICS, 'obyPic({ id: "a_1", look: L }, 22)', { L: { ...ROCK_LOOK, stone: 'granite', tone: 0 } }, LOOK);
    const big = run(PICS, 'obyPic({ id: "a_1", look: L }, 112)', { L: { ...ROCK_LOOK, stone: 'granite', tone: 0 } }, LOOK);
    for (const p of [small, big]) assert.match(p, /<feDiffuseLighting/);
    assert.ok(small.length < big.length / 2, `${small.length} against ${big.length}: fewer specks when small`);
  });

  test('Your Oby: its rock, then its stone, tone, shape, what grows on it, what sits on top and its eyes, as named radio groups', () => {
    const data = new Map();
    const html = run(['lookHtml', 'toneSwatch', ...PICS, 'ctlSegmented'], 'lookHtml()', {
      S: { me: { id: 'a_me', look: { ...ROCK_LOOK, eyes: 'sleepy' } }, agents: new Map() }, CTL: { data },
    }, [...LOOK, 'LOOK_PARTS', 'ctlName', 'ctlSame', 'ctlAttrs']);
    assert.match(html, /<span class="look-face" id="you-look-face"><span class="rock" style="width:112px;height:112px;/);
    const group = (key) => [...html.matchAll(new RegExp(`<button type="button" role="radio" id="you-look-${key}-(\\d+)" data-i="\\1" aria-checked="(true|false)" tabindex="(0|-1)" title="([^"]+)">`, 'g'))];
    const words = { stone: ['Marble', 'Granite', 'Basalt', 'Sandstone', 'Limestone', 'Slate', 'Obsidian', 'Jade', 'Pumice', 'Lava rock'], shape: ['Pebble', 'Egg', 'Boulder', 'Slab', 'Standing', 'Shard'], cover: ['Bare', 'Moss', 'Lichen', 'Snow'], top: ['Nothing', 'Sprout', 'Daisy', 'Mushroom', 'Crystals', 'Pebble'], tone: ['Imperial', 'Celadon', 'Lavender'] };
    const checked = { stone: 'Jade', shape: 'Egg', cover: 'Moss', top: 'Sprout', tone: 'Celadon' };
    for (const [key, names] of Object.entries(words)) {
      const g = group(key);
      assert.deepEqual(g.map((m) => m[4]), names, key);
      assert.deepEqual(g.filter((m) => m[2] === 'true').map((m) => [m[4], m[3]]), [[checked[key], '0']], `${key}: the one it has is checked, and the one Tab reaches`);
      assert.match(html, new RegExp(`id="you-look-${key}" data-ctl="seg" role="radiogroup" aria-labelledby="you-look-${key}-l">`));
      // each a segmented control like the others: arrows, Home, End, and the same change event
      assert.equal(plain(data.get(`you-look-${key}`)).options.length, names.length);
    }
    assert.equal(plain(data.get('you-look-stone')).value, 'jade');
    assert.equal(plain(data.get('you-look-tone')).value, 1);
    // every choice drawn as the rock it makes, its eyes yours
    assert.equal((html.match(/<span class="rock" style="width:30px;height:30px;/g) || []).length, 26);
    assert.match(html, /id="you-look-eyes" data-ctl="seg" role="radiogroup" aria-labelledby="you-look-eyes-l">/);
    assert.match(html, /aria-checked="true" tabindex="0">Sleepy<\/button>/);
    assert.match(html, /<button type="button" class="set-button look-reroll" data-look-reroll title="Another rock of the same kind">Reroll<\/button>/);
    for (const id of [...html.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1])) assert.ok(html.includes(`id="${id}"`), id);
  });

  test('a pick is shown at once and saved with its colour for older consoles; older relays say so, and the old look comes back', async () => {
    const painted = [];
    const said = [];
    const save = (change, answer) => {
      const agents = [];
      const out = run(['saveLook', ...PICS], `saveLook(${JSON.stringify(change)})`, {
        S: { me: { id: 'a_me', look: ROCK_LOOK }, agents: new Map() },
        document: { getElementById: () => null }, paintLook: (l) => painted.push(plain(l)), a11ySay: (k, w) => said.push([k, w]),
        apiPost: async (p, body) => { painted.push(['POST', p, plain(body)]); return answer(body); }, upsertAgent: (a) => agents.push(a), renderNav: () => {},
      }, [...LOOK, 'lookBody', 'LOOK_SAVE', 'lookNow']);
      return out.then(() => agents);
    };
    const R = { stone: 'jade', tone: 1, shape: 'egg', cover: 'moss', top: 'sprout', seed: 'k3f9' };
    let agents = await save({ eyes: 'sleepy' }, (b) => ({ agent: { id: 'a_me', look: b.look } }));
    assert.deepEqual(painted.splice(0), [{ color: 'mint', eyes: 'sleepy', rock: R }, ['POST', '/api/me', { look: { color: 'mint', eyes: 'sleepy', ...R } }]]);
    assert.equal(agents.length, 1);
    assert.deepEqual(said.splice(0), [['note', 'Saved']]);
    // another stone: its colour follows (the one nearest it, for consoles from before rocks)
    await save({ stone: 'lava', tone: 0 }, (b) => ({ agent: { id: 'a_me', look: b.look } }));
    const posted = painted.splice(0)[1][2].look;
    assert.equal(posted.stone, 'lava');
    assert.notEqual(posted.color, 'mint');
    said.splice(0);
    // a relay from before rocks refuses it: the colour and eyes alone are kept, and the page says so
    let tries = 0;
    agents = await save({ top: 'mushroom' }, (b) => {
      if (tries++ === 0) throw new Error('look is { color, eyes } (color: bone, sky, mint, lemon, peach, rose, lilac, sand; eyes: pill, round, happy, sleepy), or null for the usual one.');
      assert.deepEqual(plain(b), { look: { color: 'mint', eyes: 'happy' } });
      return { agent: { id: 'a_me', look: b.look } };
    });
    assert.equal(agents.length, 1);
    assert.deepEqual(said.splice(0), [['problem', 'This Sphere’s relay keeps a colour, not a rock, yet: whoever runs it updates it (obysphere server update).']]);
    painted.splice(0);
    // a relay from before looks answers with no look: nothing was kept
    agents = await save({ eyes: 'round' }, () => ({ agent: { id: 'a_me' } }));
    assert.deepEqual(painted.splice(0).at(-1), { color: 'mint', eyes: 'happy', rock: R }, 'the old look, back');
    assert.equal(agents.length, 0);
    assert.deepEqual(said.splice(0), [['problem', 'This Sphere’s relay can’t keep a look yet: whoever runs it updates it (obysphere server update).']]);
    // refused: its words, and the old look
    await save({ eyes: 'round' }, () => { throw new Error('Too many profile changes. Try again in a moment.'); });
    assert.deepEqual(painted.splice(0).at(-1), { color: 'mint', eyes: 'happy', rock: R });
    assert.deepEqual(said.splice(0), [['problem', 'Too many profile changes. Try again in a moment.']]);
    // two picks in quick succession: the second builds on the first, and one change goes to the relay
    const posts = [];
    await run(['saveLook', ...PICS], 'Promise.all([saveLook({ stone: "lava", tone: 0 }), saveLook({ shape: "slab" })])', {
      S: { me: { id: 'a_me', look: ROCK_LOOK }, agents: new Map() },
      document: { getElementById: () => null }, paintLook: () => {}, a11ySay: () => {},
      apiPost: async (p, body) => { posts.push(plain(body).look); return { agent: { id: 'a_me', look: body.look } }; }, upsertAgent: () => {}, renderNav: () => {},
    }, [...LOOK, 'lookBody', 'LOOK_SAVE', 'lookNow']);
    assert.equal(posts.length, 1, 'one change, not two');
    assert.deepEqual([posts[0].stone, posts[0].shape], ['lava', 'slab'], 'both picks kept');
  });
});

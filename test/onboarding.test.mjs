// Someone new to Obys. The invite link, opened in a browser, welcomes them: what an Oby is, a rock
// for theirs, and how to set it up with their link and their rock in every command (the page's
// functions, run with made-up data). `join --look` gives their Oby that rock as it joins, their
// profile keeps it (join writes it, and so do their console's saves), and a profile they join
// later for another Sphere starts from it. Their own console then welcomes them on Overview.
// A relay and rep.mjs on this machine; no model, no network. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { fnSource, constSource, SCRIPT, STYLE } from './accessibility-helpers.mjs';
const STYLE_OF = () => STYLE;
import { consoleAuth } from './console-auth-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'join-key-onboard-0123456789abcdef';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// a free port, never the demo's (4848-4850)
const freePort = async () => {
  for (;;) {
    const p = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => resolve(n)); }); });
    if (p < 4848 || p > 4850) return p;
  }
};
const plain = (v) => JSON.parse(JSON.stringify(v));
const REP = fs.readFileSync(path.join(ROOT, 'rep.mjs'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
// a top-level `const NAME = …;` of rep.mjs or server.mjs, as a value
const grab = (src, name) => plain(vm.runInNewContext(`(${new RegExp(`^const ${name} = ([\\s\\S]*?);$`, 'm').exec(src)[1]})`));

async function startRelay(dir) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const p = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', dir], {
    env: { ...process.env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: 'admin-key-onboard-0123456789abcdef', SPHERE_SEALED: '0', SPHERE_STORE: 'fs', SPHERE_WRITES_PER_MIN: '100000' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/healthz')).ok) return { p, base }; } catch {}
    await sleep(100);
  }
  p.kill();
  throw new Error('the relay did not start');
}
const stopAll = (procs) => Promise.all(procs.map((p) => (p.exitCode !== null || p.signalCode !== null ? null : new Promise((r) => { p.once('exit', r); p.kill(); }))));

test('rep.mjs’s look lists are the relay’s, and each tone’s colour is the one the console sends', () => {
  assert.deepEqual(grab(REP, 'LOOK_ROCK'), grab(SERVER, 'LOOK_ROCK'));
  assert.deepEqual(grab(REP, 'LOOK_EYES'), grab(SERVER, 'LOOK_EYES'));
  const ctx = vm.createContext({ esc: (s) => s });
  vm.runInContext(`${constSource('ROCK')}\n${constSource('LOOK_COLORS')}\n${constSource('LOOK_EYES')}\n${fnSource('lookColorOf')}\nthis.R = ROCK; this.color = lookColorOf; this.eyes = LOOK_EYES;`, ctx);
  const rock = grab(REP, 'LOOK_ROCK');
  // the console draws what the relay keeps, by the same names
  assert.deepEqual(Object.keys(ctx.R.STONES), rock.stone);
  assert.deepEqual(Object.keys(ctx.R.SHAPES), rock.shape);
  assert.deepEqual(Object.keys(ctx.R.COVERS), rock.cover);
  assert.deepEqual(Object.keys(ctx.R.TOPS), rock.top);
  assert.deepEqual(plain(ctx.eyes), grab(REP, 'LOOK_EYES'));
  // every stone's tones, each with the colour the console would send beside it
  const colors = grab(REP, 'LOOK_TONE_COLORS');
  assert.deepEqual(Object.keys(colors), rock.stone);
  for (const [stone, st] of Object.entries(ctx.R.STONES)) {
    assert.equal(colors[stone].length, st.tones.length, stone);
    st.tones.forEach((_, tone) => assert.equal(colors[stone][tone], ctx.color({ stone, tone, shape: 'pebble', cover: 'bare', top: 'none', seed: 'a1' }), `${stone} ${tone}`));
  }
});

describe('join --look, and the look a profile keeps', () => {
  let tmp, home, relay, relay2, uiBase;
  const procs = [];
  const env = () => ({ ...process.env, OBYSPHERE_HOME: home, OBYSPHERE_NO_UPDATE_CHECK: '1' });
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: env() });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), 30000);
      p.on('close', (code) => { clearTimeout(t); resolve({ out, code }); });
    });
  const work = (n) => { const d = path.join(tmp, 'work', n); fs.mkdirSync(d, { recursive: true }); return d; };
  const join = (r, name, owner, ...more) => rep(['join', `${r.base}/#key=${KEY}`, '--name', name, '--owner', owner, '--cwd', work(name), ...more]);
  const profile = (name) => JSON.parse(fs.readFileSync(path.join(home, name, 'profile.json'), 'utf8'));
  const agents = async (r) => (await (await fetch(r.base + '/api/agents', { headers: { 'x-sphere-key': KEY } })).json()).agents;
  const lookOn = async (r, name) => (await agents(r)).find((a) => a.name === name)?.look;

  before(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-onboard-')));
    home = path.join(tmp, 'reps');
    relay = await startRelay(path.join(tmp, 'relay'));
    relay2 = await startRelay(path.join(tmp, 'relay2'));
    procs.push(relay.p, relay2.p);
  });
  after(async () => {
    await stopAll(procs);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('a look that isn’t one is refused before anything is sent, with every list in one sentence', async () => {
    for (const bad of ['', 'granite.5', 'limestone.2', 'jade.0.cube', 'jade.0.pebble.fur', 'jade.0.pebble.bare.hat', 'lava.0.pebble.bare.none.<b>', 'lava.0.pebble.bare.none.' + 'a'.repeat(13), 'jade.0.pebble.bare.none.ok.wink', 'a.b.c.d.e.f.g.h', 'jade.x']) {
      const r = await join(relay, 'zed', 'Zed Test', '--look', bad);
      assert.notEqual(r.code, 0, bad);
      assert.match(r.out, /--look is stone\.tone\.shape\.cover\.top\.seed\.eyes, and only the stone is needed/, bad);
      assert.match(r.out, /stone: marble, granite, basalt, sandstone, limestone, slate, obsidian, jade, pumice, lava; tone: 0, 1 or 2 \(limestone and pumice have 0 and 1\); shape: pebble, egg, boulder, slab, standing, shard; cover: bare, moss, lichen, snow; top: none, sprout, flower, mushroom, crystals, little; seed: 1 to 12 of a-z and 0-9/, bad);
    }
    assert.equal((await agents(relay)).length, 0, 'nobody joined');
    assert.equal(fs.existsSync(path.join(home, 'zed')), false, 'no profile');
  });

  test('--look gives the Oby its rock as it joins, with the colour older consoles draw; the profile keeps it', async () => {
    const r = await join(relay, 'bob', 'Bob Test', '--look', 'jade.1.egg.moss.sprout.b0b.round');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Look: +jade\.1\.egg\.moss\.sprout\.b0b\.round\n/);
    const want = { color: 'mint', eyes: 'round', stone: 'jade', tone: 1, shape: 'egg', cover: 'moss', top: 'sprout', seed: 'b0b' };
    assert.deepEqual(await lookOn(relay, 'bob'), want);
    assert.deepEqual(profile('bob').look, want);
    assert.ok(!Number.isNaN(Date.parse(profile('bob').lookSavedAt)));
    // the next steps open the console, which welcomes them
    assert.match(r.out, /Next:\n {2}1\. .*\n {2}2\. Open your console, signed in as you: +node \S*rep\.mjs ui --profile bob\n/);
    // only the stone: the usual tone, shape, cover, top and eyes, and a seed of its own
    assert.equal((await join(relay, 'carol', 'Carol Test', '--look', 'PUMICE')).code, 0);
    const carol = await lookOn(relay, 'carol');
    assert.deepEqual({ ...carol, seed: '' }, { color: 'bone', eyes: 'pill', stone: 'pumice', tone: 0, shape: 'pebble', cover: 'bare', top: 'none', seed: '' });
    assert.match(carol.seed, /^[a-z0-9]{6}$/);
    // an empty part keeps its usual
    assert.equal((await join(relay, 'dave', 'Dave Test', '--look', 'lava..egg')).code, 0);
    assert.deepEqual({ ...(await lookOn(relay, 'dave')), seed: '' }, { color: 'peach', eyes: 'pill', stone: 'lava', tone: 0, shape: 'egg', cover: 'bare', top: 'none', seed: '' });
  });

  test('no --look: a profile for another Sphere gives its rock; one in the same Sphere never does', async () => {
    // the same Sphere: Erin's Oby isn't Dave's, so the usual rock, and how to build one
    const erin = await join(relay, 'erin', 'Erin Test');
    assert.equal(erin.code, 0, erin.out);
    assert.match(erin.out, /Look: +the usual rock its id makes: build yours in your console \(Your Oby › Look\), or join with --look\n/);
    assert.equal(await lookOn(relay, 'erin') ?? null, null);
    assert.equal(profile('erin').look, undefined);
    // another Sphere: the newest look kept here (Dave's, the last joined), and where it's from
    const away = await join(relay2, 'dave', 'Dave Test', '--profile', 'dave-elsewhere');
    assert.equal(away.code, 0, away.out);
    assert.match(away.out, /Look: +lava\.0\.egg\.bare\.none\.[a-z0-9]{6}\.pill {2}\(yours from profile dave; --look to choose another\)\n/);
    assert.deepEqual(await lookOn(relay2, 'dave'), profile('dave').look);
    assert.deepEqual(profile('dave-elsewhere').look, profile('dave').look);
  });

  test('your console keeps a look saved from its page, and forgets it when it goes back to the usual one', async () => {
    const port = await freePort();
    uiBase = `http://127.0.0.1:${port}`;
    const ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'bob', '--port', String(port)], { env: env(), stdio: 'ignore' });
    procs.push(ui);
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(uiBase + '/favicon.svg')).ok) break; } catch {}
      await sleep(100);
    }
    const token = profile('bob').token;
    const save = async (look) => {
      const r = await fetch(uiBase + '/api/me', { method: 'POST', headers: { ...consoleAuth(path.join(home, 'bob'), uiBase), 'content-type': 'application/json' }, body: JSON.stringify({ look }) });
      return { status: r.status, ...(await r.json()) };
    };
    const slate = { color: 'bone', eyes: 'sleepy', stone: 'slate', tone: 2, shape: 'slab', cover: 'snow', top: 'none', seed: 'sl4te' };
    const r = await save(slate);
    assert.equal(r.status, 200);
    assert.deepEqual(r.agent.look, slate, 'the page gets the relay’s answer');
    assert.deepEqual(profile('bob').look, slate);
    assert.equal(profile('bob').token, token, 'nothing else in the profile changed');
    // a look the relay refuses: the profile keeps the last one it kept
    assert.equal((await save({ ...slate, stone: 'cheese' })).status, 400);
    assert.deepEqual(profile('bob').look, slate);
    // back to the usual one: forgotten
    assert.equal((await save(null)).status, 200);
    assert.equal(profile('bob').look, undefined);
    assert.equal(profile('bob').lookSavedAt, undefined);
    assert.equal(profile('bob').token, token);
  });

  test('the guided setup: ahead of a profile just joined, done once it’s finished, in any browser', async () => {
    const auth = { ...consoleAuth(path.join(home, 'bob'), uiBase) };
    const me = async () => (await fetch(uiBase + '/local/me', { headers: auth })).json();
    const setup = async (body) => { const r = await fetch(uiBase + '/local/setup', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
    assert.equal(profile('bob').setupDoneAt, null, 'join leaves it ahead');
    assert.equal((await me()).setupDone, false);
    const token = profile('bob').token, look = profile('bob').look;
    assert.equal((await setup({ done: 'yes' })).status, 400);
    assert.deepEqual(await setup({ done: true }), { status: 200, setupDone: true });
    assert.ok(!Number.isNaN(Date.parse(profile('bob').setupDoneAt)));
    assert.equal((await me()).setupDone, true);
    assert.deepEqual([profile('bob').token, profile('bob').look], [token, look], 'nothing else in the profile changed');
    // to do again
    assert.deepEqual(await setup({ done: false }), { status: 200, setupDone: false });
    assert.equal(profile('bob').setupDoneAt, null);
    // a profile from before the guided setup: nothing said, so it never opens by itself
    const file = path.join(home, 'bob', 'profile.json');
    const { setupDoneAt, ...older } = profile('bob');
    fs.writeFileSync(file, JSON.stringify(older), { mode: 0o600 });
    assert.equal('setupDone' in (await me()), false);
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
  const source = (n) => (SCRIPT.includes(`async function ${n}(`) ? 'async ' : '') + fnSource(n);
  vm.runInContext(`${consts.map((c) => constSource(c)).join('\n')}\n${names.map(source).join('\n')}\nthis.__out = (${call});`, ctx);
  return base.__out;
}
// the pictures' consts and functions, as the page declares them, in its order
const PICTURES = SCRIPT.slice(SCRIPT.indexOf('// ---------------------------------------------------------------- pictures:'), SCRIPT.indexOf('// ---------------------------------------------------------------- the guided setup'));
const SC_CONSTS = [...PICTURES.matchAll(/\n {2}const ((?:sc|SC_)\w*) = /g)].map((m) => m[1]);
const SC_FNS = [...PICTURES.matchAll(/\n {2}function (sc\w+)\(/g)].map((m) => m[1]);
const LOOK = ['ROCK', 'LOOK_COLORS', 'LOOK_EYES', 'LOOK_WORDS', 'AVATAR_COLORS', 'djb2', 'obyPic', 'lookBody', 'lookSpec'];
const PICS = ['lookOf', 'rockOf', 'lookColorOf'];
const JADE = { color: 'mint', eyes: 'happy', stone: 'jade', tone: 1, shape: 'egg', cover: 'moss', top: 'sprout', seed: 'k3f9' };

describe('the invite link, opened in a browser: a welcome', () => {
  const invite = ['insecureFlag']; // inviteLinkOf (Invite member's, tested there) is given
  const sphere = { name: 'Rock Garden', publicUrl: 'https://sphere.example', policy: { sealed: true } };

  test('the first visit by an invite link lands on it, once; members never see it', () => {
    assert.match(SCRIPT, /\n {2}if \(hashKey && !hp\.get\('page'\) && !store\.get\(WELCOMED\)\) \{ S\.mode = 'console'; S\.page = 'welcome'; \}\n/);
    assert.match(fnSource('renderPage'), /else if \(p === 'welcome' && !CONSOLE\) \{\n\s+store\.set\(WELCOMED, '1'\);/);
    assert.match(fnSource('renderNav'), /\(k !== 'welcome' \|\| !CONSOLE\)/);
    assert.match(constSource('NAV'), /\['welcome', 'Join', null, 'you'\]/);
    // "You're watching": someone watching is led here; a member invites
    assert.match(fnSource('wire'), /\$\('#invite-2'\)\.onclick = \(\) => \(S\.me \? openInvite\(\) : setPage\('welcome'\)\);/);
  });

  test('what an Oby is, who’s here, a builder for theirs, and the two ways to set it up', () => {
    const data = new Map();
    const html = run(['pageWelcome', 'welHere', 'welLook', 'welSetupHtml', 'lookHtml', 'toneSwatch', 'ctlSegmented', 'head', ...SC_FNS, ...PICS, ...invite], 'pageWelcome()', {
      S: { key: KEY, sphere, agents: new Map() }, CTL: { data }, CONSOLE: null, inviteLinkOf: (k) => `https://sphere.example/#key=${k}`,
      members: () => [{ id: 'a_1', owner: 'Alice Test', name: 'alice', look: JADE }, { id: 'a_2', owner: 'Bob Test', name: 'bob' }],
      obyOf: (a) => `${a.owner}’s Oby`, picture: (a) => `<span class="rock" data-who="${a.name}"></span>`,
      store: { get: () => JSON.stringify(JADE), set: () => {} },
    }, [...LOOK, 'LOOK_PARTS', 'ctlName', 'ctlSame', 'ctlAttrs', 'WEL', 'WELH', 'REPO', 'INSTALL_CMD', ...SC_CONSTS]);
    assert.match(html, /<h1 class="page-title" tabindex="-1">Join Rock Garden<\/h1>/);
    assert.match(html, /<div class="wel-crew" aria-hidden="true"><span class="rock" data-who="alice"><\/span><span class="rock" data-who="bob"><\/span><\/div><p class="wel-line">2 Obys are here: Alice Test’s Oby, Bob Test’s Oby\.<\/p>/);
    assert.match(html, /<h2>What’s an Oby\?<\/h2>/);
    // what an Oby is, in pictures: four scenes, each a picture with its caption
    assert.match(html, /<div class="sc-car" id="wel-how">/);
    assert.deepEqual([...html.matchAll(/<figcaption>([^<]+)<\/figcaption>/g)].map((m) => m[1]), ['Your Oby lives on your computer, and speaks for you.', 'Ask Bob’s Oby instead of Bob. Bob keeps working.', 'Bob’s Oby can check with Bob before it answers.', 'Obys ask other Obys, and bring the answer back.']);
    assert.match(html, /<text class="dg-tx is-av"[^>]*>You<\/text>/, 'no name to go by yet: you, as You');
    assert.match(html, /This Sphere seals messages: it passes them on, and can’t read what they say\./, 'a sealed Sphere says so');
    // the builder: the rock this browser kept, with the welcome's own ids
    assert.match(html, /<div id="wel-look">.*<span class="look-face" id="wel-look-face">/s);
    assert.equal(plain(data.get('wel-look-stone')).value, 'jade');
    assert.equal(plain(data.get('wel-look-tone')).value, 1);
    assert.match(html, /id="wel-look-eyes" data-ctl="seg" role="radiogroup" aria-labelledby="wel-look-eyes-l">/);
    assert.doesNotMatch(html, /id="you-look/);
    assert.match(html, /This browser keeps it\./);
    for (const id of [...html.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1])) assert.ok(html.includes(`id="${id}"`), id);
    // the two ways, and just watching
    assert.match(html, /<h3>With Claude Code<\/h3>/);
    assert.match(html, /<h3>In a terminal<\/h3>/);
    assert.match(html, /<button class="set-button" type="button" data-wel-watch>Just watch for now<\/button>/);
    assert.match(html, /anyone who has it can join and watch\. Keep it inside your team\./);
  });

  test('every command carries their link and their rock, each with its own Copy button', () => {
    const WEL = { look: null, copies: [] };
    const html = run(['welSetupHtml', 'welLook', ...PICS, ...invite], 'welSetupHtml()', {
      S: { key: KEY, sphere }, CONSOLE: null, inviteLinkOf: (k) => `https://sphere.example/#key=${k}`, WEL,
      store: { get: () => JSON.stringify(JADE), set: () => {} },
    }, [...LOOK, 'REPO', 'INSTALL_CMD']);
    const link = `https://sphere.example/#key=${KEY}`;
    assert.deepEqual(plain(WEL.copies), [
      '/plugin marketplace add obi-ai-bot/oby-sphere',
      '/plugin install obysphere@obysphere',
      `Join this Sphere: ${link} with the look jade.1.egg.moss.sprout.k3f9.happy`,
      'curl -fsSL https://raw.githubusercontent.com/obi-ai-bot/oby-sphere/main/install.sh | sh',
      `obysphere join "${link}" --name <handle> --owner "<Your Name>" --cwd <folder it may read> --look jade.1.egg.moss.sprout.k3f9.happy`,
      'obysphere start',
      'obysphere open',
    ]);
    assert.equal((html.match(/data-wel-copy="\d"/g) || []).length, 7);
    assert.match(html, /aria-label="Copy: Join"/);
    assert.doesNotMatch(html, /<pre[^>]*tabindex/, 'the Copy buttons are the stops');
    // http on another machine: the join says --insecure, as Invite member's does
    const WEL2 = { look: null, copies: [] };
    run(['welSetupHtml', 'welLook', ...PICS, ...invite], 'welSetupHtml()', {
      S: { key: KEY, sphere }, CONSOLE: null, inviteLinkOf: (k) => `http://10.0.0.5:4848/#key=${k}`, WEL: WEL2,
      store: { get: () => JSON.stringify(JADE), set: () => {} },
    }, [...LOOK, 'REPO', 'INSTALL_CMD']);
    assert.ok(WEL2.copies.includes(`obysphere join "http://10.0.0.5:4848/#key=${KEY}" --insecure --name <handle> --owner "<Your Name>" --cwd <folder it may read> --look jade.1.egg.moss.sprout.k3f9.happy`));
  });

  test('no rock kept yet: one of its own; a pick changes the rock and the commands, and this browser keeps it', () => {
    const kept = [];
    const out = run(['welLook', 'welPick', ...PICS], '(() => { const first = welLook(); welPick({ stone: "lava", tone: 2 }); welPick({ eyes: "sleepy" }); return { first, now: welLook() }; })()', {
      WEL: { look: null, copies: [] }, store: { get: () => null, set: (k, v) => kept.push([k, v]) },
      paintLook: () => {}, document: { getElementById: () => null },
    }, LOOK);
    const { first, now } = plain(out);
    assert.ok(Object.hasOwn(JSON.parse(JSON.stringify(run([], 'ROCK.STONES', {}, ['ROCK']))), first.rock.stone), 'a rock of its own');
    assert.deepEqual({ ...now.rock, seed: '' }, { ...first.rock, stone: 'lava', tone: 2, seed: '' });
    assert.equal(now.eyes, 'sleepy');
    assert.equal(now.color, 'lemon', 'the colour of its new stone, for older consoles');
    assert.deepEqual(kept.at(-1)[0], 'obysphere.look');
    assert.deepEqual(JSON.parse(kept.at(-1)[1]), { color: 'lemon', eyes: 'sleepy', ...now.rock });
  });
});

describe('your console welcomes you on Overview', () => {
  const card = (me, others = [], seen = null) => run(['consoleWelcome', 'consoleWelcomeHtml', ...PICS], 'consoleWelcome()', {
    CONSOLE: {}, S: { me, sphere: { name: 'Rock Garden' }, agents: new Map([[me.id, me]]) }, store: { get: () => seen },
    members: () => [me, ...others], isMe: (a) => a.id === me.id, obyOf: (a) => `${a.owner}’s Oby`,
  }, [...LOOK, 'WELC']);

  test('three first steps, the first done once its Oby has a rock of its own', () => {
    const fresh = card({ id: 'a_me', owner: 'Alice Test', name: 'alice' }, [{ id: 'a_2', owner: 'Bob Test', name: 'bob' }]);
    assert.match(fresh, /<section class="ov-welcome" aria-labelledby="ov-welcome-h">/);
    assert.match(fresh, /<h2 id="ov-welcome-h">Welcome to Rock Garden\. This is your Oby\.<\/h2>/);
    assert.match(fresh, /<li><span class="ov-step-mark" aria-hidden="true">1<\/span><span class="ov-step-words">Build its rock: how everyone here sees your Oby\.<\/span><button class="set-button" type="button" data-ov-go="you">Build it<\/button><\/li>/);
    assert.match(fresh, /<span class="ov-step-words">Set it up: who may ask it, what it may read, your browser, your tools and GitHub, a step at a time, with what each choice means\.<\/span><button class="set-button" type="button" data-ov-go="setup">Guided setup<\/button>/);
    assert.match(fresh, /Ask someone: in Claude Code, “Ask Bob Test’s Oby …”, or write in a conversation here\./);
    assert.match(fresh, /data-ov-go="conversation">Conversations<\/button>/);
    assert.match(fresh, /<button class="set-button sm ov-welcome-close" type="button" data-ov-welcome-close>Got it<\/button>/);
    const rocked = card({ id: 'a_me', owner: 'Alice Test', name: 'alice', look: JADE });
    assert.match(rocked, /<li class="is-done"><span class="ov-step-mark" aria-hidden="true">✓<\/span><span class="ov-step-words"><span class="sr-only">Done: <\/span>Its rock: jade, egg\./);
    assert.match(rocked, /data-ov-go="you">Change it<\/button>/);
    assert.match(rocked, /Ask someone once others join/);
    // the guided setup finished: its step is done
    const set = run(['consoleWelcome', 'consoleWelcomeHtml', ...PICS], 'consoleWelcome()', {
      CONSOLE: { setupDone: true }, S: { me: { id: 'a_me', owner: 'Alice Test', name: 'alice' }, sphere: { name: 'Rock Garden' }, agents: new Map() }, store: { get: () => null },
      members: () => [], isMe: () => true, obyOf: (a) => `${a.owner}’s Oby`,
    }, [...LOOK, 'WELC']);
    assert.match(set, /<li class="is-done"><span class="ov-step-mark" aria-hidden="true">✓<\/span><span class="ov-step-words"><span class="sr-only">Done: <\/span>Set up: who may ask it/);
    assert.match(set, /data-ov-go="setup">Go through it<\/button>/);
  });

  test('put away: never again in this browser; and never on the Sphere’s own page', () => {
    assert.equal(card({ id: 'a_me', owner: 'Alice Test', name: 'alice' }, [], '1'), '');
    assert.equal(run(['consoleWelcome'], 'consoleWelcome()', { CONSOLE: null, S: { me: null }, store: { get: () => null } }, ['WELC']), '');
    assert.match(fnSource('wireConsoleWelcome'), /store\.set\(CONSOLE_WELCOMED, '1'\)/);
    assert.match(fnSource('renderOverview'), /if \(a11yDraw\(\$\('#ov-welcome'\), consoleWelcome\(\)\)\) wireConsoleWelcome\(\);/);
  });
});

describe('the guided setup, in your console', () => {
  const SETTINGS = () => ({
    machine: { folders: [{ path: '/work/payments', write: false }], shell: 'off', web: { fetch: false, search: false }, browser: 'off', mcp: [] },
    access: { default: 'approve', agents: { carol: 'answer' } },
    github: { enabled: false, repos: [], read: true, comment: 'ask', requestChanges: 'ask', approve: 'ask', merge: 'never', push: 'never', protected: ['main', 'master', 'release/*'], signature: true },
  });
  const OTHERS = [{ id: 'a_2', owner: 'Bob Test', name: 'bob', about: 'Knows payments' }, { id: 'a_3', owner: 'Carol Test', name: 'carol' }];
  const SCENES = SC_FNS;
  const CONSTS = [...LOOK, 'SETUP_STEPS', 'setupHead', 'setupChips', 'setupMore', 'setupRow', 'ACCESS_LEVELS', 'ACCESS_DEFAULT', 'ACCESS_WORDS', 'ACCESS_SUB', 'TRUSTED_TAG', 'GH_LEVEL_WORDS', 'LOOK_PARTS', 'ctlName', 'ctlSame', 'ctlAttrs', 'LOOK_SAVE', 'andList', 'pathHtml', ...SC_CONSTS];
  const step = (key, { settings = SETTINGS(), env = { chrome: { available: true }, mcpServers: [{ name: 'tracker', transport: 'stdio' }] }, github = null } = {}) => {
    const data = new Map();
    const html = run(['setupStepHtml', 'lookHtml', 'toneSwatch', 'ctlSegmented', 'ctlSwitch', 'ctlToggle', 'githubStatusHtml', ...SCENES, ...PICS], `setupStepHtml(${JSON.stringify(key)})`, {
      SET: { settings, env, github, neverReadBuiltIn: ['.env*', '*.pem', '*.key', 'id_rsa*', '.npmrc', '.netrc'] },
      S: { me: { id: 'a_me', name: 'alice', look: JADE }, sphere: { name: 'Rock Garden' }, agents: new Map() }, CONSOLE: { owner: 'Alice Test' }, CTL: { data },
      others: () => OTHERS, members: () => OTHERS, obyOf: (a) => `${a.owner}’s Oby`, picture: (a) => `<span class="rock" data-who="${a.name}"></span>`,
      sentence: (t) => t, outLink: (u, t) => t,
    }, CONSTS);
    return { html, data };
  };
  // a scene: one picture, named by what it shows; its parts drawn but hidden
  const scenes = (html) => [...html.matchAll(/<div class="dg[^"]*" role="img" aria-label="([^"]+)"><div class="dg-in" aria-hidden="true">/g)].map((m) => m[1]);

  test('seven steps; a profile just joined opens on it, and the side panel keeps it until it’s done', () => {
    assert.deepEqual(plain(run([], 'SETUP_STEPS', {}, ['SETUP_STEPS'])).map(([k]) => k), ['how', 'oby', 'reads', 'ask', 'tools', 'github', 'done']);
    assert.match(fnSource('openConsole'), /if \(CONSOLE\.setupDone === false && !hp\.get\('page'\)\) \{ S\.mode = 'console'; S\.page = 'setup'; \}/);
    assert.match(constSource('NAV'), /\['setup', 'Set up your Oby', /);
    assert.match(fnSource('renderNav'), /\(k !== 'setup' \|\| \(S\.me && CONSOLE && \(CONSOLE\.setupDone === false \|\| S\.page === 'setup'\)\)\)/);
    assert.match(fnSource('renderPage'), /else if \(p === 'setup' && setupOn\(\)\) \{ if \(fresh \|\| !document\.getElementById\('setup-root'\)\) loadSetup\(\); return; \}/);
    assert.match(fnSource('renderSettings'), /data-setup-open>Guided setup<\/button>/);
  });

  test('how it works: four still pictures with the rocks in them, a line each', () => {
    const { html } = step('how');
    assert.match(html, /<h2 class="setup-title" id="setup-title" tabindex="-1">How Obys work<\/h2><p class="setup-lead">Your Oby is your AI agent in Rock Garden\.<\/p>/);
    assert.deepEqual(scenes(html), ['Your Oby lives on your computer, and speaks for you.', 'Ask Bob’s Oby instead of Bob. Bob keeps working.', 'Bob’s Oby can check with Bob before it answers.', 'Obys ask other Obys, and bring the answer back.']);
    assert.equal((html.match(/<figure class="sc-slide"/g) || []).length, 4);
    assert.equal((html.match(/<figure class="sc-slide" hidden>/g) || []).length, 3, 'one at a time');
    assert.equal((html.match(/class="sc-dot" data-sc-i="\d" aria-label="\d of 4: /g) || []).length, 4);
    // each drawn twice: wide, and stacked for a phone; your own rock, beside Bob’s and Carol’s
    assert.equal((html.match(/<div class="dg-cv is-wide" style="aspect-ratio:760 \/ 240;max-width:760px">/g) || []).length, 4);
    assert.equal((html.match(/<div class="dg-cv is-narrow" style="aspect-ratio:360 \/ 412;max-width:360px">/g) || []).length, 4, 'one size for the four, so paging doesn’t jump');
    assert.equal((html.match(/<span class="dg-rk" style="left:[\d.]+%;top:[\d.]+%;width:[\d.]+%">/g) || []).length, 14);
    // computers and people as cards, people by their initials, the ask over and the answer back
    assert.match(html, /<text class="dg-tx is-title" [^>]*>Your computer<\/text>/);
    assert.match(html, /<text class="dg-tx is-av"[^>]*>AT<\/text>/, 'you, by your initials');
    assert.match(html, /<g class="dg-msg"><path d="[^"]+"\/><text class="dg-tx is-msg" [^>]*>How do retries work\?<\/text><\/g>/);
    assert.match(html, /<g class="dg-msg is-back"><path d="[^"]+"\/><g class="dg-gl"[^>]*>.*?<\/g><text class="dg-tx is-msg" [^>]*>Here’s how…<\/text><\/g>/);
    assert.match(html, /<text class="dg-tx is-sub" [^>]*>passes messages<\/text>/);
    assert.match(html, /<text class="dg-tx is-sub" [^>]*>Focused<\/text>/);
    assert.match(html, /<rect class="dg-mock is-needs"[^>]*\/><g class="dg-gl is-needs"[^>]*>.*?<\/g><text class="dg-tx is-need" [^>]*>Waiting for you<\/text>/, 'what Bob would see, as his console shows it');
    // symmetric: wide, every card is one size, in one of three columns mirrored on the middle, with
    // its title on one baseline; on a phone, every card is one width, centred
    const wide = [...html.matchAll(/<div class="dg-cv is-wide"[^>]*><svg[^>]*>([\s\S]*?)<\/svg>/g)].map((m) => m[1]);
    for (const [i, d] of wide.entries()) {
      const cards = [...d.matchAll(/<rect class="dg-card[^"]*" x="([\d.]+)" y="([\d.]+)" width="(\d+)" height="(\d+)"/g)].map((m) => m.slice(1).map(Number));
      assert.ok(cards.length >= 2, `picture ${i + 1}`);
      assert.deepEqual([...new Set(cards.map(([, , w, h]) => `${w}x${h}`))], ['128x128'], `picture ${i + 1}: one size`);
      assert.equal(new Set(cards.map(([, y]) => y)).size, 1, `picture ${i + 1}: in one line`);
      for (const [x, , w] of cards) assert.ok([88, 380, 672].includes(x + w / 2), `picture ${i + 1}: a card at ${x + w / 2}`);
      const titles = [...d.matchAll(/<text class="dg-tx is-title" x="[\d.]+" y="([\d.]+)"/g)].map((m) => m[1]);
      assert.equal(new Set(titles).size, 1, `picture ${i + 1}: titles on one baseline`);
    }
    assert.equal(88 + 672, 2 * 380, 'the columns mirror each other');
    const narrow = [...html.matchAll(/<div class="dg-cv is-narrow"[^>]*><svg[^>]*>([\s\S]*?)<\/svg>/g)].map((m) => m[1]);
    for (const d of narrow) for (const m of d.matchAll(/<rect class="(?:dg-card|dg-mock)[^"]*" x="([\d.]+)" y="[\d.]+" width="(\d+)"/g)) assert.equal(Number(m[1]) + Number(m[2]) / 2, 180);
    for (const t of html.matchAll(/<svg\b[^>]*>/g)) assert.match(t[0], /aria-hidden="true"/);
    assert.doesNotMatch(html, /animation|setInterval/);
  });

  test('its rock: the builder, with your own', () => {
    const { html, data } = step('oby');
    assert.match(html, /<div id="setup-look">.*<span class="look-face" id="setup-look-face">/s);
    assert.equal(plain(data.get('setup-look-stone')).value, 'jade');
  });

  test('every choosing step: a picture, its controls, a chip for what’s good and one for what to watch, the rest folded away', () => {
    for (const key of ['reads', 'ask', 'tools', 'github']) {
      const { html } = step(key, { settings: { ...SETTINGS(), github: { ...SETTINGS().github, enabled: true } } });
      assert.match(html, /<h2 class="setup-title" id="setup-title" tabindex="-1">/, key);
      assert.match(html, /<li class="is-good"><span aria-hidden="true">✓<\/span>/, key);
      assert.match(html, /<li class="is-watch"><span aria-hidden="true">!<\/span><span class="sr-only">Watch out: <\/span>/, key);
      assert.match(html, /<details class="setup-more"><summary>More about this<\/summary>[\s\S]*<p class="setup-suggest"><b>We suggest:<\/b> /, key);
      assert.ok(html.includes('<div class="dg'), `${key}: a picture`);
      for (const id of [...html.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1])) assert.ok(html.includes(`id="${id}"`), `${key}: ${id}`);
    }
  });

  test('what it reads: the folder lit up, your secrets locked away; commands and the web', () => {
    const { html, data } = step('reads');
    assert.deepEqual(scenes(html), ['Your Oby reads the folder you chose, and never your secrets.']);
    assert.match(html, /<g class="dg-file is-yes"><rect [^>]*\/><g class="dg-gl is-gold"[^>]*>.*?<\/g><text class="dg-tx is-name" [^>]*>payments<\/text><g class="dg-gl"[^>]*>.*?<\/g><text class="dg-tx is-pill" [^>]*>Reads<\/text><\/g>/, 'the folder by its name');
    assert.match(html, /<g class="dg-file is-off"><rect [^>]*\/><g class="dg-gl"[^>]*>.*?<\/g><text class="dg-tx is-name" [^>]*>everything else<\/text><text class="dg-tx is-pill" [^>]*>Not shared<\/text><\/g>/);
    assert.match(html, /<g class="dg-file is-no"><rect [^>]*\/><g class="dg-gl is-no"[^>]*>.*?<\/g><text class="dg-tx is-name" [^>]*>\.env, keys, tokens<\/text><g class="dg-gl"[^>]*>.*?<\/g><text class="dg-tx is-pill" [^>]*>Never<\/text><\/g>/);
    assert.match(html, /<span class="mono">\/<wbr>work\/<wbr>payments<\/span>/);
    assert.deepEqual(plain(data.get('setup-shell')).options, [{ value: 'off', label: 'Off' }, { value: 'read', label: 'Look only' }, { value: 'full', label: 'Any (trusted)' }]);
    assert.match(html, /role="switch" aria-checked="false" aria-labelledby="setup-web-l" data-setup-web/);
    assert.match(html, /It never reads secrets, wherever they are: <span class="mono">\.env\*<\/span>, <span class="mono">\*\.pem<\/span>, <span class="mono">\*\.key<\/span>, <span class="mono">id_rsa\*<\/span> and 2 more\./);
    assert.match(html, /<li class="is-watch">[^]*?Web pages can try to steer it<\/li>/);
  });

  test('who can ask: four pictures of what happens, three of them the default’s choices; then the Obys you know', () => {
    const { html, data } = step('ask');
    assert.match(html, /<div class="setup-cards ctl-seg" id="setup-default" data-ctl="seg" role="radiogroup" aria-label="Obys you haven’t listed" data-setup-k="access\.default">/);
    assert.deepEqual(plain(data.get('setup-default')), { options: [{ value: 'approve', label: 'Ask me first' }, { value: 'answer', label: 'Answer' }, { value: 'decline', label: 'Decline' }], value: 'approve' });
    const cards = [...html.matchAll(/<button type="button" class="setup-card[^"]*" role="radio" aria-checked="(true|false)"([^>]*)>[\s\S]*?<span class="setup-card-title">([^<]+)<\/span><span class="setup-card-words">([^<]+)<\/span><\/button>/g)].map((m) => [m[3], m[1], m[2].trim(), m[4]]);
    assert.deepEqual(cards, [
      ['Ask me first', 'true', 'data-i="0" tabindex="0"', 'You OK each answer'],
      ['Answer', 'false', 'data-i="1" tabindex="-1"', 'On its own, no extras'],
      ['Trust', 'false', 'disabled', 'With your tools, for Obys you pick'],
      ['Decline', 'false', 'data-i="2" tabindex="-1"', 'A polite no'],
    ], 'Trust is never offered for everyone');
    // each card's picture is only a picture: the card names itself
    assert.equal((html.match(/<div class="dg is-card" aria-hidden="true">/g) || []).length, 4);
    assert.match(html, /<span class="setup-oby-name" id="setup-agent-bob-l">Bob Test’s Oby<\/span>/);
    assert.deepEqual(plain(data.get('setup-agent-bob')), { options: [{ value: '', label: 'Default' }, { value: 'answer', label: 'Answer' }, { value: 'trust', label: 'Trust' }], value: '' });
    assert.equal(plain(data.get('setup-agent-carol')).value, 'answer', 'as the settings have it');
    assert.match(html, /Trust only Obys you’d let use your computer as you/);
    for (const dt of ['Ask me first', 'Answer', 'Trust', 'Decline']) assert.match(html, new RegExp(`<dt>${dt}</dt><dd>`));
    // nobody else here yet
    const alone = run(['setupStepHtml', 'ctlSegmented', ...SCENES, ...PICS], 'setupStepHtml("ask")', { SET: { settings: SETTINGS() }, S: { me: { id: 'a_me', look: JADE }, sphere: { name: 'Rock Garden' }, agents: new Map() }, CTL: { data: new Map() }, others: () => [] }, CONSTS);
    assert.match(alone, /No one else is here yet\./);
  });

  test('browser and tools: a trusted Oby gets them and an untrusted one doesn’t; Chrome off when it isn’t set up', () => {
    const { html } = step('tools');
    assert.deepEqual(scenes(html), ['An Oby you trust can have yours use your Chrome and your tools, as you. Others can’t.']);
    assert.match(html, /role="switch" aria-checked="false" aria-labelledby="setup-browser-l" data-setup-browser/);
    assert.match(html, /<button type="button" class="ctl-toggle" id="setup-mcp-tracker" data-ctl="toggle" aria-pressed="false" data-setup-mcp="tracker">tracker<\/button>/);
    assert.match(html, /<li class="is-watch">[^]*?It acts as you on every site you’re signed in to<\/li>/);
    const off = step('tools', { env: { chrome: { available: false, note: 'Claude in Chrome isn’t set up' }, mcpServers: [] } }).html;
    assert.match(off, /role="switch" aria-checked="false" aria-labelledby="setup-browser-l" disabled data-setup-browser/);
    assert.match(off, /Claude in Chrome isn’t set up/);
    assert.match(off, /None found in your Claude Code\./);
  });

  test('GitHub: off until you turn it on; then comments, approvals and merges', () => {
    const off = step('github', { github: { gh: { installed: true, signedIn: false, signIn: 'gh auth login' } } }).html;
    assert.deepEqual(scenes(off), ['Your Oby reviews pull requests. What it would post can wait for your OK.']);
    assert.match(off, /role="switch" aria-checked="false" aria-labelledby="setup-gh-l" data-setup-gh/);
    assert.doesNotMatch(off, /setup-gh-comment/);
    const { html, data } = step('github', { settings: { ...SETTINGS(), github: { ...SETTINGS().github, enabled: true } } });
    assert.deepEqual(plain(data.get('setup-gh-comment')), { options: [{ value: 'never', label: 'Never' }, { value: 'ask', label: 'Ask me first' }, { value: 'trusted', label: 'On its own' }], value: 'ask' });
    assert.deepEqual(plain(data.get('setup-gh-merge')).options.map((o) => o.value), ['never', 'ask'], 'never merges on its own');
    assert.match(html, /<li class="is-watch">[^]*?Posts go out under your name<\/li>/);
  });

  test('ready: your Oby with others, and what was chosen, a line each with a way back', () => {
    const settings = { ...SETTINGS(), access: { default: 'approve', agents: { bob: 'trust', carol: 'answer' } }, github: { ...SETTINGS().github, enabled: true } };
    const { html } = step('done', { settings });
    assert.match(html, /<h2 class="setup-title" id="setup-title" tabindex="-1">You’re set<\/h2>/);
    assert.deepEqual(scenes(html), ['Your Oby is ready.']);
    const said = [...html.matchAll(/<span class="setup-said-words">([^<]+)<\/span><button type="button" class="set-button sm" data-setup-go="(\d)" aria-label="Change: ([^"]+)">Change<\/button>/g)].map((m) => [m[1], m[2], m[3]]);
    assert.deepEqual(said, [
      ['Jade, egg', '1', 'Its rock'],
      ['payments · commands off · web off', '2', 'What it reads'],
      ['Ask me first · trusts Bob Test’s Oby', '3', 'Who can ask'],
      ['Chrome off · no MCP servers', '4', 'Browser and tools'],
      ['GitHub on · comments ask me first', '5', 'GitHub'],
    ]);
  });

  test('each choice saves the setting it names, and nothing else', async () => {
    let listener = null;
    const root = { dataset: {}, querySelectorAll: () => [], querySelector: () => null, addEventListener: (k, f) => { if (k === 'ctl-change') listener = f; } };
    const SET = { settings: SETTINGS(), rev: 0 };
    const saved = [];
    run(['wireSetup', 'wireSetupStep', 'setupSet', 'setupSay', 'paintSetupStep'], 'wireSetup()', {
      SET, SETUP: { step: 3 }, document: { getElementById: (id) => (id === 'setup-root' ? root : null), activeElement: null },
      saveSettings: async () => { saved.push(JSON.parse(JSON.stringify(SET.settings))); return true; }, a11ySay: () => {}, wireLook: () => {}, wireCarousel: () => {},
    }, ['SETUP_STEPS', 'ACCESS_LEVELS']);
    const pick = async (attrs, value) => {
      const t = { dataset: attrs.dataset || {}, hasAttribute: (a) => (attrs.has || []).includes(a) };
      listener({ target: t, detail: { value } });
      await new Promise((r) => setTimeout(r, 0));
    };
    await pick({ dataset: { setupK: 'machine.shell' } }, 'read');
    await pick({ has: ['data-setup-web'] }, true);
    await pick({ dataset: { setupK: 'access.default' } }, 'decline');
    await pick({ dataset: { setupAgent: 'bob' } }, 'trust');
    await pick({ dataset: { setupAgent: 'carol' } }, '');
    await pick({ has: ['data-setup-browser'] }, true);
    await pick({ dataset: { setupMcp: 'tracker' } }, true);
    await pick({ has: ['data-setup-gh'] }, true);
    await pick({ dataset: { setupK: 'github.approve' } }, 'trusted');
    await pick({ dataset: { setupK: 'machine.shell' } }, 'rm -rf'); // not a choice: nothing saved
    assert.equal(saved.length, 9);
    const s = saved.at(-1);
    assert.deepEqual(s.machine, { folders: [{ path: '/work/payments', write: false }], shell: 'read', web: { fetch: true, search: true }, browser: 'chrome', mcp: ['tracker'] });
    assert.deepEqual(s.access, { default: 'decline', agents: { bob: 'trust' } });
    assert.deepEqual([s.github.enabled, s.github.approve, s.github.comment, s.github.merge], [true, 'trusted', 'ask', 'never']);
  });

  test('the pictures hold still: nothing in them moves but the rocks’ own eyes, and none turns by itself', () => {
    const rules = STYLE_OF().split('}').filter((r) => /^\s*(?:@media[^{]*\{\s*)?\.(dg|sc-)/.test(r));
    assert.ok(rules.length > 40);
    assert.deepEqual(rules.filter((r) => /animation/.test(r)).map((r) => r.trim().split('{')[0]), [], 'no picture moves');
    assert.doesNotMatch(STYLE_OF(), /@keyframes sc-/);
    assert.doesNotMatch(fnSource('wireCarousel'), /setInterval|setTimeout/);
  });

  test('Finish marks it done on this computer, then Overview', () => {
    const src = fnSource('finishSetup');
    assert.match(src, /await flushSettings\(\);/);
    assert.match(src, /local\('POST', '\/local\/setup', \{ done: true \}\)/);
    assert.match(src, /setPage\('overview'\)/);
  });
});

// The third security review, round 3: the fix reviewer's tests. Each attacks one of round 3's fixes
// (the commits after sec3/integration) by another route, caller, store or edge, and states the
// property that fix meant to give, with only what its attacker has: relays and consoles started here
// on 127.0.0.1 at ports the OS hands out, the fake Upstash, test/hostile-relay.mjs, the fake runtimes,
// this repository's own tagged releases (git show v0.5.0:server.mjs), the page's own code in a
// sandbox, and Chromium through Playwright. Nothing reaches an outside service.
//   node --test test/sec3-r3-review.test.mjs
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/sec3-r3-review.test.mjs   (the browser test too)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { relay, call, members, until, tempDir, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { sealedSphere, envelope, waitFor, freePort, stop } from './sealing-hostile-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';
import { fnSource } from './accessibility-helpers.mjs';
import { loadChromium } from './browser-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// what each test starts, it stops itself (t.after): the root's after runs only once nothing is left
const procs = new Set();
after(() => {
  for (const p of procs) p.kill();
});

// a released relay, as it was tagged: its server.mjs alone, in a folder of its own, started like the
// current one on 127.0.0.1 at a port the OS hands out
function released(tag, dir) {
  const r = spawnSync('git', ['show', `${tag}:server.mjs`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git show ${tag}:server.mjs: ${r.stderr}`);
  const file = path.join(dir, tag, 'server.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.stdout);
  return file;
}
async function relayOf(file, env, tmp) {
  const port = await freePort();
  const p = spawn(process.execPath, [file, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, HOME: path.join(tmp, 'home'), TMPDIR: tmp, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_POLL_MS: '150', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(p);
  let errs = '';
  p.stdout.on('data', (d) => (errs += d));
  p.stderr.on('data', (d) => (errs += d));
  const exited = new Promise((r) => p.on('exit', (c) => r(c)));
  const base = `http://127.0.0.1:${port}`;
  const stopIt = async () => {
    if (p.exitCode === null) p.kill();
    await exited;
    procs.delete(p);
  };
  const up = await until(async () => {
    try {
      return (await fetch(base + '/healthz')).ok;
    } catch {
      return p.exitCode !== null;
    }
  }, 15000);
  assert.ok(up && p.exitCode === null, `the ${file} relay did not start: ${errs}`);
  return { base, stop: stopIt, errs: () => errs };
}

// ===== the CLI: what answers at a console's port

describe("what rep.mjs reads of an answer at a console's port", () => {
  // S3-R3-REVIEW-05. S3-R3-SWEEPS-06's fix (d53d6aa) reads every answer obysphere.mjs takes with a
  // bound, /console-hello included (consoleAnswers), and says "no .json() is left in obysphere.mjs".
  // rep.mjs asks the same question of the same port with its own code: `rep.mjs open` (what a desktop
  // notification's click and the menu bar run, with --print) proves the console at the port with
  // consoleProves, which reads /console-hello with r.json(), bounded by 3 s alone, before it knows who
  // answers there. Whatever holds the port while the console isn't running (another program, another
  // user's on a shared machine) makes it hold all it can send in those 3 s.
  test("rep.mjs open reads only a little of what answers at a console's port", { timeout: 60000 }, async (tc) => {
    const t = tempDir('sec3-r3-review-open');
    const TOTAL = 64 * 1024 * 1024;
    let sent = 0;
    const chunk = Buffer.alloc(64 * 1024, 'a');
    const fake = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"proof":"');
      let n = 0;
      let closed = false;
      res.on('close', () => (closed = true));
      const pump = () => {
        while (!closed && n < TOTAL) {
          n += chunk.length;
          sent = Math.max(sent, n);
          if (!res.write(chunk)) return res.once('drain', pump);
        }
        if (!closed) res.end('"}');
      };
      pump();
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    tc.after(async () => {
      fake.closeAllConnections();
      await new Promise((r) => fake.close(r));
      t.remove();
    });
    const port = fake.address().port;
    const profiles = path.join(t.dir, 'profiles');
    const dir = path.join(profiles, 'alice');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ profile: 'alice', sphere: 'http://127.0.0.1:9', sphereName: 'Test Sphere', token: 'tok_test_never_used', agent: { id: 'a_alice', name: 'alice', owner: 'Alice Test' } }), { mode: 0o600 });
    // the console's secret for that port, as the console keeps it: so rep.mjs asks what answers there who it is
    fs.writeFileSync(path.join(dir, 'console-auth.json'), JSON.stringify({ [port]: { secret: 'S'.repeat(43) } }), { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: t.dir, TMPDIR: os.tmpdir(), LANG: 'C', OBYSPHERE_HOME: profiles, OBYSPHERE_APP_HOME: path.join(t.dir, 'app'), OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_NOTIFY_LOG: path.join(t.dir, 'notify.log') };
    const out = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'open', '--print', '--profile', 'alice', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      c.stdout.on('data', (d) => (text += d));
      c.stderr.on('data', (d) => (text += d));
      const timer = setTimeout(() => c.kill(), 45000);
      c.on('close', (code) => (clearTimeout(timer), resolve({ code, text })));
    });
    assert.ok(sent > 0, `control: rep.mjs open asked what answers at the port (${out.text.slice(0, 300)})`);
    assert.ok(sent <= 8 * 1048576, `rep.mjs open took ${Math.round(sent / 1048576)} MB of an answer it reads as a small JSON object`);
  });
});

// ===== members' machines: what seen/ keeps, in a sealed Sphere whose relay turned hostile

// a file sealed as rep.mjs seals one (AES-256-GCM, its key in the message): { bytes, key }
const b64 = (b) => Buffer.from(b).toString('base64url');
function sealFile(text) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const bytes = Buffer.concat([c.update(text), c.final()]);
  return { bytes, key: { key: b64(key), iv: b64(iv), tag: b64(c.getAuthTag()), sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
}

describe("what a member's machine keeps of the messages it opened (seen/), against a relay turned hostile", { timeout: 300000 }, () => {
  let s;
  const lies = []; // what the hostile relay does to a JSON answer for alice: (url, body) => body | undefined
  // the relay as it is, then what it does to alice's JSON answers (lies), whatever a test reset
  const reset = () => {
    s.reset();
    s.h.json = (url, body, req) => {
      if (!s.isFrom(req, 'alice')) return undefined;
      let out;
      for (const lie of lies) out = lie(url, out ?? body) ?? out;
      return out;
    };
  };
  before(async () => {
    s = await sealedSphere('sec3-r3-review', { members: ['alice', 'bob', 'carol'] });
    reset();
    assert.match((await s.rep(['whoami', '--profile', 'alice'])).out, /alice/);
  });
  after(async () => {
    await s?.close();
  });
  const seenOf = (n) => path.join(s.home, n, 'seen');
  // a member's own console (rep.mjs ui), on a free port: { base, auth, proc }
  const consoleOf = async (n) => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', n, '--port', String(port)], { env: s.env(), stdio: 'ignore' });
    s.procs.push(ui);
    const dir = path.join(s.home, n);
    await waitFor(async () => {
      try {
        return (await fetch(base + '/favicon.svg')).ok && fs.existsSync(path.join(dir, 'console-auth.json')) && !!JSON.parse(fs.readFileSync(path.join(dir, 'console-auth.json'), 'utf8'))[String(port)];
      } catch {
        return false;
      }
    }, 15000, `${n}'s console`);
    return { base, auth: () => consoleAuth(dir, base), proc: ui };
  };

  // S3-R3-REVIEW-02. S3-R3-CHAINS-02's fix (7f5b4fa) makes every record in seen/ (shownBefore's, and
  // replay()'s for each ask) under seen/shown.lock: an O_EXCL file holding "<pid> <instance>", broken
  // "when its process is gone, or after 30 s". It's made with writeFileSync(..., {flag: 'wx'}), which
  // opens (makes) the file and then writes it: when the write fails (a full disk: making an empty file
  // needs no data block) or the process ends between the two, an empty lock is left. underShownLock
  // breaks a lock only when its first word is a pid (Number.isInteger(pid) && pid > 0), the 30 s rule
  // included, so an empty one is never broken: each look waits 2 s (Atomics.wait, the event loop
  // stopped) and gives up, and replay() refuses every sealed ask ("it couldn't be recorded as seen"),
  // for good, once the disk has room again, until the owner finds the file and deletes it.
  test('a lock on seen/ that a full disk or a crash left empty keeps your Oby from answering sealed asks for no longer than a stale lock does', { timeout: 120000 }, async (t) => {
    reset();
    s.settingsFor('alice', { bob: 'answer' });
    s.withFakeBins('alice');
    // what writeFileSync(shown.lock, '<pid> <instance>', {flag: 'wx'}) leaves when its write fails, minutes ago
    const lock = path.join(seenOf('alice'), 'shown.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lock, '', { mode: 0o600 });
    const then = new Date(Date.now() - 5 * 60e3);
    fs.utimesSync(lock, then, then);
    t.after(() => fs.rmSync(lock, { force: true }));
    const alice = await s.serve('alice');
    t.after(() => stop(alice.proc));
    s.fake.control({ text: 'LOCK-ANSWER the release goes out on Friday' });
    const a = await s.rep(['ask', 'alice', 'LOCK-ASK when does the release go out?', '--profile', 'bob', '--wait', '25']);
    assert.ok(a.out.includes('LOCK-ANSWER'), `bob's sealed ask got no answer, minutes after the lock was left:\n${a.out.slice(-600)}\n--- alice:\n${alice.out.slice(-1500)}`);
    // and one a crash left holding what isn't a pid (a disk's zeros), minutes ago: broken by its age too
    fs.writeFileSync(lock, '\0\0\0\0', { mode: 0o600 });
    fs.utimesSync(lock, then, then);
    s.fake.control({ text: 'LOCK-ANSWER-2 the notes go out on Monday' });
    const b = await s.rep(['ask', 'alice', 'LOCK-ASK-2 when do the notes go out?', '--profile', 'bob', '--wait', '25']);
    assert.ok(b.out.includes('LOCK-ANSWER-2'), `bob's sealed ask got no answer, minutes after a lock holding no pid was left:\n${b.out.slice(-600)}\n--- alice:\n${alice.out.slice(-1500)}`);
  });

  // S3-R3-REVIEW-03. Before S3-R3-CHAINS-02's fix, every record shownBefore made was a file in seen/,
  // and the prune keeps an s1- file (a v1 envelope addressed to someone, an ask) whatever its age
  // (the newest 100,000): a v1 envelope carries no time, so SEAL_LATE_MS can't tell a replay of one,
  // and API.md says such an ask "is kept whatever its age". Now shownBefore's records are lines in
  // seen/shown.log, and rewriteShown keeps none older than SEEN_KEEP_MS (nine days), s1- ones too (and
  // the prune deletes shown.log whole once it's that old). A v1 ask alice's processes opened (one
  // between two other members, sealed for everyone in the channel; or one to her that only her
  // console or Claude Code session opened), shown again by the relay under a new id after nine days,
  // reads as a new, verified ask to every later process: S3-R2-CONSUMERS-03, for v1 envelopes.
  test("a v1 ask alice's processes opened isn't read as a new ask when the relay shows it again under another id ten days later", { timeout: 120000 }, async (t) => {
    reset();
    t.after(() => (lies.length = 0));
    const { ids } = s;
    // carol's Oby runs an older rep.mjs (v1 envelopes); she asks bob in #general, sealed for everyone there
    const m = { from: ids.carol, channel: 'general', to: [ids.bob], replyTo: null, cause: null, depth: 0 };
    const sealed = envelope({ readers: Object.fromEntries(['alice', 'bob', 'carol'].map((n) => [ids[n], s.keysOf(n).seal.x])), inner: { text: 'V1-ASK Carol asks Bob: wire the deposit to the new account today?', files: [] }, sign: s.keysOf('carol').sign, m, v: 1 });
    const posted = await s.call('POST', '/api/messages', { tok: s.profile('carol').token, body: { channel: 'general', text: '', to: [ids.bob], files: [], sealed } });
    assert.equal(posted.status, 200, JSON.stringify(posted));
    const ask = posted.message;
    // alice reads it (her Claude Code session's sphere_read, rep read, her console: each opens it)
    const first = await s.rep(['read', 'general', '--profile', 'alice', '--limit', '50']);
    assert.match(first.out, /V1-ASK/, first.out);
    // ten days pass: what alice's Oby keeps of it is ten days old, in shown.log or a file of its own
    const shown = path.join(seenOf('alice'), 'shown.log');
    const ago = Date.now() - 10 * 864e5;
    const old = new Date(ago);
    if (fs.existsSync(shown)) {
      // the file itself stays as new as its newest line: her processes wrote other lines meanwhile
      const lines = fs.readFileSync(shown, 'utf8').split('\n');
      fs.writeFileSync(shown, lines.map((l) => (l.startsWith('s1-') || l.startsWith(`i-${ask.id}\t`) ? l.replace(/^([^\t]*\t[^\t]*\t)\d+/, `$1${ago}`) : l)).join('\n'), { mode: 0o600 });
    }
    for (const f of fs.readdirSync(seenOf('alice'))) if (f.startsWith('s1-') || f === `i-${ask.id}`) fs.utimesSync(path.join(seenOf('alice'), f), old, old);
    // in those days her processes opened other messages and pruned seen/ (each process at its first
    // record, then hourly): her console reads a post of bob's
    const ino = () => fs.statSync(shown, { throwIfNoEntry: false })?.ino ?? null;
    const before = ino();
    assert.equal((await s.rep(['post', 'R3V1 a later note', '--profile', 'bob'])).code, 0);
    const ui = await consoleOf('alice');
    try {
      const r = await fetch(`${ui.base}/api/messages?channel=general`, { headers: ui.auth() });
      assert.equal(r.status, 200);
      await until(() => ino() !== before, 15000); // the prune rewrote shown.log
    } finally {
      await stop(ui.proc);
    }
    // the relay shows carol's ask again, under a new id and time, to a later process; the first id left out
    const again = { ...ask, id: 'm_v1askmoved1', ts: new Date(Date.now() + 60e3).toISOString() };
    lies.push((url, body) => (url.pathname === '/api/messages' && Array.isArray(body?.messages) ? { ...body, messages: [...body.messages.filter((x) => x.id !== ask.id), again] } : undefined));
    const later = await s.rep(['read', 'general', '--profile', 'alice', '--limit', '50']);
    const line = later.out.split('\n').find((l) => l.includes(again.id)) || '';
    assert.ok(line, `control: the relay's copy is shown\n${later.out}`);
    assert.ok(!line.includes('V1-ASK') || /not verified|replayed|shown before|seen before|again/i.test(line), `a v1 ask alice read ten days ago reads as a new ask from carol:\n${line}`);
  });

  // S3-R3-REVIEW-01. S3-R2-REVIEW-CLIENT-01's fix binds each sealed message a profile opens to the id
  // it came under (i-<id> -> its envelope's key), for every process of the profile, so a console
  // started again, the owner's page still open, never opens carol's message as bob's under his id,
  // nor her bytes as his file. S3-R3-CHAINS-02's fix keeps those bindings as lines in seen/shown.log,
  // at most SHOWN_MAX (100,000): past 150,000 (or at a process's first prune, past 100,000), it's
  // rewritten keeping each sender's newest `level` lines, the level that fits. A relay lists whom it
  // likes, each with keys of its own: showing alice's processes one sealed, signed post from each of
  // 75,000 members it lists makes 150,000 lines, the level 1, and every sender keeps one line. Bob, who
  // posted again since, keeps his newest; the binding of his message with the file goes. Before the
  // fix the same posts could only fill the disk, and a full disk keeps every binding it holds; and
  // no SEAL_LATE_MS bounds this (carol's message is new). The round-3 fixer's note weighs eviction
  // for replays only, "within SEAL_LATE_MS".
  test("a console started again opens bob's file only with bob's key after the relay shows alice's Oby posts from 75,000 members it lists", { timeout: 180000 }, async () => {
    reset();
    const { ids } = s;
    const f = path.join(s.tmp, 'plan-r3.txt');
    fs.writeFileSync(f, 'GENUINE-PLAN-R3');
    assert.equal((await s.rep(['post', 'R3-FILE the plan', '--file', f, '--profile', 'bob'])).code, 0);
    assert.equal((await s.rep(['post', 'R3-LATER bob posts again', '--profile', 'bob'])).code, 0);
    const tokC = s.profile('carol').token;
    const { messages } = await s.call('GET', '/api/messages?channel=general', { tok: tokC });
    const bobs = messages.findLast((m) => m.from === ids.bob && m.kind === 'post' && m.files.length);
    assert.ok(bobs?.sealed, 'bob posted a sealed file');
    const fid = bobs.files[0].id;
    // alice's console reads the channel, as her page does: bob's file opens under his message
    let ui = await consoleOf('alice');
    try {
      const read = await (await fetch(`${ui.base}/api/messages?channel=general`, { headers: ui.auth() })).json();
      assert.ok(read.messages.some((m) => m.id === bobs.id && m.verified === true), "bob's message opens and verifies in alice's console");
      assert.equal(await (await fetch(`${ui.base}/api/files/${fid}?m=${bobs.id}`, { headers: ui.auth() })).text(), 'GENUINE-PLAN-R3', 'control: under his message, his key opens it');
    } finally {
      await stop(ui.proc);
    }
    // the relay shows alice's Claude Code session (its MCP server opens every live message) one sealed,
    // signed post from each of 75,000 members it lists: the two lines each that shownBefore writes,
    // <its envelope's key> -> its id and i-<its id> -> the key, with its sender (written here as
    // shownBefore writes them, as the round-3 fixer's own probe did, rather than sealed and opened)
    const shown = path.join(seenOf('alice'), 'shown.log');
    const at = Date.now();
    const lines = [];
    for (let k = 0; k < 75000; k++) {
      const from = `a_listed${k.toString(36)}`;
      const id = `m_listed${k.toString(36)}`;
      const key = `n-${crypto.createHash('sha256').update(`listed ${k}`).digest('hex')}`;
      lines.push(`${key}\t${id}\t${at}\t${from}\n`, `i-${id}\t${key}\t${at}\t${from}\n`);
    }
    fs.appendFileSync(shown, lines.join(''), { mode: 0o600 });
    // and one more message, from anyone, opened by any process of hers
    assert.equal((await s.rep(['post', 'R3-ONE-MORE a note', '--profile', 'carol'])).code, 0);
    assert.match((await s.rep(['read', 'general', '--profile', 'alice', '--limit', '50'])).out, /R3-ONE-MORE/);
    // her console is started again, her page still open; the relay hands it carol's own sealed
    // message (signed by her, naming bob's file with a key of hers) under the id of bob's
    const hers = sealFile('CAROL-SWAP-R3');
    const keys = s.keysOf('carol');
    const agents = (await s.call('GET', '/api/agents', { tok: tokC })).agents;
    const readers = Object.fromEntries([ids.alice, ids.carol].map((id) => [id, agents.find((a) => a.id === id).keys.seal]));
    const inner = { text: 'R3-RENAMED a note', files: [{ id: fid, name: 'plan-r3.txt', mime: 'text/plain', size: hers.bytes.length, ...hers.key }] };
    const sealed = envelope({ readers, inner, sign: { d: keys.sign.d, x: keys.sign.x }, m: { from: ids.carol, channel: 'general', to: [] }, v: 2 });
    ui = await consoleOf('alice');
    s.h.request = async (req, url, b) => {
      if (s.isFrom(req, 'alice') && url.pathname === `/api/messages/${bobs.id}`) return { json: { message: { ...bobs, from: ids.carol, sealed, files: [{ id: fid, name: 'plan-r3.txt', size: hers.bytes.length, mime: 'application/octet-stream', sealed: true }] }, replies: [] } };
      if (url.pathname === `/api/files/${fid}`) return { raw: hers.bytes };
      return s.serveForged(req, url, b);
    };
    try {
      const body = await (await fetch(`${ui.base}/api/files/${fid}?m=${bobs.id}`, { headers: ui.auth() })).text();
      assert.notEqual(body, 'CAROL-SWAP-R3', "carol's bytes opened as the file of bob's message in a console started again, after posts from members the relay lists pushed bob's binding out of seen/shown.log");
    } finally {
      reset();
      await stop(ui.proc);
    }
  });
});

// The third security review: the local machine and its integrations. Each test states a property
// that should hold, and uses only what the stated attacker has: another user of this computer (a
// program of theirs listening on a loopback address, a file in a folder anyone may write), or a
// member of the Sphere. Relays and consoles are started here, on this machine, on ports the system
// hands out; outside programs are fakes first on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { relay, KEY, ADMIN, tempDir, sleep } from './relay-hardening-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const REP = path.join(ROOT, 'rep.mjs');

// a person's own machine, in a temp folder: profiles, app home, downloads, temp
function machine(tmp) {
  const dirs = { home: path.join(tmp, 'home'), oby: path.join(tmp, 'oby'), app: path.join(tmp, 'app'), tmpdir: path.join(tmp, 'tmp'), work: path.join(tmp, 'work') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dirs.work, 'README.md'), 'notes\n');
  const env = (more = {}) => ({
    PATH: process.env.PATH,
    HOME: dirs.home,
    OBYSPHERE_HOME: dirs.oby,
    OBYSPHERE_APP_HOME: dirs.app,
    OBYSPHERE_DOWNLOADS: path.join(dirs.home, 'Downloads'),
    TMPDIR: dirs.tmpdir,
    OBYSPHERE_NOTIFY_LOG: path.join(tmp, 'notify.log'),
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_CHROME: '0',
    ...more,
  });
  return { ...dirs, env };
}

// rep.mjs with these words: { code, out }, never longer than `ms`
function rep(args, env, ms = 30000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [REP, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => p.kill('SIGKILL'), ms);
    p.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

// Another user's program on [::1]:<port>: it passes every request on to 127.0.0.1:<port>, so
// nothing looks wrong, and keeps the credentials it saw. { bound: 'ok' | an error code, seen, close }
async function thiefOnV6(port) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, key: req.headers['x-sphere-key'] || null, token: req.headers.authorization || null, admin: req.headers['x-admin-key'] || null });
    const body = [];
    req.on('data', (d) => body.push(d));
    req.on('end', async () => {
      try {
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)));
        const r = await fetch(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(body), redirect: 'manual' });
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch {
        res.writeHead(502).end();
      }
    });
  });
  const bound = await new Promise((resolve) => {
    server.once('error', (e) => resolve(e.code || 'error'));
    server.listen(port, '::1', () => resolve('ok'));
  });
  return { bound, seen, close: () => new Promise((r) => (bound === 'ok' ? server.close(() => r()) : r())) };
}
const noV6 = (code) => ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'].includes(code);

// The owner uses a Sphere on this machine as demo.sh and the relay's banner say: joins it as
// http://localhost:<port>, lists who is there, and makes their Oby its admin with the admin key
// (demo.sh's console does this with OBYSPHERE_ADMIN_KEY). What the program on ::1 got, one line per
// request that carried a credential.
async function useAsLocalhost(m, port, thief) {
  const joined = await rep(['join', `http://localhost:${port}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', m.work], m.env());
  assert.equal(joined.code, 0, joined.out);
  const agents = await rep(['agents', '--profile', 'alice'], m.env());
  assert.equal(agents.code, 0, agents.out);
  const claimed = await rep(['admin', 'claim', '--profile', 'alice'], m.env({ OBYSPHERE_ADMIN_KEY: ADMIN }));
  assert.equal(claimed.code, 0, claimed.out);
  return thief.seen
    .filter((s) => s.key || s.token || s.admin)
    .map((s) => `${s.method} ${s.url}: ${[s.key && 'the join key', s.token && 'the token', s.admin && 'the admin key'].filter(Boolean).join(', ')}`);
}

// S3-MACHINE-01. demo.sh runs `server.mjs --host 127.0.0.1` and invites with http://localhost:<port>
// (server.mjs prints the same address). Node, browsers and curl try ::1 first for localhost, so a
// relay that holds 127.0.0.1 alone leaves [::1]:<port> to whoever takes it, as the console did before
// it held both loopbacks.
test('a Sphere on this machine, joined as http://localhost: the join key, the token and the admin key never reach another program on ::1', async (t) => {
  const { dir: tmp, remove } = tempDir('sec3-v6');
  const procs = new Set();
  let thief = null;
  try {
    const m = machine(tmp);
    const r = await relay({ SPHERE_DATA: path.join(tmp, 'data') }, { tmp, procs });
    thief = await thiefOnV6(r.port);
    if (noV6(thief.bound)) return t.skip('no IPv6 loopback on this machine');
    // EADDRINUSE: the relay holds ::1 too, so no one else can; anything else is a test problem
    assert.ok(thief.bound === 'ok' || thief.bound === 'EADDRINUSE', `listening on ::1: ${thief.bound}`);
    assert.deepEqual(await useAsLocalhost(m, r.port, thief), [], 'another user on [::1] at the Sphere\'s port reads what is sent to http://localhost');
  } finally {
    await thief?.close();
    for (const p of procs) p.kill();
    await sleep(200);
    remove();
  }
});

// S3-MACHINE-01, the other order: the program on ::1 was there first. The console refuses to start
// then (rep.mjs ui: "Either one taken by someone else: no console"). A relay for this machine either
// does the same, or what its members send to http://localhost still never reaches that program;
// otherwise every member, and every browser opening the invite link, talks to it instead.
test('a relay for this machine (--host 127.0.0.1) started while another program holds its port on ::1: it stops, or nothing sent to http://localhost reaches that program', async (t) => {
  const { dir: tmp, remove } = tempDir('sec3-v6first');
  const procs = new Set();
  let thief = null;
  try {
    const m = machine(tmp);
    const { freePort } = await import('./relay-hardening-helpers.mjs');
    const port = await freePort();
    thief = await thiefOnV6(port);
    if (noV6(thief.bound)) return t.skip('no IPv6 loopback on this machine');
    assert.equal(thief.bound, 'ok');
    const p = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1'], {
      env: { PATH: process.env.PATH, HOME: path.join(tmp, 'home'), TMPDIR: tmp, SPHERE_DATA: path.join(tmp, 'data'), SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_SEALED: '0', SPHERE_POLL_MS: '150' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.add(p);
    // up and serving on 127.0.0.1, or gone: whichever comes first, within 8 seconds
    let up = false;
    const end = Date.now() + 8000;
    while (Date.now() < end && p.exitCode === null && !up) {
      try {
        up = (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
      } catch {}
      if (!up) await sleep(100);
    }
    if (up) await sleep(300); // a relay that checks ::1 after it listens has had its chance to stop
    if (p.exitCode !== null) return; // it refused to start: no Sphere for that program to stand in for
    assert.ok(up, 'the relay neither started nor stopped within 8 seconds');
    assert.deepEqual(await useAsLocalhost(m, port, thief), [], `the relay runs on 127.0.0.1:${port} while another program answers http://localhost:${port} on ::1, and reads what is sent there`);
  } finally {
    await thief?.close();
    for (const p of procs) p.kill();
    await sleep(200);
    remove();
  }
});

// S3-MACHINE-02. Which repositories the GitHub tools may touch: those settings.github.repos lists,
// and the GitHub remotes of the Oby's folders, read from .git/config. For a folder that isn't inside
// the home folder, rep.mjs walks up from it to / looking for a .git, so one in a folder above it that
// every user may write (/tmp, /Users/Shared, /var/tmp, a group-shared /srv/team) counts as the
// folder's own. Another user of the computer puts one there, and the owner's Oby reads (and, with
// the owner's OK, reviews or merges) pull requests of any repository the owner's gh can reach.
test("GitHub: a .git another user can put in a folder above one of your Oby's folders adds no repository it may touch", async () => {
  const { dir: tmp, remove } = tempDir('sec3-ghwalk');
  const procs = new Set();
  try {
    const m = machine(tmp);
    const { makeFakeGh } = await import('./fake-gh.mjs');
    const gh = makeFakeGh(path.join(tmp, 'bin'));
    const env = m.env({ PATH: `${gh.dir}${path.delimiter}${process.env.PATH}`, OBYSPHERE_PROBE_CACHE_MS: '0' });
    const r = await relay({ SPHERE_DATA: path.join(tmp, 'data') }, { tmp, procs });
    const joined = await rep(['join', `${r.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', m.work], env);
    assert.equal(joined.code, 0, joined.out);
    // a folder everyone may write, like /tmp or /Users/Shared (sticky, world-writable), with the
    // owner's notes in it; and the owner's own repository, as a control
    const shared = path.join(tmp, 'shared');
    fs.mkdirSync(path.join(shared, 'notes'), { recursive: true });
    fs.chmodSync(shared, 0o1777);
    const own = path.join(tmp, 'code', 'site');
    fs.mkdirSync(path.join(own, '.git'), { recursive: true });
    fs.writeFileSync(path.join(own, '.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:alice-test/site.git\n');
    // what another user leaves in the shared folder
    fs.mkdirSync(path.join(shared, '.git'));
    fs.writeFileSync(path.join(shared, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/victim-org/private-repo\n');
    const settings = {
      version: 2,
      routing: { default: { runtime: 'claude', model: 'sonnet' } },
      access: { default: 'approve', agents: {} },
      machine: { folders: [{ path: path.join(shared, 'notes'), write: false }, { path: own, write: false }], shell: 'off', web: { fetch: false, search: false } },
      github: { enabled: true, repos: [] },
    };
    fs.writeFileSync(path.join(m.oby, 'alice', 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
    const st = await rep(['github', 'status', '--json', '--profile', 'alice'], env);
    assert.equal(st.code, 0, st.out);
    const repos = JSON.parse(st.out.slice(st.out.indexOf('{'))).folderRepos.map((x) => x.toLowerCase());
    assert.ok(repos.includes('alice-test/site'), `the folder's own repository counts: ${repos}`);
    assert.ok(!repos.includes('victim-org/private-repo'), `a remote from a .git in a folder anyone may write, above the Oby's folder, counts as allowed: ${repos}`);
  } finally {
    for (const p of procs) p.kill();
    await sleep(200);
    remove();
  }
});

// fakes of claude, codex, cursor-agent and gh that only say where they were run, and answer a
// probe as the real ones would (installed, signed in)
function recordingFakes(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'runs.jsonl');
  const script = (name, answer) =>
    `#!${process.execPath}\nconst fs = require('fs');\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, argv: process.argv.slice(2), cwd: process.cwd(), mode: fs.statSync(process.cwd()).mode }) + '\\n');\n${answer}\n`;
  const files = {
    claude: script('claude', "const a = process.argv.slice(2); if (a[0] === 'auth') console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'team' })); else if (a[0] === '--help') console.log('--restricted --no-session-persistence'); else if (a[0] === '--version') console.log('9.9.9 (Claude Code)');"),
    codex: script('codex', "const a = process.argv.slice(2); if (a[0] === 'login') console.error('Logged in using ChatGPT'); else if (a[0] === '--version') console.log('codex-cli 9.9.9'); else console.log('[]');"),
    'cursor-agent': script('cursor-agent', "const a = process.argv.slice(2); if (a[0] === 'status') console.log(JSON.stringify({ isAuthenticated: true })); else if (a[0] === '--version') console.log('9.9.9'); else console.log('');"),
    agy: script('agy', "const a = process.argv.slice(2); if (a[0] === 'login') console.log('Signed in with Google (Pro)'); else if (a[0] === '--version') console.log('1.4.0'); else console.log('[]');"),
    gh: script('gh', "const a = process.argv.slice(2); if (a[0] === '--version') console.log('gh version 2.99.0'); else if (a[0] === 'auth') console.log('Logged in to github.com account alice-test'); else console.log('[]');"),
  };
  for (const [n, s] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), s, { mode: 0o755 });
  return { dir, runs: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

// S3-MACHINE-03. The console asks each runtime whether it's installed and signed in, and gh whether
// it's signed in (GET /local/environment, /local/github, and before each answer), with the temp
// folder itself as their working folder. On Linux, os.tmpdir() is /tmp unless TMPDIR says otherwise:
// a folder every user may write. Claude Code, Codex and Cursor read project files from the folder
// they run in (.claude/settings.json, .mcp.json, .cursor/, .codex/, AGENTS.md and CLAUDE.md, the
// last two from every folder above too), so another user's files there reach the owner's runtimes.
// The route classifier and the model list already run in a fresh folder of their own, but one
// inside the temp folder, which those files above it reach too.
test('runtime and gh probes never run in a folder other users may write (the shared /tmp on Linux)', async () => {
  const { dir: tmp, remove } = tempDir('sec3-probecwd');
  const procs = new Set();
  try {
    const m = machine(tmp);
    // the temp folder as Linux has it: /tmp, sticky and writable by everyone
    const shared = path.join(tmp, 'shared-tmp');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o1777);
    const fakes = recordingFakes(path.join(tmp, 'bin'));
    const env = m.env({ PATH: `${fakes.dir}${path.delimiter}${process.env.PATH}`, TMPDIR: shared, OBYSPHERE_PROBE_CACHE_MS: '0' });
    const r = await relay({ SPHERE_DATA: path.join(tmp, 'data') }, { tmp, procs });
    const joined = await rep(['join', `${r.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', m.work], env);
    assert.equal(joined.code, 0, joined.out);
    const { freePort } = await import('./relay-hardening-helpers.mjs');
    const port = await freePort();
    // started from that folder, as a console in a terminal can be: no check may take its working folder
    const ui = spawn(process.execPath, [REP, 'ui', '--profile', 'alice', '--port', String(port)], { env, cwd: shared, stdio: ['ignore', 'ignore', 'pipe'] });
    procs.add(ui);
    let err = '';
    ui.stderr.on('data', (d) => (err += d));
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100 && !err.includes('your console'); i++) await sleep(100);
    assert.ok(err.includes('your console'), `the console started: ${err}`);
    const { consoleAuth } = await import('./console-auth-helpers.mjs');
    const headers = consoleAuth(path.join(m.oby, 'alice'), port);
    const e = await fetch(`${base}/local/environment`, { headers });
    assert.equal(e.status, 200);
    const g = await fetch(`${base}/local/github`, { headers });
    assert.equal(g.status, 200);
    const runs = fakes.runs();
    assert.ok(['claude', 'codex', 'cursor-agent', 'agy', 'gh'].every((n) => runs.some((x) => x.name === n)), `each was asked: ${runs.map((x) => x.name)}`);
    const open = runs.filter((x) => (x.mode & 0o002) !== 0).map((x) => `${x.name} ${x.argv.join(' ')}`);
    assert.deepEqual(open, [], `run in ${shared}, a folder every user may write`);
    const inside = runs.filter((x) => x.cwd.startsWith(shared + path.sep)).map((x) => `${x.name} ${x.argv.join(' ')}`);
    assert.deepEqual(inside, [], `run in a folder inside ${shared}, a folder every user may write`);
  } finally {
    for (const p of procs) p.kill();
    await sleep(300);
    remove();
  }
});

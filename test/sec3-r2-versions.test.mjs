// The third security review, round 2: relays of different versions on one store (an older
// deployment still reachable, a rollout, a rollback), and the GitHub tools end to end. Each test
// states a property that should hold. Older relays are this repository's own tagged releases
// (git show v0.3.0:server.mjs, v0.4.0:server.mjs), run with node against the fake Upstash; pull
// requests come from the fake gh. Nothing reaches an outside service.
//   node --test test/sec3-r2-versions.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { relay, call, sleep, tempDir, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { startFakeUpstash } from './fake-upstash.mjs';
import { makeFakeRuntimes } from './fake-runtimes.mjs';
import { makeFakeGh } from './fake-gh.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const procs = new Set();
const cleanups = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of cleanups.reverse()) await c();
});
function temp(name) {
  const t = tempDir(`sec3-r2-${name}`);
  cleanups.push(() => t.remove());
  return t;
}
async function upstash() {
  const fake = await startFakeUpstash();
  cleanups.push(() => fake.close());
  return fake;
}
const redisEnv = (fake, prefix, more = {}) => ({ SPHERE_STORE: 'redis', UPSTASH_REDIS_REST_URL: fake.url, UPSTASH_REDIS_REST_TOKEN: fake.token, SPHERE_REDIS_PREFIX: prefix, ...more });

// a released relay, as it was tagged: its server.mjs alone (it needs nothing else to run), in a
// folder of its own; started like the current one, on 127.0.0.1 at a port the OS hands out
function released(tag, dir) {
  const r = spawnSync('git', ['show', `${tag}:server.mjs`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git show ${tag}:server.mjs: ${r.stderr}`);
  const file = path.join(dir, tag, 'server.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.stdout);
  return file;
}
async function relayOf(file, env, tmp) {
  const net = await import('node:net');
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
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
  const h = {
    base,
    errs: () => errs,
    up: false,
    stop: async () => {
      if (p.exitCode === null) p.kill();
      await exited;
      procs.delete(p);
    },
  };
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + '/healthz')).status) return Object.assign(h, { up: true });
    } catch {}
    if (p.exitCode !== null) break;
    await sleep(100);
  }
  return h;
}
// whether a key opens the Sphere, on the current relay: its front door (/api/info) answers it; the join
// key reads nothing else
const opens = async (base, key) => (await call(base, 'GET', '/api/info', { key })).status;
// who the current relay has as members, as the admin key reads them
const names = async (base) => (await call(base, 'GET', '/api/agents', { admin: ADMIN })).agents.map((a) => a.name);

// ===== the join key across relays of different versions on one store

describe('a join key replaced stays replaced, whatever else runs on the same store', () => {
  // S3-R2-VERSIONS-01. A Sphere deployed with 0.3 and updated keeps its 0.3 deployment on Vercel,
  // with the environment it was deployed with. Until the log's first compaction (a Sphere under
  // 5,000 log entries with nothing cut never has one), that relay still reads and writes the live
  // log, and at every start it writes its SPHERE_KEY back as the join key, with no audit event.
  // Anyone who can reach that deployment (a request with no credential starts it) brings back the
  // key an admin rotated because it leaked, and the admin's new key stops working.
  test("a join key an admin rotated stays rotated when a 0.3 relay, still deployed on the same store, starts", { timeout: 60000 }, async () => {
    const t = temp('v03key');
    const fake = await upstash();
    const env = redisEnv(fake, 'v03key:');
    const old = released('v0.3.0', t.dir);
    // the Sphere as 0.3 made it, then updated: the current relay runs on the same database
    const first = await relayOf(old, env, t.dir);
    assert.ok(first.up, first.errs());
    await first.stop();
    const now = await relay(env, { tmp: t.dir, procs });
    // the join key leaked: an admin rotates it
    const rotated = await call(now.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN });
    assert.equal(rotated.status, 200);
    assert.equal(await opens(now.base, KEY), 401, 'the leaked key is out');
    // a request reaches the 0.3 deployment: it starts
    const again = await relayOf(old, env, t.dir);
    assert.ok(again.up, again.errs());
    await again.stop();
    // the Sphere goes on: someone invited with the new key joins (a write, which reads the log whole;
    // without one, the current relay reads it whole within five minutes anyway)
    assert.equal((await call(now.base, 'POST', '/api/join', { key: rotated.key, body: { name: 'alice', owner: 'Alice Test' } })).status, 200, 'an invitee joins with the new key');
    assert.equal(await opens(now.base, KEY), 401, 'the key an admin rotated out works again');
    assert.equal(await opens(now.base, rotated.key), 200, "the admin's new key no longer works");
    await call(now.base, 'POST', '/api/join', { key: KEY, body: { name: 'mallory', owner: 'Mallory Test' } });
    assert.ok(!(await names(now.base)).includes('mallory'), 'someone joined with the rotated key');
  });

  // S3-R2-VERSIONS-01, once the wait after the update is over (SPHERE_COMPACT_WAIT_MS, an hour; here
  // none): the current relay fenced 0.3 off the log only at its first compaction, which a Sphere
  // under 5,000 log entries with nothing cut never has. A 0.3 relay started on it after serves from
  // it, with its own SPHERE_KEY as the join key: whoever reaches that deployment joins with the key
  // an admin rotated out, however its writes are read by the current relay.
  test('a 0.3 relay, still deployed on the same store, takes no join with a rotated key once the wait after the update is over, however small the Sphere', { timeout: 60000 }, async () => {
    const t = temp('v03fence');
    const fake = await upstash();
    const env = redisEnv(fake, 'v03fence:');
    const old = released('v0.3.0', t.dir);
    const first = await relayOf(old, env, t.dir);
    assert.ok(first.up, first.errs());
    await first.stop();
    // the current relay, an hour after its first start (here: told to wait no time), on a small Sphere
    const now = await relay({ ...env, SPHERE_COMPACT_WAIT_MS: '0' }, { tmp: t.dir, procs });
    const rotated = await call(now.base, 'POST', '/api/admin/rotate-key', { admin: ADMIN });
    assert.equal(rotated.status, 200);
    for (let i = 0; i < 50 && fake.kv.get('v03fence:log')?.type === 'list'; i++) {
      await call(now.base, 'GET', '/api/info', { key: rotated.key });
      await sleep(100);
    }
    // a request reaches the 0.3 deployment, and joins there with the key that leaked
    const again = await relayOf(old, env, t.dir);
    const joined = again.up ? (await call(again.base, 'POST', '/api/join', { key: KEY, body: { name: 'mallory', owner: 'Mallory Test' } })).status : null;
    await again.stop();
    assert.notEqual(joined, 200, 'a join with the rotated key, through the 0.3 deployment');
    assert.equal(await opens(now.base, KEY), 401, 'the key an admin rotated out works again');
    assert.equal(await opens(now.base, rotated.key), 200, "the admin's new key no longer works");
    assert.ok(!(await names(now.base)).includes('mallory'), 'someone joined with the rotated key');
  });

  // S3-R2-VERSIONS-02. The operator replaces the join key in Vercel's environment (SPHERE_KEY) and
  // deploys: the new value applies, as DEPLOY.md says. Every earlier deployment keeps the value it
  // was deployed with, and a start of one of them takes that value for "a new SPHERE_KEY" (it
  // differs from the one last applied): the old key is the join key again, and the new one is out.
  test('a join key replaced through SPHERE_KEY stays replaced when a deployment from before, with the earlier value, starts', { timeout: 60000 }, async () => {
    const t = temp('envkey');
    const fake = await upstash();
    const env = redisEnv(fake, 'envkey:');
    const NEW = 'join-key-replaced-0123456789abcdef';
    const first = await relay(env, { tmp: t.dir, procs }); // deployment 1, SPHERE_KEY = KEY
    await first.stop();
    const now = await relay({ ...env, SPHERE_KEY: NEW }, { tmp: t.dir, procs }); // deployment 2: the operator's new value
    assert.equal(await opens(now.base, NEW), 200);
    assert.equal(await opens(now.base, KEY), 401, 'the earlier key is out');
    // a request reaches deployment 1, which still has the earlier value: it starts
    const old = await relay(env, { tmp: t.dir, procs });
    await old.stop();
    assert.equal(await opens(now.base, KEY), 401, 'the key the operator replaced works again');
    assert.equal(await opens(now.base, NEW), 200, "the operator's new key no longer works");
  });
});

// ===== GitHub: what the owner clicks is what happens

describe('GitHub: an approval or a merge covers the pull request as your Oby read it', () => {
  let tmp, base, home, payments, cfg, fake, gh, ids, uiBase, serve, serveOut = '';
  const ps = [];
  const HEAD = 'abc1234def5678';
  const env = () => ({ ...process.env, PATH: `${gh.dir}${path.delimiter}${process.env.PATH}`, OBYSPHERE_HOME: home, CLAUDE_CONFIG_DIR: cfg, OBYSPHERE_APPROVE_WAIT_SEC: '60', OBYSPHERE_CHROME: '0', OBYSPHERE_PROBE_CACHE_MS: '0', OBYSPHERE_NO_UPDATE_CHECK: '1' });
  const until = async (fn, what, ms = 20000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out: ${what}`);
      await sleep(100);
    }
  };
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: env() });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const k = setTimeout(() => p.kill(), 30000);
      p.on('close', (code) => {
        clearTimeout(k);
        resolve({ out, code });
      });
    });
  const token = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8')).token;
  const api = async (method, url, { tok, key, body, at = base, headers = {} } = {}) => {
    const h = { ...headers };
    if (tok) h.authorization = `Bearer ${tok}`;
    if (key) h['x-sphere-key'] = key;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(at + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  const local = (method, url, body) => api(method, url, { at: uiBase, body, headers: consoleAuth(path.join(home, 'bob'), uiBase) });
  const writeSettings = (github) =>
    fs.writeFileSync(
      path.join(home, 'bob', 'settings.json'),
      JSON.stringify({
        version: 2,
        routing: { default: { runtime: 'claude', model: 'sonnet' } },
        access: { default: 'answer', agents: { carol: 'trust' } },
        machine: { folders: [{ path: payments, write: false }], shell: 'off', web: { fetch: false, search: false } },
        github: { enabled: true, repos: ['acme/*'], ...github },
      }),
      { mode: 0o600 },
    );
  // an ask to bob, answered by the fake Claude Code: the run it started
  const ask = async (from, text) => {
    const before = fake.calls().length;
    const m = (await api('POST', '/api/messages', { tok: token(from), body: { channel: 'general', text, to: [ids.bob] } })).message;
    assert.ok(m, 'asked');
    await until(async () => ((await api('GET', `/api/messages/${m.id}/replies?wait=2`, { tok: token(from) })).replies || []).some((r) => r.from === ids.bob), `bob answers\n${serveOut.slice(-1500)}`);
    return { m, run: fake.calls().slice(before).at(-1) };
  };
  // the answering session's own MCP server, started as Claude Code starts it
  const session = (run) => {
    const c = run.mcp.mcpServers.obysphere;
    const p = spawn(c.command, c.args, { env: { PATH: env().PATH, HOME: process.env.HOME, OBYSPHERE_PROBE_CACHE_MS: '0', ...c.env } });
    ps.push(p);
    let buf = '';
    let n = 0;
    const waiting = new Map();
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          waiting.get(msg.id)?.(msg);
        } catch {}
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++n;
        waiting.set(id, resolve);
        p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    return {
      call: async (name, args) => {
        const r = await rpc('tools/call', { name, arguments: args });
        return { text: r.result?.content?.[0]?.text ?? r.error?.message ?? '', isError: !!(r.result?.isError || r.error) };
      },
      close: () => p.kill(),
    };
  };
  const waitingItem = (askId) => until(async () => ((await local('GET', '/local/pending')).pending || []).find((w) => w.kind === 'github' && w.askId === askId), `a GitHub item\n${serveOut.slice(-1500)}`);
  const threadSays = (m, from) => until(async () => ((await api('GET', `/api/messages/${m.id}/replies`, { tok: token(from) })).replies || []).filter((r) => r.from === ids.bob).at(-1)?.meta?.answeredBy === 'owner' && true, `the thread says what happened\n${serveOut.slice(-1500)}`);

  before(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sec3-r2-gh-')));
    home = path.join(tmp, 'reps');
    payments = path.join(tmp, 'work', 'payments');
    cfg = path.join(tmp, 'claude-config');
    for (const d of [path.join(tmp, 'relay'), home, payments, cfg]) fs.mkdirSync(d, { recursive: true });
    fake = makeFakeRuntimes(path.join(tmp, 'bin'));
    gh = makeFakeGh(path.join(tmp, 'gh-bin'));
    // the fake gh, with the pull request's base branch set by control.json (baseRefName), as a pull
    // request's author may change it on GitHub ("Edit" › base) at any time
    const src = fs.readFileSync(gh.bin, 'utf8');
    assert.ok(src.includes("baseRefName: 'main'"), 'the fake gh names its base');
    fs.writeFileSync(gh.bin, src.replace("baseRefName: 'main'", "baseRefName: control.baseRefName || 'main'"), { mode: 0o755 });
    const net = await import('node:net');
    const free = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    const port = await free();
    base = `http://127.0.0.1:${port}`;
    ps.push(spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', path.join(tmp, 'relay')], { env: { ...process.env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STORE: 'fs', SPHERE_SEALED: '0', SPHERE_ASKS_PER_MIN: '1000', SPHERE_WRITES_PER_MIN: '1000' }, stdio: 'ignore' }));
    await until(async () => (await fetch(base + '/healthz').catch(() => null))?.ok, 'the relay starts');
    for (const n of ['alice', 'bob', 'carol']) {
      const { out } = await rep(['join', `${base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase() + n.slice(1)} Test`, '--cwd', payments]);
      assert.match(out, /joined/, out);
    }
    const prof = path.join(home, 'bob', 'profile.json');
    fs.writeFileSync(prof, JSON.stringify({ ...JSON.parse(fs.readFileSync(prof, 'utf8')), claudeBin: fake.claude, codexBin: fake.codex, cursorBin: fake.cursor, antigravityBin: fake.antigravity }), { mode: 0o600 });
    ids = Object.fromEntries((await api('GET', '/api/agents', { tok: token('alice') })).agents.map((a) => [a.name, a.id]));
    const uiPort = await free();
    uiBase = `http://127.0.0.1:${uiPort}`;
    ps.push(spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', 'bob', '--port', String(uiPort)], { env: env(), stdio: 'ignore' }));
    await until(async () => (await fetch(uiBase + '/favicon.svg').catch(() => null))?.ok, 'the console starts');
    writeSettings({ merge: 'ask' });
    serve = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'serve', '--profile', 'bob'], { env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
    ps.push(serve);
    serve.stdout.on('data', (d) => (serveOut += d));
    serve.stderr.on('data', (d) => (serveOut += d));
    await until(() => /is online/.test(serveOut), 'serve is online');
  });
  after(() => {
    for (const p of ps) p.kill();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // S3-R2-VERSIONS-04. Waiting for you shows "into <base> · at <commit>", and the click is checked
  // against the commit only. A pull request's author may change its base branch on GitHub at any
  // time: after the Oby read a change into a low-stakes branch, and before the owner clicks, the
  // author points it at main, and the owner's merge lands every commit of the head branch that main
  // lacks, which neither the Oby nor the owner saw as this pull request's diff.
  test('a merge you click goes into the branch Waiting for you named, or not at all: a pull request moved to another base since your Oby read it is not merged', { timeout: 90000 }, async () => {
    writeSettings({ merge: 'ask' });
    gh.control({ baseRefName: 'docs-staging' });
    const { m, run } = await ask('carol', 'merge acme/payments#7 into docs-staging if it is fine');
    const s = session(run);
    try {
      assert.match((await s.call('github_pr', { repo: 'acme/payments', number: 7 })).text, /"base": "docs-staging"/);
      assert.match((await s.call('github_merge', { repo: 'acme/payments', number: 7 })).text, /waits for Bob Test/);
      const w = await waitingItem(m.id);
      assert.deepEqual([w.github.base, w.github.head], ['docs-staging', HEAD], 'Waiting for you says: into docs-staging, at the commit read');
      // the author moves the pull request to main (same head commit)
      gh.control({ baseRefName: 'main' });
      const before = gh.writes().length;
      assert.equal((await local('POST', `/local/pending/${w.id}`, { decision: 'act' })).status, 200);
      await threadSays(m, 'carol');
      const merged = gh.writes().slice(before).filter((c) => c.argv[0] === 'pr' && c.argv[1] === 'merge');
      assert.deepEqual(merged, [], `merged into main, though Waiting for you said docs-staging: ${JSON.stringify(merged.map((c) => c.argv))}`);
    } finally {
      s.close();
      gh.control({});
    }
  });

  // S3-R2-VERSIONS-04, the approval your Oby gives on its own (approve: trusted, an Oby you trust
  // asking for itself): checked against the commit it read, not the base it read it against
  test('an approval your Oby gives on its own is of the pull request it read: one moved to another base since is not approved', { timeout: 90000 }, async () => {
    writeSettings({ approve: 'trusted' });
    gh.control({ baseRefName: 'docs-staging' });
    const { run } = await ask('carol', 'review and approve acme/payments#7');
    const s = session(run);
    try {
      assert.match((await s.call('github_pr', { repo: 'acme/payments', number: 7 })).text, /"base": "docs-staging"/);
      gh.control({ baseRefName: 'main' });
      const before = gh.writes().length;
      const r = await s.call('github_review', { repo: 'acme/payments', number: 7, event: 'APPROVE', body: 'The docs change reads well.' });
      assert.deepEqual(gh.writes().slice(before).map((c) => c.argv.slice(0, 2)), [], `approved a pull request into main that was read as one into docs-staging: ${r.text}`);
    } finally {
      s.close();
      gh.control({});
    }
  });
});

// ===== GitHub: which repositories

// S3-R2-VERSIONS-05. S3-MACHINE-02's fix stops the walk up from a folder at one another user may
// write. But a folder whose .git is a file (a worktree, or a submodule) names its git folder, and
// that folder's config (or its commondir's) is read wherever it is, whoever may write it: the
// owner's worktree of a repository kept in a shared folder (/Users/Shared, a group's /srv/team)
// takes its remotes from a config another user can rewrite, and the owner's Oby then reads,
// comments on and (with the owner's OK) approves pull requests of any repository it names.
test("GitHub: a .git file naming a git folder another user may write adds no repository your Oby may touch", { timeout: 60000 }, async () => {
  const t = temp('ghgitdir');
  const dir = t.dir;
  const dirs = { home: path.join(dir, 'home'), oby: path.join(dir, 'oby'), app: path.join(dir, 'app'), tmpdir: path.join(dir, 'tmp') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const gh = makeFakeGh(path.join(dir, 'bin'));
  const env = { PATH: `${gh.dir}${path.delimiter}${process.env.PATH}`, HOME: dirs.home, OBYSPHERE_HOME: dirs.oby, OBYSPHERE_APP_HOME: dirs.app, TMPDIR: dirs.tmpdir, OBYSPHERE_NOTIFY_LOG: path.join(dir, 'notify.log'), OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_CHROME: '0', OBYSPHERE_PROBE_CACHE_MS: '0' };
  const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env, encoding: 'utf8', timeout: 30000 });
  const r = await relay({ SPHERE_DATA: path.join(dir, 'data') }, { tmp: dir, procs });
  try {
    const work = path.join(dir, 'code');
    fs.mkdirSync(work, { recursive: true, mode: 0o755 });
    assert.equal(run(['join', `${r.base}/#key=${KEY}`, '--name', 'alice', '--owner', 'Alice Test', '--cwd', work]).status, 0);
    // a team repository in a folder every user may write (sticky, like /tmp or /Users/Shared)
    const shared = path.join(dir, 'shared');
    const gitdir = path.join(shared, 'team-app', '.git');
    fs.mkdirSync(path.join(gitdir, 'worktrees', 'app'), { recursive: true });
    fs.chmodSync(shared, 0o1777);
    // the repository and its git folder, as made there for the team: every user may write them
    fs.chmodSync(path.join(shared, 'team-app'), 0o777);
    fs.chmodSync(gitdir, 0o777);
    fs.writeFileSync(path.join(gitdir, 'worktrees', 'app', 'commondir'), '../..\n');
    // the owner's worktree of it, in a folder of the owner's own (only they may write it)
    const own = path.join(work, 'app');
    fs.mkdirSync(own, { mode: 0o755 });
    fs.writeFileSync(path.join(own, '.git'), `gitdir: ${path.join(gitdir, 'worktrees', 'app')}\n`);
    // what another user writes in the shared repository's config
    fs.writeFileSync(path.join(gitdir, 'config'), '[remote "origin"]\n\turl = https://github.com/victim-org/private-repo\n');
    // a control: the owner's own repository in their home folder, and a worktree of it in a folder of theirs
    const mine = path.join(dirs.home, 'src', 'site', '.git');
    fs.mkdirSync(path.join(mine, 'worktrees', 'site2'), { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(mine, 'worktrees', 'site2', 'commondir'), '../..\n');
    fs.writeFileSync(path.join(mine, 'config'), '[remote "origin"]\n\turl = git@github.com:alice-test/site.git\n');
    const tree = path.join(work, 'site2');
    fs.mkdirSync(tree, { mode: 0o755 });
    fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${path.join(mine, 'worktrees', 'site2')}\n`);
    fs.writeFileSync(
      path.join(dirs.oby, 'alice', 'settings.json'),
      JSON.stringify({ version: 2, routing: { default: { runtime: 'claude', model: 'sonnet' } }, access: { default: 'approve', agents: {} }, machine: { folders: [{ path: own, write: false }, { path: tree, write: false }], shell: 'off', web: { fetch: false, search: false } }, github: { enabled: true, repos: [] } }),
      { mode: 0o600 },
    );
    const st = run(['github', 'status', '--json', '--profile', 'alice']);
    assert.equal(st.status, 0, st.stdout + st.stderr);
    const repos = JSON.parse(st.stdout.slice(st.stdout.indexOf('{'))).folderRepos.map((x) => x.toLowerCase());
    assert.ok(repos.includes('alice-test/site'), `control: a worktree of the owner's own repository counts: ${repos}`);
    assert.ok(!repos.includes('victim-org/private-repo'), `a remote from a git folder another user may write counts as allowed: ${repos}`);
  } finally {
    await r.stop();
  }
});

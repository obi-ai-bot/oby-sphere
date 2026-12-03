// The fourth security review's fixes (#220), beyond the review's own test: the GitHub tools read an
// access control list as it grants. An allow entry that lets another user add to a folder counts
// as their write (they may put a .git there); a deny entry, as macOS puts on ~/Documents, or an
// entry for the owner, doesn't. macOS only: it sets the lists with /bin/chmod +a.
//   node --test test/review4-github-fixes.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { relay, tempDir, KEY } from './relay-hardening-helpers.mjs';
import { makeFakeGh } from './fake-gh.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const procs = new Set();
const cleanups = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of cleanups.reverse()) await c();
});

test('the GitHub tools read an access control list as it grants: another user allowed to write counts, a deny entry or the owner does not', { timeout: 60000, skip: process.platform !== 'darwin' && 'access control lists set with macOS chmod +a' }, async () => {
  const t = tempDir('review4-github-fixes-acl');
  cleanups.push(() => t.remove());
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
    const repo = (name, remote, acl) => {
      const f = path.join(work, name);
      fs.mkdirSync(f, { mode: 0o755 });
      if (acl) {
        const a = spawnSync('/bin/chmod', ['+a', acl, f], { encoding: 'utf8' });
        assert.equal(a.status, 0, `chmod +a: ${a.stderr}`);
        cleanups.push(() => spawnSync('/bin/chmod', ['-N', f])); // a deny entry would keep it from being removed
      }
      fs.mkdirSync(path.join(f, '.git'), { mode: 0o755 });
      fs.writeFileSync(path.join(f, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/${remote}\n`, { mode: 0o644 });
      return f;
    };
    // as macOS puts on ~/Documents: a deny entry takes nothing away from the owner's own repository
    const denied = repo('docs', 'alice-test/docs', 'group:everyone deny delete,writeextattr');
    // an entry that lets the owner themselves write
    const own = repo('own', 'alice-test/own', `user:${os.userInfo().username} allow write,add_file,add_subdirectory`);
    // the folder alone shared for writing (no inheritance): another user may put a .git there
    const shared = repo('shared', 'victim-org/shared', 'group:everyone allow add_file,add_subdirectory,delete_child');
    fs.writeFileSync(
      path.join(dirs.oby, 'alice', 'settings.json'),
      JSON.stringify({ version: 2, routing: { default: { runtime: 'claude', model: 'sonnet' } }, access: { default: 'approve', agents: {} }, machine: { folders: [denied, own, shared].map((p) => ({ path: p, write: false })), shell: 'off', web: { fetch: false, search: false } }, github: { enabled: true, repos: [] } }),
      { mode: 0o600 },
    );
    const st = run(['github', 'status', '--json', '--profile', 'alice']);
    assert.equal(st.status, 0, st.stdout + st.stderr);
    const repos = JSON.parse(st.stdout.slice(st.stdout.indexOf('{'))).folderRepos.map((x) => x.toLowerCase());
    assert.ok(repos.includes('alice-test/docs'), `a deny entry made the owner's repository not count: ${repos}`);
    assert.ok(repos.includes('alice-test/own'), `an entry for the owner made their repository not count: ${repos}`);
    assert.ok(!repos.includes('victim-org/shared'), `a folder every user may add to through an access control list counts as the owner's: ${repos}`);
  } finally {
    await r.stop();
  }
});

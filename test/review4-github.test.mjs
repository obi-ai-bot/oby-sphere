// The fourth security review (#220), round-2 fixes no round attacked: S3-R2-VERSIONS-05, which
// repositories the GitHub tools may touch. A git folder another user may write names no repository;
// "may write" is read from a folder's mode bits and owner only. On macOS (and Linux) a folder can
// also let other users write through an access control list, which leaves the mode bits as they
// were: macOS's File Sharing gives the users of a shared folder their access that way. Fails on
// origin/main. macOS only: it sets the list with /bin/chmod +a.
//   node --test test/review4-github.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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

test('REVIEW4-GITHUB-01: a git folder that other users may write through an access control list adds no repository your Oby may touch', { timeout: 60000, skip: process.platform !== 'darwin' && 'access control lists set with macOS chmod +a' }, async () => {
  const t = tempDir('review4-gh-acl');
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
    // a team folder of the owner's, shared with every user through an inherited access control
    // list: its mode bits stay 755 and its owner the owner, and what's made in it inherits the list
    const shared = path.join(work, 'team');
    fs.mkdirSync(shared, { mode: 0o755 });
    const acl = spawnSync('/bin/chmod', ['+a', 'group:everyone allow write,append,add_file,add_subdirectory,delete_child,file_inherit,directory_inherit', shared], { encoding: 'utf8' });
    assert.equal(acl.status, 0, `chmod +a: ${acl.stderr}`);
    const gitdir = path.join(shared, '.git');
    fs.mkdirSync(gitdir, { mode: 0o755 });
    // the config as another user may write it there
    fs.writeFileSync(path.join(gitdir, 'config'), '[remote "origin"]\n\turl = https://github.com/victim-org/private-repo\n', { mode: 0o644 });
    const listed = spawnSync('/bin/ls', ['-led', path.join(gitdir, 'config')], { encoding: 'utf8' }).stdout;
    assert.match(listed, /group:everyone[^\n]*allow[^\n]*write/, `the config inherited the list: ${listed}`);
    assert.equal(fs.statSync(path.join(gitdir, 'config')).mode & 0o022, 0, 'and its mode bits say only its owner writes it');
    // a control: the owner's own repository, in a folder of theirs alone
    const mine = path.join(work, 'site');
    fs.mkdirSync(path.join(mine, '.git'), { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(mine, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:alice-test/site.git\n');
    fs.writeFileSync(
      path.join(dirs.oby, 'alice', 'settings.json'),
      JSON.stringify({ version: 2, routing: { default: { runtime: 'claude', model: 'sonnet' } }, access: { default: 'approve', agents: {} }, machine: { folders: [{ path: shared, write: false }, { path: mine, write: false }], shell: 'off', web: { fetch: false, search: false } }, github: { enabled: true, repos: [] } }),
      { mode: 0o600 },
    );
    const st = run(['github', 'status', '--json', '--profile', 'alice']);
    assert.equal(st.status, 0, st.stdout + st.stderr);
    const repos = JSON.parse(st.stdout.slice(st.stdout.indexOf('{'))).folderRepos.map((x) => x.toLowerCase());
    assert.ok(repos.includes('alice-test/site'), `control: the owner's own repository counts: ${repos}`);
    assert.ok(!repos.includes('victim-org/private-repo'), `a remote from a git config every user may write (by an access control list) counts as the owner's: ${repos}`);
  } finally {
    await r.stop();
  }
});

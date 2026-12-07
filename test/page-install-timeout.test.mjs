// install.sh's downloads have a time limit (#217): a server that sends a release's headers and then
// nothing (or a byte now and then) ends the download, instead of holding the installer for good. A
// fake GitHub on this machine (test/fake-cli.mjs), and install.sh with its test variables, which
// count only with OBYSPHERE_TEST=1 and a server here; OBYSPHERE_TEST_DOWNLOAD_SEC makes its limit
// (a minute) a few seconds. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGitHub, buildApp, release, TEST_RELEASE_ENV } from './fake-cli.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL = path.join(ROOT, 'install.sh');
const NODE_DIR = path.dirname(process.execPath);
const WIN = process.platform === 'win32';

describe("install.sh's downloads", () => {
  let gh, app, tmp;
  const held = new Set(); // responses the stalling server holds open
  before(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'page-install-timeout-')));
    gh = await startFakeGitHub();
    app = buildApp(path.join(tmp, 'build'), '9.9.1');
  });
  after(() => {
    for (const res of held) res.destroy();
    gh?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });
  const shEnv = (home, extra = {}) => ({ PATH: `${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TMPDIR: tmp, SHELL: '/bin/zsh', OBYSPHERE_TEST: '1', OBYSPHERE_RELEASES_API: gh.api, OBYSPHERE_DOWNLOAD_BASE: gh.download, ...TEST_RELEASE_ENV, ...extra });
  // install.sh to the end, or killed after `ms` with what it started (its curl): { code, out, ms }
  const install = (env, ms) =>
    new Promise((resolve) => {
      const t0 = Date.now();
      const p = spawn('sh', [INSTALL], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => {
        try {
          process.kill(-p.pid, 'SIGKILL');
        } catch {}
      }, ms);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ code, out, ms: Date.now() - t0 });
      });
    });

  // #217: curl had no time limit, so a download that stalled (a broken network, or a server that
  // sends a byte now and then) held the installer, and the terminal it ran in, for good
  test('a release that stalls mid-download ends the install at its time limit, and nothing is installed', { skip: WIN && 'sh', timeout: 90000 }, async () => {
    gh.release = release('9.9.1', app);
    gh.hook = (u, req, res) => {
      if (!u.pathname.endsWith('.tar.gz')) return false;
      held.add(res);
      res.on('close', () => held.delete(res));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(app.length) });
      res.write(app.subarray(0, 1024)); // and then nothing
      return true;
    };
    try {
      const home = path.join(tmp, 'stalled');
      fs.mkdirSync(home);
      const r = await install(shEnv(home, { OBYSPHERE_TEST_DOWNLOAD_SEC: '2' }), 45000);
      assert.notEqual(r.code, null, `it ended on its own (killed after ${r.ms} ms):\n${r.out}`);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /the download took longer than 2 seconds/);
      assert.match(r.out, /couldn't download obysphere-9\.9\.1\.tar\.gz/);
      assert.ok(!fs.existsSync(path.join(home, '.local', 'share', 'obysphere', 'current')), 'nothing installed');
    } finally {
      gh.hook = null;
    }
  });

  // #217: the limit ends only a download that takes too long
  test('a release that arrives within the limit installs as before', { skip: WIN && 'sh', timeout: 90000 }, async () => {
    gh.release = release('9.9.1', app);
    const home = path.join(tmp, 'whole');
    fs.mkdirSync(home);
    const r = await install(shEnv(home, { OBYSPHERE_TEST_DOWNLOAD_SEC: '30', OBYSPHERE_SERVICE_DRYRUN: '1', OBYSPHERE_SERVICE_DIR: path.join(home, 'services') }), 60000);
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.readlinkSync(path.join(home, '.local', 'share', 'obysphere', 'current')), '9.9.1');
  });
});

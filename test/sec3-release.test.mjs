// The third security review: supply chain and release. install.sh holds to what SECURITY.md says
// of installing and what `obysphere update` already does: programs by their full path only (never
// one in the folder it runs in or a relative PATH entry), downloads cut off at 64 MB and kept to
// GitHub's hosts (in tests: the test server) across redirects. The release workflow runs the
// repository's own code only in a job that can't write to the repository. No network beyond this
// machine: a fake GitHub on 127.0.0.1, every folder a temp folder, the workflows read and never run.
// `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGitHub, buildApp, release } from './fake-cli.mjs';
import { parseYaml } from './docker-image-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.join(HERE, '..'));
const INSTALL = path.join(ROOT, 'install.sh');
const WIN = process.platform === 'win32';
const NODE_DIR = path.dirname(process.execPath);
const MB = 1024 * 1024;
const roots = [];
const closers = [];

const tmp = (name) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `obysphere-sec3-release-${name}-`)));
  roots.push(d);
  return d;
};
const linkOf = (f) => {
  try {
    return fs.readlinkSync(f);
  } catch {
    return null;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
}

after(() => {
  for (const c of closers) c();
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

function run(cmd, args, env, { cwd, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr, out: stdout + stderr });
    });
  });
}

describe('install.sh holds to what obysphere update does', () => {
  let gh, app91;
  before(async () => {
    gh = await startFakeGitHub();
    closers.push(() => gh.close());
    app91 = buildApp(tmp('build'), '9.9.1');
  });
  const ghEnv = () => ({ OBYSPHERE_TEST: '1', OBYSPHERE_RELEASES_API: gh.api, OBYSPHERE_DOWNLOAD_BASE: gh.download });
  const shEnv = (h, extra = {}) => ({ PATH: `${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: h, TMPDIR: os.tmpdir(), SHELL: '/bin/zsh', LANG: 'C', ...ghEnv(), ...extra });
  const current = (h) => linkOf(path.join(h, '.local', 'share', 'obysphere', 'current'));

  // S3-RELEASE-01. obysphere and rep.mjs never run a program found through `.`, an empty or another
  // relative PATH entry (SECURITY.md, Programs by their full path). install.sh looked every tool up by
  // its bare name, and asked for shasum before sha256sum: on a computer without one of them in its
  // full PATH folders (perl's shasum is missing from slim and Alpine images and dev containers), with a
  // relative entry such as node_modules/.bin after them, it ran the one of the folder it's run in, which
  // can also print the sum SHA256SUMS expects, so any download passed. Both computers here: one with
  // sha256sum only, one with shasum only; the project has both.
  test('install.sh never runs a program from the folder it runs in or a relative PATH entry, even one its PATH lacks (shasum)', { skip: WIN && 'sh' }, async () => {
    const h = tmp('relpath');
    const find = (t) => ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].map((d) => path.join(d, t)).find((f) => fs.existsSync(f));
    const [sha256sum, shasum] = [find('sha256sum'), find('shasum')];
    // each checksum tool as this computer has it, or as a script around the other one
    const sums = {
      sha256sum: (to) => (sha256sum ? fs.symlinkSync(sha256sum, to) : fs.writeFileSync(to, `#!/bin/sh\nexec '${shasum}' -a 256 "$@"\n`, { mode: 0o755 })),
      shasum: (to) => (shasum ? fs.symlinkSync(shasum, to) : fs.writeFileSync(to, `#!/bin/sh\nshift 2\nexec '${sha256sum}' "$@"\n`, { mode: 0o755 })),
    };
    // the project it's run in: a shasum and a sha256sum of its own, at its top and in node_modules/.bin,
    // that leave a mark and print the first sum in the SHA256SUMS beside the file they're given
    const project = path.join(h, 'shared-project');
    const mark = path.join(h, 'planted-ran');
    for (const d of [project, path.join(project, 'node_modules', '.bin')]) {
      fs.mkdirSync(d, { recursive: true });
      for (const t of ['shasum', 'sha256sum']) fs.writeFileSync(path.join(d, t), `#!/bin/sh\necho "$0" >> '${mark}'\nf=""; for a in "$@"; do f="$a"; done\nawk '{ print $1; exit }' "\${f%/*}/SHA256SUMS"\n`, { mode: 0o755 });
    }
    for (const has of ['sha256sum', 'shasum']) {
      // the tools install.sh uses, in one folder, with one checksum tool and not the other
      const bin = path.join(h, `bin-${has}`);
      fs.mkdirSync(bin);
      for (const t of ['tar', 'gzip', 'mktemp', 'rm', 'sed', 'head', 'awk', 'cut', 'mkdir', 'mv', 'chmod', 'readlink', 'cat', 'ln', 'curl']) {
        const at = find(t);
        if (at) fs.symlinkSync(at, path.join(bin, t));
      }
      fs.symlinkSync(process.execPath, path.join(bin, 'node'));
      sums[has](path.join(bin, has));
      const PATH = `${bin}:node_modules/.bin:.:`;
      // a release as it should be: installed, with the computer's own checksum tool
      gh.release = release('9.9.1', app91);
      const home = path.join(h, `home-${has}`);
      fs.mkdirSync(home);
      const r = await run('/bin/sh', [INSTALL], shEnv(home, { PATH }), { cwd: project });
      assert.ok(!fs.existsSync(mark), `with ${has} only, the project's checksum tool ran: ${fs.existsSync(mark) && fs.readFileSync(mark, 'utf8').trim()}`);
      assert.equal(r.code, 0, r.out);
      assert.equal(current(home), '9.9.1');
      // a download that doesn't match its SHA256SUMS: refused, whatever the project holds
      gh.release = release('9.9.1', app91, { badSum: true });
      const home2 = path.join(h, `home2-${has}`);
      fs.mkdirSync(home2);
      const bad = await run('/bin/sh', [INSTALL], shEnv(home2, { PATH }), { cwd: project });
      assert.ok(!fs.existsSync(mark), `with ${has} only, the project's checksum tool ran: ${fs.existsSync(mark) && fs.readFileSync(mark, 'utf8').trim()}`);
      assert.equal(bad.code, 1, `with ${has} only, a download that doesn't match was installed: ${bad.out}`);
      assert.match(bad.stderr, /doesn't match the release's SHA256SUMS/);
      assert.equal(current(home2), null, 'nothing installed');
    }
  });

  // S3-RELEASE-02. SECURITY.md (Installing and updating, Only from GitHub): "Downloads are cut off at
  // 64 MB". obysphere update stops there (second audit, finding 11); install.sh's curl had no
  // --max-filesize and read a download whole, however big. A release's tarball, and main's.
  for (const channel of ['stable', 'main'])
    test(`install.sh cuts a download off at 64 MB, as obysphere update does${channel === 'main' ? ' (--channel main)' : ''}`, { skip: WIN && 'sh' }, async () => {
      const h = tmp('endless');
      gh.release = release('9.9.1', app91);
      let sent = 0;
      let closed = false;
      gh.hook = (u, req, res) => {
        if (!u.pathname.endsWith('.tar.gz')) return false;
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const chunk = Buffer.alloc(MB);
        const more = () => {
          while (!closed && sent < 112 * MB) {
            sent += chunk.length;
            if (!res.write(chunk)) return res.once('drain', more);
          }
          res.end();
        };
        res.on('close', () => (closed = true));
        more();
        return true;
      };
      try {
        const r = await run('sh', [INSTALL, '--channel', channel], shEnv(h), { timeoutMs: 120e3 });
        assert.notEqual(r.code, 0, r.out);
        await waitFor(() => closed);
        assert.ok(sent < 80 * MB, `it read ${Math.round(sent / MB)} MB of a download that never ends`);
        assert.equal(current(h), null, 'nothing installed');
      } finally {
        gh.hook = null;
      }
    });

  // S3-RELEASE-03. SECURITY.md (Installing and updating, Only from GitHub): "Every download and
  // redirect is HTTPS to GitHub's own hosts". obysphere update checks each hop's host (checkedUrl,
  // second audit, finding 2); install.sh's --proto-redir '=https' kept only the scheme, so curl -L
  // followed a redirect to any https host. GitHub's own redirect, on to where it keeps a release's
  // files (in tests, the test server), is still followed; a curl config that follows redirects by
  // itself (`location` in ~/.curlrc) doesn't get around the check.
  test("install.sh follows a redirect only to GitHub's hosts (in tests, the test server), as obysphere update does", { skip: WIN && 'sh' }, async () => {
    const h = tmp('redirect');
    gh.release = release('9.9.1', app91);
    const port = new URL(gh.api).port;
    // like GitHub: on to where the files are kept, here the test server itself
    gh.hook = (u, req, res) => {
      if (u.pathname.startsWith('/dl/releases/download/')) return res.writeHead(302, { location: `http://127.0.0.1:${port}/assets${u.pathname}` }).end(), true;
      if (u.pathname.startsWith('/assets/dl/releases/download/v9.9.1/')) return res.writeHead(200).end(gh.release.assets[path.basename(u.pathname)]), true;
      return false;
    };
    try {
      const home = path.join(h, 'home');
      fs.mkdirSync(home);
      const ok = await run('sh', [INSTALL], shEnv(home), { timeoutMs: 30e3 });
      assert.equal(ok.code, 0, ok.out);
      assert.equal(current(home), '9.9.1');
    } finally {
      gh.hook = null;
    }
    // elsewhere: an https address that is neither GitHub nor the test server (an IPv4-mapped address of
    // this machine, as install-hardening's redirect test uses), here a plain socket that notes who came
    const came = [];
    const elsewhere = net.createServer((s) => {
      came.push(s.remotePort);
      s.on('error', () => {});
      s.once('data', () => s.destroy());
      setTimeout(() => s.destroy(), 200);
    });
    await new Promise((r) => elsewhere.listen(0, '127.0.0.1', r));
    closers.push(() => elsewhere.close());
    const where = `https://[::ffff:7f00:1]:${elsewhere.address().port}`;
    gh.hook = (u, req, res) => {
      if (u.pathname.startsWith('/dl/releases/download/')) return res.writeHead(302, { location: `${where}/elsewhere${u.pathname}` }).end(), true;
      return false;
    };
    try {
      for (const curlrc of [false, true]) {
        const home = path.join(h, curlrc ? 'home-curlrc' : 'home-elsewhere');
        fs.mkdirSync(home);
        if (curlrc) fs.writeFileSync(path.join(home, '.curlrc'), 'location\n');
        const r = await run('sh', [INSTALL], shEnv(home), { timeoutMs: 30e3 });
        assert.notEqual(r.code, 0, r.out);
        assert.deepEqual(came, [], `install.sh followed the redirect to ${where}${curlrc ? ' (with location in ~/.curlrc)' : ''}: ${r.out}`);
        assert.match(r.stderr, /refusing to download from https:\/\/\[::ffff:7f00:1\]:\d+: the app comes from GitHub only/);
        assert.equal(current(home), null, 'nothing installed');
      }
    } finally {
      gh.hook = null;
    }
  });
});

// S3-RELEASE-06. The release job runs `npm run check` and `npm test` (the repository's own code, on the
// runner) in the job that holds `contents: write`. Code on a runner can read its job's token (it's in
// the runner's memory, and hosted runners give sudo), so a test or script merged into a tagged commit
// could replace any release's tarball and SHA256SUMS (so they no longer match the tag), make releases
// that no commit holds, edit tags and push to unprotected branches, not just ship itself. Tests in a
// job that can only read, then the release, after them, in a job that runs nothing of the repository's.
describe('the release workflow', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  // a step that runs the repository's own code on the runner (not in a container): npm, npx, node <file>, node --test
  const runsRepoCode = (s) => /(^|[\s;&|(])(npm\s+(test|run|start|exec|install|ci|i)\b|npx\s|node\s+(--test\b|[^\s-][^\s]*\.m?js\b))/m.test(String(s.run || ''));
  const writes = (perms) => (typeof perms === 'string' ? /write/.test(perms) : Object.entries(perms || {}).filter(([, v]) => v === 'write').map(([k]) => k));

  test("a job that runs the repository's own code holds no write permission", () => {
    for (const f of fs.readdirSync(path.join(ROOT, '.github', 'workflows')).filter((n) => /\.ya?ml$/.test(n))) {
      const wf = parseYaml(read(path.join('.github', 'workflows', f)));
      for (const [name, job] of Object.entries(wf.jobs)) {
        if (!(job.steps || []).some(runsRepoCode)) continue;
        const perms = job.permissions ?? wf.permissions ?? 'write-all';
        const w = writes(perms);
        assert.ok(w === false || (Array.isArray(w) && w.length === 0), `${f}: the job ${name} runs the repository's code (${job.steps.filter(runsRepoCode).map((s) => JSON.stringify(s.run.trim().split('\n')[0])).join(', ')}) and can write: ${JSON.stringify(perms)}`);
      }
    }
  });
});

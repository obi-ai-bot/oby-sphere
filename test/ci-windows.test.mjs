// Windows paths, run on CI's windows-latest job as well as on macOS and Linux (#216). Every
// Windows path in rep.mjs and obysphere.mjs used to be only read, never run, in reviews: here a
// downloaded file is saved under the name Windows gives it and named for what it is. Tests marked
// "Windows only" are skipped elsewhere. A real relay on 127.0.0.1, real representatives, no model,
// no network beyond this machine: every home, profile and app folder is a temp folder. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { mcpSession } from './mcp-protocol-helpers.mjs';
import { parseYaml } from './docker-image-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const REP = path.join(ROOT, 'rep.mjs');
const WIN = process.platform === 'win32';
const KEY = 'join-key-ci-windows-0123456789';
const ADMIN = 'admin-key-ci-windows-0123456789';
const CLIENT = { name: 'test-host', version: '1.0.0' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (res) => res.result?.content?.map((c) => c.text).join('\n') ?? '';
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const waitFor = async (fn, ms = 15000, what = 'the condition') => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};
const roots = [];
const procs = [];
const tmp = (name) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `obysphere-ci-windows-${name}-`)));
  roots.push(d);
  return d;
};
after(async () => {
  await Promise.all(procs.map((p) => (p.exitCode !== null || p.signalCode !== null ? null : new Promise((r) => { p.once('exit', r); p.kill(); }))));
  // Windows lets go of a folder a moment after the processes in it end
  for (const d of roots) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      if (!(WIN && ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(e.code))) throw e;
    }
  }
});

// ================================================================ a downloaded file's name

describe('a downloaded file is saved under the name Windows gives it', () => {
  let base, home, bin, userHome, appHome, downloads, alice;
  const envFor = (extra = {}) => ({
    PATH: bin,
    HOME: userHome,
    USERPROFILE: userHome,
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ...(WIN ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } : {}),
    OBYSPHERE_HOME: home,
    OBYSPHERE_APP_HOME: appHome,
    OBYSPHERE_NOTIFY_LOG: path.join(userHome, 'notify.jsonl'),
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_DOWNLOADS: downloads,
    OBYSPHERE_CHROME: '0',
    CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'),
    ...extra,
  });
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [REP, ...args], { env: envFor() });
      procs.push(p);
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), 60000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ code, out });
      });
    });
  const token = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8')).token;
  // bob sends a file under this name, in a post
  const send = async (name, body = 'MZ not really a program\n') => {
    const up = await fetch(`${base}/api/files`, { method: 'POST', headers: { authorization: `Bearer ${token('bob')}`, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) }, body });
    const { file } = await up.json();
    assert.ok(file?.id, `uploaded ${JSON.stringify(name)}`);
    const r = await fetch(`${base}/api/messages`, { method: 'POST', headers: { authorization: `Bearer ${token('bob')}`, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'general', text: 'a file', files: [{ id: file.id }] }) });
    assert.equal(r.status, 200, await r.text());
    return file.id;
  };

  before(async () => {
    const t = tmp('download');
    const data = path.join(t, 'relay');
    home = path.join(t, 'reps');
    bin = path.join(t, 'bin');
    userHome = path.join(t, 'home');
    appHome = path.join(t, 'app');
    downloads = path.join(t, 'downloads');
    const work = path.join(t, 'work');
    for (const d of [data, home, bin, userHome, appHome, downloads, work]) fs.mkdirSync(d, { recursive: true });
    try {
      fs.symlinkSync(process.execPath, path.join(bin, WIN ? 'node.exe' : 'node'));
    } catch {
      bin = `${bin}${path.delimiter}${path.dirname(process.execPath)}`;
    }
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const relay = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', data], {
      env: { ...process.env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STORE: 'fs', SPHERE_WRITES_PER_MIN: '1000' },
      stdio: 'ignore',
    });
    procs.push(relay);
    await waitFor(async () => (await fetch(`${base}/healthz`).catch(() => null))?.ok, 15000, 'the relay');
    for (const [n, owner] of [['alice', 'Alice Test'], ['bob', 'Bob Test']]) {
      const r = await rep(['join', `${base}/#key=${KEY}`, '--name', n, '--owner', owner, '--cwd', work]);
      assert.match(r.out, /joined/, r.out);
    }
    // alice's own Claude Code session: the MCP server it starts
    alice = mcpSession([REP, 'mcp', '--profile', 'alice'], envFor());
    procs.push(alice.p);
    await alice.request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: CLIENT }, 30000);
    alice.notify('notifications/initialized');
    let n = 100;
    alice.tool = (name, args = {}) => alice.request(++n, 'tools/call', { name, arguments: args }, 60000);
  });

  // #216: Windows drops a name's trailing dots and spaces, so "payload.exe." was saved as
  // payload.exe there, while sphere_get_file read its kind from "payload.exe." (none) and said
  // nothing about a program
  test("a name ending in dots or spaces: saved without them, everywhere, and named for what it is", async () => {
    for (const [sent, saved] of [['payload.exe.', 'payload.exe'], ['payload.exe ', 'payload (1).exe'], ['run-me.ps1 . .', 'run-me.ps1'], ['setup.msi...', 'setup.msi']]) {
      const out = text(await alice.tool('sphere_get_file', { file_id: await send(sent) }));
      assert.ok(out.startsWith(`Saved ${saved} `), `${JSON.stringify(sent)}: ${out}`);
      assert.ok(fs.existsSync(path.join(downloads, saved)), saved);
      const ext = path.extname(saved).slice(1);
      assert.ok(out.includes(`It's a .${ext} file: opening it can run code on this machine.`), `${JSON.stringify(sent)} is named for what it is\n${out}`);
    }
    // a name the agent picks (save_as) is read the same way
    const out = text(await alice.tool('sphere_get_file', { file_id: await send('notes.txt'), save_as: 'notes.cmd. ' }));
    assert.ok(out.startsWith('Saved notes.cmd '), out);
    assert.ok(out.includes("It's a .cmd file"), out);
    assert.deepEqual(fs.readdirSync(downloads).filter((f) => /[.\s]$/.test(f)), [], 'no name on disk ends in a dot or a space');
  });

  // #216: markDownloaded's Windows branch (the zone a browser gives a download) was never run
  test("Windows only: a downloaded file carries Windows' mark of the internet zone", { skip: !WIN && 'Windows only (CI runs it on windows-latest)' }, async () => {
    const out = text(await alice.tool('sphere_get_file', { file_id: await send('tool.exe.') }));
    const saved = /^Saved (\S+) /.exec(out)?.[1];
    assert.ok(saved && !/[.\s]$/.test(saved), out);
    const zone = fs.readFileSync(`${path.join(downloads, saved)}:Zone.Identifier`, 'utf8');
    assert.match(zone, /^\[ZoneTransfer\]\r?\nZoneId=3/);
  });
});

// ================================================================ CI

// #216: the windows-latest job ran test/windows-service.test.mjs alone, so none of the above ran there
test("CI's windows-latest job runs this file", () => {
  const ci = parseYaml(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'));
  const jobs = Object.values(ci.jobs).filter((j) => j['runs-on'] === 'windows-latest');
  assert.equal(jobs.length, 1);
  const runs = jobs[0].steps.map((s) => s.run || '');
  assert.ok(runs.includes('node --test test/ci-windows.test.mjs'), runs.join('\n'));
});

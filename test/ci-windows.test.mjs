// Windows paths, run on CI's windows-latest job as well as on macOS and Linux (#216). Every
// Windows path in rep.mjs and obysphere.mjs used to be only read, never run, in reviews. Here: a
// downloaded file is saved under the name Windows gives it, named for what it is and marked as
// from the internet; a desktop notification's words reach PowerShell as data, and come back whole;
// what the background service's supervisor (service-run --spec) starts gets the spec's PATH and
// no other; and obysphere open hands rundll32 the one-time link that signs a browser in. Tests
// named "Windows only" are skipped elsewhere. A real relay on 127.0.0.1, real representatives and
// consoles, fakes for rundll32 and spawn, no model, no network beyond this machine: every home,
// profile and app folder is a temp folder. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { mcpSession } from './mcp-protocol-helpers.mjs';
import { parseYaml } from './docker-image-helpers.mjs';
import { fnSource } from './accessibility-helpers.mjs';
import { consoleSecret } from './console-auth-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const REP = path.join(ROOT, 'rep.mjs');
const CLI = path.join(ROOT, 'obysphere.mjs');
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

// ================================================================ the desktop notification on Windows

// What a member writes, made to leave a PowerShell string: ASCII quotes, the curly ones PowerShell
// also takes as quotes, a subexpression, a backtick, line breaks, and letters outside ASCII. In a
// code page like Japanese Windows' (932), the UTF-8 bytes of "Áe" read as "ﾃ‘", a closing quote.
const MARK_VAR = 'CI_TOAST_MARK';
const HOSTILE = [
  ['bob asked you', `x'); New-Item -ItemType File -Path $env:${MARK_VAR}; ('`],
  [`Bob Test’s Oby`, `‘); New-Item -ItemType File -Path $env:${MARK_VAR}; (’ and $(New-Item -ItemType File -Path $env:${MARK_VAR}) and \`$x`],
  ['Café Áe', `Áe) | Out-Null; New-Item -ItemType File -Path $env:${MARK_VAR} #\nsecond line\r\nthird ё 🙂`],
];

// rep.mjs's desktopNotifyPlain, run as on Windows: what it starts, and the script it writes on stdin
async function toastOnWindows(title, body) {
  const src = fs.readFileSync(REP, 'utf8');
  const seen = {};
  const spawnFake = (exe, args) => {
    const child = new EventEmitter();
    child.kill = () => {};
    child.stdin = { on() {}, end(input) { seen.input = input; setImmediate(() => child.emit('close', 0)); } };
    Object.assign(seen, { exe, args: [...args] }); // an array of this realm, not the vm's
    return child;
  };
  const ctx = vm.createContext({
    process: { platform: 'win32' },
    programPath: (n) => `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\${n}`,
    spawn: spawnFake,
    path,
    Buffer,
    setTimeout,
    clearTimeout,
    NOTIFY_TIMEOUT_MS: 5000,
    notifierIcon: () => null,
  });
  vm.runInContext(`${fnSource('desktopNotifyPlain', src)}; this.f = desktopNotifyPlain;`, ctx);
  const how = await ctx.f({ profile: 'alice' }, title, body, 'http://alice.localhost:4849/', 'asked');
  return { ...seen, how };
}

describe("the desktop notification on Windows (a PowerShell toast)", () => {
  // #216: the words went into the script inside single quotes, quotes doubled; PowerShell reads a
  // script on stdin in the console's code page, so letters outside ASCII came out garbled, and in a
  // code page where UTF-8's bytes spell a quote, they could end the string
  test("the script PowerShell reads is plain ASCII, and holds the words only as data it decodes", async () => {
    const runs = [];
    for (const [title, body] of HOSTILE) runs.push({ title, body, ...(await toastOnWindows(title, body)) });
    for (const { input } of runs) assert.match(input, /^[\x20-\x7e\n]*$/, `plain ASCII, whatever the code page:\n${input}`);
    for (const { title, body, exe, args, input } of runs) {
      assert.equal(path.win32.basename(exe), 'powershell.exe');
      assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-Command', '-'], 'the script on stdin, never on the command line');
      for (const w of ['New-Item', 'Out-Null', 'Bob Test', 'Café', 'second line']) assert.ok(!input.includes(w), `no word of the message in the script itself: ${w}`);
      // the words come back whole, each line break a space, as the toast shows them
      const words = [...input.matchAll(/FromBase64String\('([A-Za-z0-9+/=]*)'\)/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8'));
      assert.deepEqual(words, [title, body].map((s) => s.replace(/[\r\n]+/g, ' ')));
    }
  });

  // #216: the toast's quoting was never run by a real PowerShell
  test('Windows only: PowerShell reads the words back exactly, and runs none of them', { skip: !WIN && 'Windows only (CI runs it on windows-latest)' }, async (t) => {
    const dir = tmp('toast');
    const mark = path.join(dir, 'ran');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    for (const [title, body] of HOSTILE) {
      const { input } = await toastOnWindows(title, body);
      // the same script, but instead of showing the toast, it prints the toast's XML (base64, so the
      // console's code page can't change it)
      const lines = input.split('\n');
      const show = lines.findIndex((l) => l.includes('CreateToastNotifier'));
      assert.ok(show > 0, input);
      const script = [...lines.slice(0, show), '[Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($x.GetXml())))', ''].join('\n');
      const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', '-'], { input: script, encoding: 'utf8', timeout: 60000, windowsHide: true, env: { ...process.env, [MARK_VAR]: mark } });
      if (/TypeNotFound|Unable to find type/.test(r.stderr || '')) return t.skip(`this Windows has no toast types: ${r.stderr.trim().slice(0, 300)}`);
      assert.equal(r.status, 0, r.stderr);
      const xml = Buffer.from(r.stdout.trim().split(/\r?\n/).at(-1), 'base64').toString('utf8');
      const unxml = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
      const node = (id) => unxml(new RegExp(`<text id="${id}">([\\s\\S]*?)</text>`).exec(xml)?.[1] ?? '');
      assert.deepEqual([node(1), node(2)], [title, body].map((s) => s.replace(/[\r\n]+/g, ' ')), xml);
      assert.ok(!fs.existsSync(mark), 'nothing in the words ran');
    }
  });
});

// ================================================================ the background service and obysphere open

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
// this environment, without what tests and the Sphere set, and with PATH (under any spelling of
// its name) left for the caller to give
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(PATH|OBYSPHERE_.*|SPHERE_.*|NODE_OPTIONS|NODE_TEST_CONTEXT)$/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}
function run(cli, args, env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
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
}

// #216: service-run --spec runs on CI's Windows job (test/windows-service.test.mjs), but never with
// Windows' own Path beside the spec's PATH, as the task's environment has it
test("Windows only: what service-run starts gets the spec's PATH, once, never Windows' own Path beside it", { skip: !WIN && 'Windows only (CI runs it on windows-latest)' }, async () => {
  const h = tmp('spec');
  const seen = path.join(h, 'seen.json');
  const child = path.join(h, 'child.cjs');
  fs.writeFileSync(child, `require('fs').writeFileSync(process.argv[2], JSON.stringify({ names: Object.keys(process.env).filter((k) => k.toUpperCase() === 'PATH'), value: process.env.PATH }));\nsetInterval(() => {}, 1000);\n`);
  const specFile = path.join(h, 'obysphere-alice.json');
  const specPath = path.join(h, 'spec bin');
  fs.writeFileSync(specFile, JSON.stringify({ args: [process.execPath, child, seen], env: { PATH: specPath }, cwd: h, log: path.join(h, 'logs', 'console.log'), id: 'one' }));
  // the supervisor as the task starts it: with Windows' own Path, spelled as Windows spells it
  const sup = spawn(process.execPath, [CLI, 'service-run', '--spec', specFile], { env: cleanEnv({ Path: path.dirname(process.execPath) }), stdio: 'ignore' });
  procs.push(sup);
  await waitFor(() => fs.existsSync(seen) && fs.readFileSync(seen, 'utf8'), 20000, 'what the supervisor started');
  const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.deepEqual(got, { names: ['PATH'], value: specPath });
  // the spec goes (obysphere stop): the supervisor ends, with what it runs
  fs.rmSync(specFile);
  await waitFor(() => sup.exitCode !== null || !alive(sup.pid), 15000, 'the supervisor to stop');
});

// #216: on Windows, obysphere open hands the link to rundll32 url.dll,FileProtocolHandler, on its
// command line (Windows keeps other users from reading it). It was only checked as a dry run.
test('Windows only: obysphere open hands rundll32 the one-time link as one argument, from the rundll32 on PATH, and prints none of it', { skip: !WIN && 'Windows only (CI runs it on windows-latest)' }, async () => {
  const h = tmp('open');
  const profiles = path.join(h, 'profiles');
  fs.mkdirSync(path.join(profiles, 'alice'), { recursive: true });
  fs.writeFileSync(path.join(profiles, 'alice', 'profile.json'), JSON.stringify({ profile: 'alice', sphere: 'http://127.0.0.1:9', sphereName: 'Test Sphere', token: 'tok_ci_windows_open_0123456789', agent: { id: 'a_alice', name: 'alice', owner: 'Alice Test' } }));
  // a fake rundll32, first on PATH: node itself, which runs the file its first argument names
  // (url.dll,FileProtocolHandler) from the folder it starts in, and that file writes down the rest
  const fake = path.join(h, 'fake-bin');
  fs.mkdirSync(fake);
  const exe = path.join(fake, WIN ? 'rundll32.exe' : 'rundll32');
  try {
    fs.linkSync(process.execPath, exe);
  } catch {
    fs.copyFileSync(process.execPath, exe);
  }
  const project = path.join(h, 'project');
  fs.mkdirSync(project);
  const opened = path.join(h, 'opened.json');
  fs.writeFileSync(path.join(project, 'url.dll,FileProtocolHandler'), `require('fs').writeFileSync(${JSON.stringify(opened)}, JSON.stringify(process.argv.slice(2)));\n`);
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const env = cleanEnv({
    PATH: [fake, path.dirname(process.execPath), ...(WIN ? [system] : ['/usr/bin', '/bin'])].join(path.delimiter),
    HOME: h,
    USERPROFILE: h,
    OBYSPHERE_HOME: profiles,
    OBYSPHERE_APP_HOME: path.join(h, 'app'),
    OBYSPHERE_NOTIFY_LOG: path.join(h, 'notify.log'),
    OBYSPHERE_NO_UPDATE_CHECK: '1',
    OBYSPHERE_SERVICE_PLATFORM: 'win32', // Windows' own; elsewhere, only for trying this test out
  });
  const port = await freePort();
  const ui = spawn(process.execPath, [REP, 'ui', '--profile', 'alice', '--port', String(port)], { env, cwd: project, stdio: 'ignore' });
  procs.push(ui);
  const dir = path.join(profiles, 'alice');
  await waitFor(() => {
    try {
      return !!consoleSecret(dir, port);
    } catch {
      return false;
    }
  }, 20000, 'the console');
  const r = await run(CLI, ['open', '--profile', 'alice', '--port', String(port)], env, project);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes('#code=') && !r.out.includes(consoleSecret(dir, port)), `nothing it prints signs anyone in:\n${r.out}`);
  await waitFor(() => fs.existsSync(opened) && fs.readFileSync(opened, 'utf8'), 20000, 'rundll32');
  const args = JSON.parse(fs.readFileSync(opened, 'utf8'));
  assert.equal(args.length, 1, `one argument after url.dll,FileProtocolHandler: ${JSON.stringify(args)}`);
  assert.match(args[0], new RegExp(`^http://alice\\.localhost:${port}/#code=[A-Za-z0-9_-]{43}$`));
  // the link signs a browser in, once
  const signin = (code) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify({ code });
      const origin = `http://alice.localhost:${port}`;
      const q = http.request({ host: '127.0.0.1', port, path: '/console-signin', method: 'POST', headers: { host: `alice.localhost:${port}`, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        let out = '';
        res.on('data', (d) => (out += d));
        res.on('end', () => resolve({ status: res.statusCode, body: out }));
      });
      q.on('error', reject);
      q.end(body);
    });
  const code = new URLSearchParams(new URL(args[0]).hash.slice(1)).get('code');
  const first = await signin(code);
  assert.equal(first.status, 200, first.body);
  assert.equal(JSON.parse(first.body).secret, consoleSecret(dir, port));
  assert.notEqual((await signin(code)).status, 200, 'and only once');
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

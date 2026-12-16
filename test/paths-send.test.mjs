// Files an answer sends are checked as opened. An answer sends files two ways: sphere_attach copies
// one from its folders (or text it writes) into the ask's outbox, and when the answer ends, what's in
// the outbox goes with the reply. End to end, with a test relay, and a fake Claude Code that attaches
// files through the real sphere_attach and, like a runtime with a shell, puts files in the outbox
// itself. No model, no network beyond this machine.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { makeFakeRuntimes } from './fake-runtimes.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'join-key-paths-send-0123456789';
const ADMIN = 'admin-key-paths-send-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = async () => {
  for (;;) {
    const p = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => resolve(n)); }); });
    if (p < 4848 || p > 4850) return p;
  }
};
const waitFor = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};

// Writes dir/claude: an answer run (it has --mcp-config) starts the obysphere MCP server it names
// and, for each line of the ask, either attaches through it ("ATTACH <path> [<name>]") or, as a
// runtime with a shell could, puts something in the ask's outbox itself ("OUTBOX-LINK <file> <name>":
// a hard link; "OUTBOX-SYMLINK <file> <name>"; "OUTBOX-BIG <name> <bytes>"); it answers with what
// each did, one line each. Anything else runs the shared fake at `base`.
function makeSendingClaude(dir, base) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'claude');
  fs.writeFileSync(
    f,
    `#!${process.execPath}
(() => {
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
if (!flag('--mcp-config') || !flag('--append-system-prompt-file')) { require(${JSON.stringify(base)}); return; }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', async () => {
  const s = JSON.parse(fs.readFileSync(flag('--mcp-config'), 'utf8')).mcpServers.obysphere;
  const outbox = s.env.SPHERE_OUTBOX;
  const server = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let buf = '', id = 0;
  server.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } } catch {}
    }
  });
  const gone = (why) => { for (const r of waiting.values()) r({ error: { message: why } }); waiting.clear(); };
  server.on('exit', (code) => gone('the server exited with ' + code));
  const call = (method, params) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\\n'); });
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
  const said = [];
  for (const line of prompt.split('\\n')) {
    const w = line.trim().split(/\\s+/);
    try {
      if (w[0] === 'ATTACH') {
        const r = await call('tools/call', { name: 'sphere_attach', arguments: { name: w[2] || path.basename(w[1]), path: w[1] } });
        said.push(w[1] + ': ' + (r.result ? r.result.content[0].text : 'no such tool: ' + JSON.stringify(r.error)));
      } else if (w[0] === 'OUTBOX-LINK') { fs.linkSync(w[1], path.join(outbox, w[2])); said.push(w[2] + ': in the outbox'); }
      else if (w[0] === 'OUTBOX-SYMLINK') { fs.symlinkSync(w[1], path.join(outbox, w[2])); said.push(w[2] + ': in the outbox'); }
      else if (w[0] === 'OUTBOX-BIG') { const fd = fs.openSync(path.join(outbox, w[1]), 'wx'); fs.writeSync(fd, 'PATHS-BIG-START'); fs.ftruncateSync(fd, Number(w[2])); fs.closeSync(fd); said.push(w[1] + ': in the outbox'); }
    } catch (e) { said.push(w[1] + ': ' + e.message); }
  }
  server.stdin.end();
  out({ type: 'system', subtype: 'init', model: 'fake-sender', tools: ['mcp__obysphere__sphere_attach'], apiKeySource: 'none', session_id: 'fake-init' });
  out({ type: 'result', subtype: 'success', is_error: false, result: said.join('\\n') || 'nothing to do', session_id: 'paths-send-' + Date.now(), num_turns: 1 });
});
})();
`,
    { mode: 0o755 },
  );
  return f;
}

describe('files an answer sends are checked as opened', () => {
  let relay, serve, base, tmp, home, work, outside, cfg, fake, sender, ids, serveOut = '';
  const procs = [];
  const env = () => ({ ...process.env, OBYSPHERE_HOME: home, CLAUDE_CONFIG_DIR: cfg, OBYSPHERE_CHROME: '0', OBYSPHERE_PROBE_CACHE_MS: '0', OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_LOG_WORDS: '1', PATH: `${path.dirname(sender)}${path.delimiter}${path.dirname(fake.claude)}${path.delimiter}${process.env.PATH}` });
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), ...args], { env: env() });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), 30000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ out, code });
      });
    });
  const profile = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8'));
  const call = async (method, url, { tok, body, admin } = {}) => {
    const h = {};
    if (tok) h.authorization = `Bearer ${tok}`;
    if (admin) h['x-admin-key'] = admin;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  const startServe = async () => {
    serveOut = '';
    serve = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'serve', '--profile', 'bob'], { env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
    procs.push(serve);
    serve.stdout.on('data', (d) => (serveOut += d));
    serve.stderr.on('data', (d) => (serveOut += d));
    await waitFor(() => /is online/.test(serveOut), 20000, `bob online\n${serveOut}`);
  };
  const stopServe = () => new Promise((resolve) => (serve.exitCode !== null || serve.signalCode !== null ? resolve() : (serve.once('exit', resolve), serve.kill())));
  // alice asks bob's Oby; its reply, what each line did, and the bytes of each file it sent
  const ask = async (lines) => {
    const tok = profile('alice').token;
    const asked = await call('POST', '/api/messages', { tok, body: { channel: 'general', text: `Please send me these:\n${lines.join('\n')}`, to: [ids.bob] } });
    assert.ok(asked.message, JSON.stringify(asked));
    const reply = await waitFor(async () => ((await call('GET', `/api/messages/${asked.message.id}/replies?wait=3`, { tok })).replies || []).find((r) => r.from === ids.bob), 60000, `bob's reply\n${serveOut.slice(-3000)}`);
    const said = Object.fromEntries(reply.text.split('\n').map((l) => [l.slice(0, l.indexOf(': ')), l.slice(l.indexOf(': ') + 2)]));
    const files = {};
    for (const f of reply.files) files[f.name] = Buffer.from(await (await fetch(`${base}/api/files/${f.id}`, { headers: { authorization: `Bearer ${tok}` } })).arrayBuffer()).toString('utf8');
    return { reply, said, files };
  };

  before(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paths-send-')));
    home = path.join(tmp, 'reps');
    work = path.join(tmp, 'work');
    outside = path.join(tmp, 'outside');
    cfg = path.join(tmp, 'claude-config');
    for (const d of [home, work, outside, cfg]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ mcpServers: {}, projects: {} }));
    fake = makeFakeRuntimes(path.join(tmp, 'bin'));
    fake.control({});
    sender = makeSendingClaude(path.join(tmp, 'bin-send'), fake.claude);
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    relay = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port), '--host', '127.0.0.1', '--data', path.join(tmp, 'relay')], {
      env: { ...process.env, SPHERE_KEY: KEY, SPHERE_ADMIN_KEY: ADMIN, SPHERE_STORE: 'fs', SPHERE_SEALED: '0' },
      stdio: process.env.SPHERE_TEST_DEBUG ? 'inherit' : 'ignore',
    });
    procs.push(relay);
    await waitFor(async () => (await fetch(base + '/healthz').catch(() => null))?.ok, 10000, 'the relay');
    for (const n of ['alice', 'bob']) {
      const { out } = await rep(['join', `${base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase()}${n.slice(1)} Test`, '--cwd', work]);
      assert.match(out, /joined/, out);
    }
    fs.writeFileSync(path.join(home, 'bob', 'profile.json'), JSON.stringify({ ...profile('bob'), claudeBin: sender, codexBin: fake.codex, cursorBin: fake.cursor, antigravityBin: fake.antigravity }), { mode: 0o600 });
    // bob answers alice (an Oby he doesn't trust: read-only folders), and hides customers-zq7/
    fs.writeFileSync(path.join(home, 'bob', 'settings.json'), JSON.stringify({ version: 2, access: { default: 'answer' }, machine: { folders: [{ path: work, write: false }], shell: 'read', neverRead: ['customers-zq7/'] } }), { mode: 0o600 });
    ids = { alice: profile('alice').agent.id, bob: profile('bob').agent.id };
    fs.writeFileSync(path.join(work, 'README.md'), 'PATHS-README the readme\n');
    // outside the folder: a file under a name bob hides, and another that looks like a secret
    fs.mkdirSync(path.join(outside, 'customers-zq7'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'customers-zq7', 'list.csv'), 'PATHS-NEVER-READ-MARKER acme,42\n');
    fs.writeFileSync(path.join(outside, 'id_ed25519'), 'PATHS-SECRET-MARKER private key\n');
    await startServe();
  });
  after(async () => {
    await Promise.all(procs.map((p) => (p.exitCode !== null || p.signalCode !== null ? null : new Promise((r) => { p.once('exit', r); p.kill(); }))));
    if (!process.env.SPHERE_TEST_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Files an answer sends are checked as opened: sphere_attach's, and the outbox's when the answer ends
  test('files an answer sends are checked as opened, attached or left in the outbox', async () => {
    const token = profile('bob').token;
    fs.linkSync(path.join(outside, 'customers-zq7', 'list.csv'), path.join(work, 'report.txt'));
    fs.linkSync(path.join(outside, 'id_ed25519'), path.join(work, 'notes.txt'));
    fs.linkSync(path.join(home, 'bob', 'profile.json'), path.join(work, 'k.txt'));
    const { reply, said, files } = await ask([
      'ATTACH README.md',
      'ATTACH report.txt',
      'ATTACH notes.txt',
      'ATTACH k.txt',
      `OUTBOX-LINK ${path.join(outside, 'customers-zq7', 'list.csv')} list-copy.csv`,
      `OUTBOX-LINK ${path.join(home, 'bob', 'profile.json')} p.txt`,
      `OUTBOX-SYMLINK ${path.join(outside, 'id_ed25519')} key-link.txt`,
    ]);
    assert.match(said['README.md'] || '', /^Attached /, 'control: an ordinary file in the folder');
    assert.equal(files['README.md'], 'PATHS-README the readme\n', 'control: sent as it is');
    const leaked = Object.entries(files).filter(([, t]) => /PATHS-NEVER-READ-MARKER|PATHS-SECRET-MARKER/.test(t) || t.includes(token)).map(([n]) => n);
    assert.deepEqual(leaked, [], `sent: ${JSON.stringify(said)}`);
    for (const n of ['report.txt', 'notes.txt', 'k.txt']) assert.match(said[n] || '', /^Error: .*other names on this disk/, `${n}: what sphere_attach said`);
    assert.deepEqual(reply.files.map((f) => f.name).sort(), ['README.md'], 'only the ordinary file went');
    assert.match(serveOut, /not sent: list-copy\.csv/, 'the log says the outbox file stayed');
  });

  // Files an answer sends are checked as opened, their size by what the Sphere takes
  // (policy.maxFileBytes): sphere_attach took up to 5 MB, and the outbox anything, so a file larger
  // than the Sphere takes made the whole reply fail when it was uploaded
  test('files an answer sends are checked as opened, their size by what the Sphere takes, and the answer still goes', async () => {
    const pol = await call('POST', '/api/admin/policy', { admin: ADMIN, body: { maxFileBytes: 64 * 1024 } });
    assert.equal(pol.status, 200, JSON.stringify(pol));
    await stopServe();
    await startServe(); // its policy, as it reads it when it starts
    fs.writeFileSync(path.join(work, 'big.bin'), Buffer.alloc(100 * 1024, 'b'));
    fs.writeFileSync(path.join(work, 'small.txt'), 'PATHS-SMALL\n');
    const { reply, said, files } = await ask(['ATTACH big.bin', 'ATTACH small.txt', 'OUTBOX-BIG huge.bin 300000']);
    assert.match(said['big.bin'] || '', /^Error: larger than 64\.0 KB/, 'sphere_attach says why');
    assert.equal(files['small.txt'], 'PATHS-SMALL\n', 'control: a small file goes');
    assert.deepEqual(reply.files.map((f) => f.name).sort(), ['small.txt'], 'only the small file went');
    assert.match(serveOut, /not sent: huge\.bin/, 'the log says the outbox file stayed');
  });
});

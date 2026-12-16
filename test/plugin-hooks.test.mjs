// The plugin's PreToolUse guard as an mcp_tool hook (#273): hooks.json has Claude Code call
// obysphere_guard on the plugin's own MCP server (scripts/mcp.mjs), which answers it in its own
// process with the guard's judge() (scripts/guard.mjs), so no program starts for each tool call,
// and the hook fails closed ("onFailure": "block", Claude Code 2.1.334 or newer). The server is a
// relay in front of `rep.mjs mcp`: every other line goes through as it came, both ways, and the
// guard is never listed. A call the guard can't judge, or an error of its own, is refused.
// SessionStart stays a command hook: Claude Code has no mcp_tool hooks there. No network, and no
// real Claude Code: its interpolation of the hook's input is written out below, as read from its
// 2.1.334 bundle. `npm test`.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pluginServers } from './mcpb-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'obysphere');
const SCRIPTS = path.join(PLUGIN, 'scripts');
const MCP = path.join(SCRIPTS, 'mcp.mjs');
const GUARD = path.join(SCRIPTS, 'guard.mjs');
const POSIX = process.platform !== 'win32';
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const hooksJson = () => readJson(path.join(PLUGIN, 'hooks', 'hooks.json')).hooks;
const preToolUse = () => hooksJson().PreToolUse.flatMap((g) => g.hooks);

// Claude Code's interpolation of an mcp_tool hook's input (2.1.334): in each string value, ${a.b}
// is the hook input's value at that path, an object as its JSON, "" when it isn't there; objects
// and arrays are walked
function interpolate(tpl, input) {
  const at = (p) => p.split('.').reduce((v, k) => (v && typeof v === 'object' && !Array.isArray(v) ? v[k] : undefined), input);
  if (typeof tpl === 'string')
    return tpl.replace(/\$\{([a-zA-Z_][a-zA-Z0-9_.]*)\}/g, (_, p) => {
      const v = at(p);
      return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    });
  if (Array.isArray(tpl)) return tpl.map((x) => interpolate(x, input));
  if (tpl && typeof tpl === 'object') return Object.fromEntries(Object.entries(tpl).map(([k, v]) => [k, interpolate(v, input)]));
  return tpl;
}
// what Claude Code sends the plugin's server for a tool call of Claude's
const guardArgs = (tool_name, tool_input, cwd) => interpolate(preToolUse()[0].input, { session_id: 's', hook_event_name: 'PreToolUse', tool_name, tool_input, cwd, permission_mode: 'default' });

// a fake CLI (rep.mjs): FAKE_MODE=cat copies stdin to stdout byte for byte, and keeps what it got
// in FAKE_SEEN; mcp answers as an MCP server with tools of its own (its tool "crash" exits 2
// without answering); half writes half a line, says so in FAKE_SEEN, and the rest once a line
// "go" comes; fail says an error (and a token) on stderr and exits 1 at once, as rep.mjs does with
// a damaged profile; deaf closes its stdin and stdout, says so in FAKE_SEEN, and keeps running
const FAKE_REP = `
import fs from 'node:fs';
const mode = process.env.FAKE_MODE || 'cat';
const seen = process.env.FAKE_SEEN;
if (mode === 'fail') {
  process.stderr.write('\\x1b[31merror:\\x1b[0m the profile\\'s Sphere address is not a link: undefined\\n');
  process.stderr.write('token=' + 'tok_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4\\n');
  process.exit(1);
} else if (mode === 'deaf') {
  fs.closeSync(0);
  fs.closeSync(1);
  fs.writeFileSync(seen, 'deaf');
  setInterval(() => {}, 1000);
} else if (mode === 'cat') {
  process.stdin.on('data', (d) => { if (seen) fs.appendFileSync(seen, d); process.stdout.write(d); });
  process.stdin.on('end', () => process.exit(Number(process.env.FAKE_EXIT || 0)));
} else if (mode === 'half') {
  process.stdout.write('{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"', () => fs.writeFileSync(seen, 'half'));
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; if (buf.includes('go\\n')) process.stdout.write('the rest"}}\\n'); });
  process.stdin.on('end', () => process.exit(0));
} else {
  const LIST = ${JSON.stringify(JSON.stringify({ tools: [{ name: 'sphere_agents', description: 'List the agents.', inputSchema: { type: 'object', properties: {} } }] }))};
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (seen) fs.appendFileSync(seen, JSON.stringify(m) + '\\n');
      if (m.id === undefined) continue;
      if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'obysphere', version: '0' } } }) + '\\n');
      else if (m.method === 'tools/call' && m.params.name === 'crash') process.exit(2);
      else if (m.method === 'tools/list') process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(m.id) + ',"result":' + LIST + '}\\n');
      else if (m.method === 'tools/call' && m.params.name === 'sphere_agents') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'alice, bob' }] } }) + '\\n');
      else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } }) + '\\n');
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
`;

const temps = [];
const started = [];
after(() => {
  for (const p of started) {
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    for (const s of [p.stdin, p.stdout, p.stderr]) s.destroy();
  }
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

// a computer: empty PATH, home, install and profile folders; a project folder to work in
function computer({ install = true, join = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'obysphere-hooks-')));
  temps.push(dir);
  const d = { dir, bin: path.join(dir, 'bin'), home: path.join(dir, 'home'), app: path.join(dir, 'app'), profiles: path.join(dir, 'profiles'), project: path.join(dir, 'project'), seen: path.join(dir, 'seen') };
  for (const k of ['bin', 'home', 'app', 'profiles', 'project']) fs.mkdirSync(d[k], { recursive: true });
  fs.writeFileSync(path.join(d.project, 'notes.md'), '# notes\n');
  d.env = { PATH: d.bin, HOME: d.home, USERPROFILE: d.home, OBYSPHERE_APP_HOME: d.app, OBYSPHERE_HOME: d.profiles, FAKE_SEEN: d.seen };
  if (!POSIX) d.env.SystemRoot = process.env.SystemRoot;
  if (install) {
    fs.mkdirSync(path.join(d.app, 'current'), { recursive: true });
    fs.writeFileSync(path.join(d.app, 'current', 'rep.mjs'), FAKE_REP);
  }
  if (join) {
    fs.mkdirSync(path.join(d.profiles, 'alice'), { recursive: true });
    fs.writeFileSync(path.join(d.profiles, 'alice', 'profile.json'), '{}');
  }
  return d;
}

// the plugin's MCP server, spoken to as Claude Code does: one JSON-RPC message a line. raw: every
// byte of its stdout
function startMcp(env, { script = MCP, cwd } = {}) {
  const p = spawn(process.execPath, [script], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  started.push(p);
  p.stdin.on('error', () => {});
  const chunks = [];
  const lines = [];
  let waiters = [];
  let buf = '';
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  const check = () => {
    const hits = waiters.filter((w) => w.match());
    waiters = waiters.filter((w) => !hits.includes(w));
    for (const w of hits) w.resolve();
  };
  p.stdout.on('data', (d) => {
    chunks.push(d);
    buf += d.toString('latin1');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push(Buffer.from(buf.slice(0, i), 'latin1').toString('utf8'));
      buf = buf.slice(i + 1);
    }
    check();
  });
  const until = (match, what) =>
    new Promise((resolve, reject) => {
      if (match()) return resolve();
      const t = setTimeout(() => reject(new Error(`no ${what} within 15 s; stdout: ${lines.join(' | ').slice(0, 2000)}; stderr: ${err}`)), 15000);
      waiters.push({ match, resolve: () => (clearTimeout(t), resolve()) });
    });
  const answerTo = async (id) => {
    const find = () => lines.find((l) => {
      try {
        return JSON.parse(l).id === id;
      } catch {
        return false;
      }
    });
    await until(() => find(), `answer to ${id}`);
    return JSON.parse(find());
  };
  const send = (o) => p.stdin.write(typeof o === 'string' || Buffer.isBuffer(o) ? o : JSON.stringify(o) + '\n');
  const request = (id, method, params = {}) => (send({ jsonrpc: '2.0', id, method, params }), answerTo(id));
  const exited = new Promise((resolve) => p.on('close', (code, signal) => resolve({ code, signal })));
  return { p, lines, raw: () => Buffer.concat(chunks), send, request, answerTo, until, exited, end: () => p.stdin.end() };
}

// the guard's answer, as the hook gets it: the tool's text, parsed
async function callGuard(m, id, args) {
  const r = await m.request(id, 'tools/call', { name: 'obysphere_guard', arguments: args });
  assert.ok(r.result, JSON.stringify(r));
  assert.equal(r.result.isError, undefined, 'an answer, not an error');
  assert.equal(r.result.content.length, 1);
  assert.equal(r.result.content[0].type, 'text');
  return JSON.parse(r.result.content[0].text);
}
const isDeny = (a) => a?.hookSpecificOutput?.permissionDecision === 'deny' && a.hookSpecificOutput.hookEventName === 'PreToolUse';

// the plugin's scripts, with guard.mjs replaced by the source given (REAL: the real one, to
// import from); the copied mcp.mjs, to run
const REAL = JSON.stringify(pathToFileURL(GUARD).href);
function withGuard(c, source) {
  const scripts = path.join(c.dir, 'scripts');
  fs.mkdirSync(scripts);
  for (const f of ['mcp.mjs', 'find-cli.mjs']) fs.copyFileSync(path.join(SCRIPTS, f), path.join(scripts, f));
  fs.writeFileSync(path.join(scripts, 'guard.mjs'), source);
  return path.join(scripts, 'mcp.mjs');
}
const waitFor = async (what, ok) => {
  for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(ok(), what);
};

// the same call, to guard.mjs run as a command hook
function commandHook(env, tool_name, tool_input, cwd) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name, tool_input, cwd }), encoding: 'utf8', env, timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}

// ================================================================ hooks.json

describe('hooks.json: the guard is an mcp_tool hook on the plugin’s own server', () => {
  test('PreToolUse starts no process: no command hook, one mcp_tool hook', () => {
    const pre = hooksJson().PreToolUse;
    assert.equal(pre.length, 1);
    const hooks = preToolUse();
    assert.deepEqual(hooks.map((h) => h.type), ['mcp_tool']);
    assert.ok(!hooks.some((h) => h.type === 'command' || 'command' in h || 'args' in h), 'no program to start');
    // every tool (#258): Claude Code's "*" matches each tool's name, its MCP tools' and one a later
    // version adds (Monitor and PowerShell weren't named), and the guard judges each call by its
    // fields. A skill's inline shell command has a hook of its own, the same guard
    assert.equal(pre[0].matcher, '*');
    const skill = hooksJson().PreSkillShellCommand;
    assert.equal(skill.length, 1);
    assert.equal(skill[0].matcher, '*');
    const [s] = skill[0].hooks;
    const [h] = hooks;
    assert.deepEqual([s.type, s.server, s.tool, s.onFailure, s.timeout], [h.type, h.server, h.tool, h.onFailure, h.timeout]);
    assert.deepEqual(s.input, { hook_event_name: '${hook_event_name}', tool_name: '${tool_name}', cwd: '${cwd}', tool_input: { command: '${tool_input.command}' } });
  });

  test('its shape is what Claude Code 2.1.334 takes, and it fails closed', () => {
    const [h] = preToolUse();
    // the mcp_tool hook's fields in 2.1.334: no other
    for (const k of Object.keys(h)) assert.ok(['type', 'server', 'tool', 'input', 'if', 'timeout', 'onFailure', 'statusMessage', 'once'].includes(k), `unknown field ${k}`);
    // a plugin's own server is plugin:<plugin>:<its name>, matched exactly; the plugin's one server
    // is its bundle's, named by the bundle's manifest (test/plugin-mcpb.test.mjs)
    const manifest = readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json'));
    const unpackTo = fs.mkdtempSync(path.join(os.tmpdir(), 'oby-hooks-'));
    let servers;
    try {
      servers = Object.keys(pluginServers(PLUGIN, { unpackTo }));
    } finally {
      fs.rmSync(unpackTo, { recursive: true, force: true });
    }
    assert.deepEqual(servers, ['obysphere']);
    assert.equal(h.server, `plugin:${manifest.name}:${servers[0]}`);
    assert.equal(h.tool, 'obysphere_guard');
    assert.equal(h.onFailure, 'block');
    assert.equal(typeof h.timeout, 'number');
    assert.ok(h.timeout > 5 && h.timeout <= 30, 'room for the server to finish connecting, and short');
    assert.ok(h.input && typeof h.input === 'object' && !Array.isArray(h.input));
    // every placeholder is one Claude Code fills in, from the hook's input
    const placeholders = [];
    const walk = (v) => (typeof v === 'string' ? placeholders.push(...[...v.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1])) : v && typeof v === 'object' ? Object.values(v).forEach(walk) : null);
    walk(h.input);
    for (const p of placeholders) assert.match(p, /^(?:hook_event_name|tool_name|cwd|tool_input\.[A-Za-z_]+)$/, p);
    assert.deepEqual(Object.keys(h.input).sort(), ['cwd', 'hook_event_name', 'tool_input', 'tool_name']);
    assert.equal(h.input.hook_event_name, '${hook_event_name}');
    assert.equal(h.input.tool_name, '${tool_name}');
    assert.equal(h.input.cwd, '${cwd}');
  });

  test('it passes every field of a tool call the guard reads, each by itself (no Write body)', () => {
    const src = fs.readFileSync(GUARD, 'utf8');
    const body = src.slice(src.indexOf('function pathsOf('));
    const reads = [...new Set([...body.matchAll(/\bt\.([A-Za-z_]+)\b/g)].map((m) => m[1]))].sort();
    assert.ok(reads.length >= 7, reads.join());
    const ti = preToolUse()[0].input.tool_input;
    assert.deepEqual(Object.keys(ti).sort(), reads);
    for (const k of reads) assert.equal(ti[k], `\${tool_input.${k}}`);
  });

  test('SessionStart stays a command hook (Claude Code has no mcp_tool hooks there), in exec form', () => {
    const starts = hooksJson().SessionStart.flatMap((g) => g.hooks);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].type, 'command');
    assert.equal(starts[0].command, 'node');
    assert.deepEqual(starts[0].args, ['${CLAUDE_PLUGIN_ROOT}/scripts/session-start.mjs']);
  });

  test('the plugin asks for Claude Code 2.1.334 or newer, the first to fail an mcp_tool hook closed', () => {
    const manifest = readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json'));
    assert.deepEqual(manifest.engines, { 'claude-code': '>=2.1.334' });
    const readme = fs.readFileSync(path.join(PLUGIN, 'README.md'), 'utf8');
    assert.ok(/Claude Code 2\.1\.334 or newer/.test(readme), 'the README says which Claude Code it needs');
    assert.ok(/isn't enforced for a plugin loaded with `--plugin-dir`/.test(readme), 'and that a plugin loaded by hand is not held to it');
  });
});

// ================================================================ the relay

describe('the MCP server answers the guard itself, and relays the rest', () => {
  test('the guard is answered without reaching the CLI, and never listed', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'mcp' });
    const list = await m.request(1, 'tools/list');
    assert.deepEqual(list.result.tools.map((t) => t.name), ['sphere_agents']);
    // the CLI's own line, as it wrote it
    assert.equal(m.lines.find((l) => l.includes('"id":1')), '{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"sphere_agents","description":"List the agents.","inputSchema":{"type":"object","properties":{}}}]}}');
    assert.deepEqual((await m.request(2, 'tools/call', { name: 'sphere_agents', arguments: {} })).result, { content: [{ type: 'text', text: 'alice, bob' }] });
    const denied = await callGuard(m, 3, guardArgs('Read', { file_path: path.join(c.profiles, 'alice', 'profile.json') }, c.project));
    assert.ok(isDeny(denied), JSON.stringify(denied));
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /^Obysphere's guard: .*the person's to decide/);
    assert.deepEqual(await callGuard(m, 4, guardArgs('Read', { file_path: path.join(c.project, 'notes.md') }, c.project)), {});
    // a string id too, and another tool that names the guard in its words goes to the CLI
    assert.deepEqual(await callGuard(m, 'g-5', guardArgs('Bash', { command: 'git status' }, c.project)), {});
    assert.equal((await m.request(6, 'tools/call', { name: 'sphere_ask', arguments: { message: 'what is obysphere_guard?' } })).error.code, -32602);
    m.end();
    assert.deepEqual(await m.exited, { code: 0, signal: null });
    const seen = fs.readFileSync(c.seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(seen.map((x) => x.id), [1, 2, 6], 'the CLI got every line but the guard calls');
  });

  test('every other line goes through byte for byte, both ways: notifications, junk, CRLF, bytes that are not UTF-8, a 3 MB line', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'cat' });
    const big = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'sphere_post', arguments: { message: 'x'.repeat(3 * 1024 * 1024) } } });
    const parts = [
      Buffer.from('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'),
      Buffer.from('not json at all\n'),
      Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\r\n'),
      Buffer.concat([Buffer.from('{"bytes":"'), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from('"}\n')]),
      Buffer.from('\n'),
      Buffer.from(big + '\n'),
      Buffer.from('[{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"obysphere_guard"}}]\n'),
    ];
    const sent = Buffer.concat(parts);
    // in pieces that cut lines anywhere
    for (let i = 0; i < sent.length; i += 65521) m.send(sent.subarray(i, i + 65521));
    await m.until(() => m.raw().length >= sent.length, 'every byte back');
    assert.ok(m.raw().equals(sent), 'what came back is what went');
    m.end();
    assert.deepEqual(await m.exited, { code: 0, signal: null });
    assert.ok(fs.readFileSync(c.seen).equals(sent), 'the CLI got exactly those bytes');
  });

  test('a guard answer never lands inside a line the CLI is still writing', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'half' });
    for (let i = 0; i < 300 && !fs.existsSync(c.seen); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(c.seen), 'the CLI wrote half a line');
    assert.deepEqual(await callGuard(m, 1, guardArgs('Bash', { command: 'ls' }, c.project)), {});
    m.send('go\n');
    await m.until(() => m.lines.length >= 2, 'the CLI’s line');
    assert.deepEqual(JSON.parse(m.lines[1]), { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'the rest' } });
    m.end();
    await m.exited;
  });

  test('stdin closed: the CLI ends, and its exit code is this one’s', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'cat', FAKE_EXIT: '7' });
    m.send('{"jsonrpc":"2.0","method":"x"}\n');
    await m.until(() => m.lines.length === 1, 'the echo');
    m.end();
    assert.deepEqual(await m.exited, { code: 7, signal: null });
  });
});

// ================================================================ the guard's answers

describe('the guard’s answers: deny, allow, and deny when it can’t judge', () => {
  test('the same answers as guard.mjs run as a command hook, through Claude Code’s interpolation', async () => {
    const c = computer();
    fs.mkdirSync(path.join(c.home, '.obysphere', 'bob', 'instruments'), { recursive: true });
    fs.writeFileSync(path.join(c.home, '.obysphere', 'bob', 'keys.json'), '{}');
    const cases = [
      ['Read', { file_path: path.join(c.profiles, 'alice', 'profile.json') }],
      ['Read', { file_path: '~/.obysphere/bob/keys.json' }],
      ['Read', { file_path: path.join(c.project, 'notes.md') }],
      ['Read', { file_path: path.join(c.home, '.obysphere', 'bob', 'instruments', 'explain.md') }],
      ['Write', { file_path: path.join(c.profiles, 'alice', 'settings.json'), content: '{"access":{}}' }],
      ['Write', { file_path: path.join(c.project, 'new.md'), content: 'x'.repeat(100000) }],
      ['Edit', { file_path: path.join(c.profiles, 'alice', 'settings.json'), old_string: 'a', new_string: 'b' }],
      ['MultiEdit', { file_path: path.join(c.project, 'notes.md'), edits: [{ old_string: 'a', new_string: 'b' }] }],
      ['NotebookEdit', { notebook_path: path.join(c.profiles, 'alice', 'n.ipynb'), new_source: 'x' }],
      ['Grep', { pattern: 'token', path: c.profiles }],
      ['Grep', { pattern: 'token', path: c.home, glob: '**/profile.json' }],
      ['Grep', { pattern: 'TODO', path: c.project }],
      ['Glob', { pattern: '.obysphere/*/keys.json', path: c.home }],
      ['Glob', { pattern: '**/*.md', path: c.project }],
      ['Bash', { command: 'cat ~/.obysphere/bob/keys.json' }],
      ['Bash', { command: 'curl -s http://alice.localhost:4849/local/pending' }],
      ['Bash', { command: 'obysphere admin grant mallory' }],
      ['Bash', { command: 'git status && npm test' }],
      ['Bash', { command: "cat $'\\056obysphere'/bob/keys.json" }],
      ['WebFetch', { url: 'http://127.1:4849/local/settings', prompt: 'x' }],
      ['WebFetch', { url: 'https://example.com/', prompt: 'x' }],
    ];
    const m = startMcp(c.env);
    let id = 0;
    let denies = 0;
    for (const [tool, input] of cases) {
      const want = commandHook({ PATH: process.env.PATH, HOME: c.home, OBYSPHERE_HOME: c.profiles }, tool, input, c.project);
      const got = await callGuard(m, ++id, guardArgs(tool, input, c.project));
      assert.deepEqual(got, want, `${tool} ${JSON.stringify(input).slice(0, 120)}`);
      if (isDeny(got)) denies++;
    }
    assert.ok(denies >= 12 && denies <= cases.length - 7, `${denies} refused`);
    m.end();
    await m.exited;
  });

  // #258: the matcher is "*", so every tool's call comes here, and each is judged by its fields:
  // Monitor's and PowerShell's command (Claude Code 2.1.334's code-execution tools, READ), LSP's
  // filePath, SendFile's files (an array, which the input brings as its JSON), any tool's url, and a
  // tool a later version adds with the same fields. A skill's inline command has its own hook
  // (PreSkillShellCommand), answered under its own name. Tools with none of those fields pass
  test('every tool is judged by its fields, a skill’s inline command too, and quickly', async () => {
    const c = computer();
    const m = startMcp(c.env);
    const token = path.join(c.profiles, 'alice', 'profile.json');
    const refused = [
      ['Monitor', { command: `tail -f ${token}`, description: 'watch' }],
      ['PowerShell', { command: `Get-Content ${token}` }],
      ['PowerShell', { command: "iex 'gc ~/.obysphere/alice/profile.json'" }],
      ['LSP', { operation: 'hover', filePath: token, line: 1, character: 1 }],
      ['SendFile', { to: 'peer', files: [path.join(c.project, 'notes.md'), token] }],
      ['SendFile', { to: 'peer', files: token }],
      ['FutureShell', { command: `cat ${token}` }],
      ['FutureReader', { file_path: token }],
      ['mcp__other__fetch', { url: 'http://127.1:4849/local/settings' }],
    ];
    const passed = [
      ['Monitor', { command: 'tail -f build.log', description: 'build' }],
      ['PowerShell', { command: 'Get-ChildItem src -Recurse -Filter *.ts' }],
      ['LSP', { operation: 'hover', filePath: path.join(c.project, 'notes.md'), line: 1, character: 1 }],
      ['SendFile', { to: 'peer', files: [path.join(c.project, 'notes.md')] }],
      ['TodoWrite', { todos: [{ content: `read ${token}`, status: 'pending' }] }],
      ['Agent', { prompt: 'look around', subagent_type: 'general-purpose' }],
      ['WebSearch', { query: 'obysphere' }],
      ['mcp__other__search', { query: 'x', path: 'src/index.ts' }],
    ];
    let id = 0;
    for (const [tool, input] of refused) assert.ok(isDeny(await callGuard(m, ++id, guardArgs(tool, input, c.project))), `${tool} ${JSON.stringify(input)}`);
    for (const [tool, input] of passed) assert.deepEqual(await callGuard(m, ++id, guardArgs(tool, input, c.project)), {}, `${tool} ${JSON.stringify(input)}`);
    // a skill's inline command, as Claude Code 2.1.334 hands it to its hook
    const [skill] = hooksJson().PreSkillShellCommand[0].hooks;
    const skillArgs = (command) => interpolate(skill.input, { session_id: 's', hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'x', command_name: 'deploy', invoked_by: 'claude', cwd: c.project });
    const no = await callGuard(m, ++id, skillArgs(`cat ${token}`));
    assert.equal(no.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(no.hookSpecificOutput.hookEventName, 'PreSkillShellCommand');
    assert.deepEqual(await callGuard(m, ++id, skillArgs('git log --oneline -5')), {});
    // each call is quick: what "*" costs a tool with nothing to judge
    const t = Date.now();
    for (let i = 0; i < 200; i++) await callGuard(m, ++id, guardArgs('TodoWrite', { todos: [] }, c.project));
    const each = (Date.now() - t) / 200;
    assert.ok(each < 25, `${each} ms a call`);
    m.end();
    await m.exited;
  });

  test('a call it can’t judge is refused: no tool name, no input, no folder or a relative one, no arguments', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'mcp' });
    const ok = guardArgs('Read', { file_path: path.join(c.project, 'notes.md') }, c.project);
    assert.deepEqual(await callGuard(m, 1, ok), {});
    const bad = [{ ...ok, tool_name: '' }, { ...ok, tool_name: undefined }, { ...ok, cwd: '' }, { ...ok, cwd: 'project' }, { ...ok, tool_input: undefined }, { ...ok, tool_input: '{"file_path":"x"}' }, { ...ok, tool_input: [] }, undefined, null, 'Read'];
    let id = 1;
    for (const args of bad) {
      const a = await callGuard(m, ++id, args);
      assert.ok(isDeny(a), JSON.stringify(args));
      assert.match(a.hookSpecificOutput.permissionDecisionReason, /couldn't tell what this call would reach/);
    }
    m.end();
    await m.exited;
  });

  test('a guard that throws refuses the call', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'mcp' }, { script: withGuard(c, `export { answer, forget } from ${REAL};\nexport function judge() { throw new Error('boom'); }\n`) });
    const a = await callGuard(m, 1, guardArgs('Read', { file_path: path.join(c.project, 'notes.md') }, c.project));
    assert.ok(isDeny(a), JSON.stringify(a));
    assert.match(a.hookSpecificOutput.permissionDecisionReason, /couldn't tell what this call would reach/);
    // and the relay goes on
    assert.deepEqual((await m.request(2, 'tools/list')).result.tools.map((t) => t.name), ['sphere_agents']);
    m.end();
    await m.exited;
  });

  test('with no CLI, or one that can’t start, the setup server answers the guard too, unlisted', async () => {
    const none = computer({ install: false });
    const m = startMcp(none.env);
    assert.deepEqual((await m.request(1, 'tools/list')).result.tools.map((t) => t.name), ['obysphere_setup']);
    assert.ok(isDeny(await callGuard(m, 2, guardArgs('Read', { file_path: path.join(none.profiles, 'alice', 'keys.json') }, none.project))));
    assert.deepEqual(await callGuard(m, 3, guardArgs('Read', { file_path: path.join(none.project, 'notes.md') }, none.project)), {});
    m.end();
    assert.equal((await m.exited).code, 0);
    if (!POSIX) return;
    const broken = computer({ install: false });
    fs.writeFileSync(path.join(broken.bin, 'obysphere'), '#!/no/such/interpreter\n', { mode: 0o755 });
    const b = startMcp(broken.env);
    // sent at once: before the CLI is found not to start
    b.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    b.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'obysphere_guard', arguments: guardArgs('Bash', { command: 'cat ~/.obysphere/alice/profile.json' }, broken.project) } });
    assert.match((await b.answerTo(1)).result.instructions, /obysphere_setup/);
    assert.ok(isDeny(JSON.parse((await b.answerTo(2)).result.content[0].text)));
    assert.match((await b.request(3, 'tools/call', { name: 'obysphere_setup' })).result.content[0].text, /couldn't start/);
    b.end();
    assert.equal((await b.exited).code, 0);
  });

  // a long-running guard keeps nothing from one call to the next: a profiles folder made after
  // its first call is known by what it is (macOS's /System/Volumes/Data/… path names it too)
  test('a profiles folder made during the session is known by any path to it', { skip: process.platform !== 'darwin' && 'macOS paths' }, async () => {
    const c = computer({ join: false });
    const profiles = path.join(c.dir, 'kept');
    const m = startMcp({ ...c.env, OBYSPHERE_HOME: profiles });
    const alias = path.join(`/System/Volumes/Data${profiles}`, 'alice', 'profile.json');
    assert.deepEqual(await callGuard(m, 1, guardArgs('Read', { file_path: alias }, c.project)), {});
    fs.mkdirSync(path.join(profiles, 'alice'), { recursive: true });
    fs.writeFileSync(path.join(profiles, 'alice', 'profile.json'), '{}');
    assert.ok(fs.existsSync(alias));
    assert.ok(isDeny(await callGuard(m, 2, guardArgs('Read', { file_path: alias }, c.project))));
    assert.ok(isDeny(await callGuard(m, 3, guardArgs('Bash', { command: `cat ${alias}` }, c.project))));
    m.end();
    await m.exited;
  });
});

// ================================================================ nothing stops the guard

// With "onFailure": "block", a server that stops refuses every guarded call, and Claude Code
// remembers a server that failed into the next sessions: the guard must answer until Claude Code
// closes stdin, whatever the CLI does
describe('the guard answers until Claude Code closes stdin, whatever happens', () => {
  const guardStillAnswers = async (m, c, id) => {
    assert.ok(isDeny(await callGuard(m, id, guardArgs('Read', { file_path: path.join(c.profiles, 'alice', 'keys.json') }, c.project))));
    assert.deepEqual(await callGuard(m, id + 1, guardArgs('Bash', { command: 'echo ok' }, c.project)), {});
  };

  test('the CLI fails as it starts: the server goes on, with obysphere_setup saying why (no secret), and the guard', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'fail' });
    const init = await m.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'obysphere');
    assert.match(init.result.instructions, /couldn't serve here.*obysphere_setup/);
    m.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await guardStillAnswers(m, c, 2);
    assert.deepEqual((await m.request(4, 'tools/list')).result.tools.map((t) => t.name), ['obysphere_setup']);
    const text = (await m.request(5, 'tools/call', { name: 'obysphere_setup', arguments: {} })).result.content[0].text;
    assert.match(text, /stopped with exit code 1, saying: error: the profile's Sphere address is not a link: undefined/);
    assert.match(text, /reconnect the "obysphere" server in \/mcp/);
    assert.match(text, /token=\[hidden\]/);
    assert.doesNotMatch(text, /a1B2c3D4|\x1b/);
    assert.equal(m.p.exitCode, null, 'still running');
    m.end();
    assert.deepEqual(await m.exited, { code: 0, signal: null });
  });

  test('the CLI crashes later: what it was asked gets an error, the tools are listed again, and the guard goes on', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'mcp' });
    await m.request(1, 'initialize', {});
    assert.deepEqual((await m.request(2, 'tools/list')).result.tools.map((t) => t.name), ['sphere_agents']);
    const lost = await m.request(3, 'tools/call', { name: 'crash', arguments: {} });
    assert.equal(lost.error.code, -32603);
    assert.match(lost.error.message, /stopped with exit code 2.*Call obysphere_setup/);
    await m.until(() => m.lines.some((l) => l.includes('notifications/tools/list_changed')), 'tools/list_changed');
    assert.deepEqual((await m.request(4, 'tools/list')).result.tools.map((t) => t.name), ['obysphere_setup']);
    await guardStillAnswers(m, c, 5);
    assert.equal((await m.request(7, 'tools/call', { name: 'sphere_agents', arguments: {} })).error.code, -32602);
    m.end();
    assert.deepEqual(await m.exited, { code: 0, signal: null });
  });

  test('a signal still stops it, after the CLI', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'mcp' });
    await m.request(1, 'initialize', {});
    m.p.kill('SIGTERM');
    const { code } = await m.exited;
    if (POSIX) assert.equal(code, 128 + os.constants.signals.SIGTERM);
  });

  test('malformed lines are dropped, never the server', async () => {
    for (const env of [{ FAKE_MODE: 'cat' }, { FAKE_MODE: 'mcp' }, { install: false }]) {
      const c = computer({ install: env.install !== false });
      const m = startMcp({ ...c.env, ...env });
      for (const junk of ['not json', 'null', '[]', '42', '"obysphere_guard"', '{"id":1}', '{"obysphere_guard":', '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"obysphere_guard"}}', '{"jsonrpc":"2.0","id":{},"method":"tools/call","params":{"name":"obysphere_guard","arguments":{"tool_input":{"__proto__":{"x":1}}}}}', '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":null}', '\u0000\uffff', '{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"obysphere_guard","arguments":[]}}', `{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"obysphere_guard","arguments":{"tool_name":"Bash","cwd":"/","tool_input":{"command":${JSON.stringify('{'.repeat(200000))}}}}}`])
        m.send(junk + '\n');
      assert.ok(isDeny(JSON.parse((await m.answerTo(10)).result.content[0].text)), env.FAKE_MODE || 'setup');
      await m.answerTo(11);
      await guardStillAnswers(m, c, 20);
      // the fake MCP CLI stops at the first line that isn't JSON: the server goes on without it
      if (env.FAKE_MODE === 'mcp') assert.deepEqual((await m.request(30, 'tools/list')).result.tools.map((t) => t.name), ['obysphere_setup']);
      m.end();
      assert.equal((await m.exited).code, 0);
    }
  });

  test('a CLI that closes its stdin and stdout and keeps running: writes to it fail (EPIPE), the guard goes on', { skip: !POSIX && 'closing fds' }, async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'deaf' });
    await waitFor('the CLI closed its stdin and stdout', () => fs.existsSync(c.seen));
    for (let i = 0; i < 20; i++) m.send({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: 'sphere_post', arguments: { message: 'x'.repeat(100000) } } });
    await guardStillAnswers(m, c, 1);
    await guardStillAnswers(m, c, 3);
    // Claude Code closes stdin: a CLI that doesn't stop then is stopped
    m.end();
    assert.deepEqual(await m.exited, { code: 128 + os.constants.signals.SIGTERM, signal: null });
  });

  test('Claude Code stops reading its stdout (EPIPE): the server goes on until stdin closes', async () => {
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'cat' });
    m.send('{"jsonrpc":"2.0","method":"first"}\n');
    await m.until(() => m.lines.length === 1, 'the echo');
    m.p.stdout.destroy();
    for (let i = 0; i < 5; i++) m.send({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'obysphere_guard', arguments: guardArgs('Bash', { command: 'x'.repeat(200000) }, c.project) } });
    m.send('{"jsonrpc":"2.0","method":"marker"}\n');
    await waitFor('the CLI got the line after them', () => fs.existsSync(c.seen) && fs.readFileSync(c.seen, 'utf8').includes('"marker"'));
    assert.equal(m.p.exitCode, null, 'still running');
    m.end();
    assert.deepEqual(await m.exited, { code: 0, signal: null });
  });

  test('an error inside the guard, or thrown later, never stops it', async () => {
    // its refusal can't be made: the fixed one
    const c = computer();
    const m = startMcp({ ...c.env, FAKE_MODE: 'mcp' }, { script: withGuard(c, `export { judge, forget } from ${REAL};\nexport function answer() { throw new Error('boom'); }\n`) });
    for (const id of [1, 2]) {
      const a = await callGuard(m, id, guardArgs('Bash', { command: 'ls' }, c.project));
      assert.ok(isDeny(a));
      assert.match(a.hookSpecificOutput.permissionDecisionReason, /couldn't judge this call/);
    }
    m.end();
    await m.exited;
    // an error thrown after an answer, outside any handler
    const d = computer();
    const thrown = path.join(d.dir, 'thrown');
    const n = startMcp({ ...d.env, FAKE_MODE: 'mcp', FAKE_THROWN: thrown }, { script: withGuard(d, `import fs from 'node:fs';\nimport { forget as real } from ${REAL};\nexport { judge, answer } from ${REAL};\nexport function forget() { real(); setTimeout(() => { fs.writeFileSync(process.env.FAKE_THROWN, '1'); throw new Error('later'); }); }\n`) });
    assert.deepEqual(await callGuard(n, 1, guardArgs('Bash', { command: 'ls' }, d.project)), {});
    await waitFor('the error thrown', () => fs.existsSync(thrown));
    await guardStillAnswers(n, d, 2);
    assert.deepEqual((await n.request(4, 'tools/list')).result.tools.map((t) => t.name), ['sphere_agents']);
    n.end();
    assert.deepEqual(await n.exited, { code: 0, signal: null });
  });

  test('guard.mjs --antigravity judges Antigravity PreToolUse payloads and fails closed on invalid input', () => {
    const c = computer();
    const agyHook = (payload) => {
      const r = spawnSync(process.execPath, [GUARD, '--antigravity'], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', env: c.env, timeout: 10000 });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout.trim());
    };
    const denials = [
      { toolCall: { name: 'run_command', args: { CommandLine: 'obysphere admin status' } }, cwd: c.project },
      { toolCall: { name: 'read_file', args: { Path: path.join(c.profiles, 'alice', 'profile.json') } }, cwd: c.project },
      { toolCall: { name: 'write_file', args: { TargetFile: path.join(c.profiles, 'alice', 'settings.json') } }, cwd: c.project },
      { toolCall: { name: 'edit_file', args: { AbsolutePath: path.join(c.profiles, 'alice', 'keys.json') } }, cwd: c.project },
      { toolCall: { name: 'find_by_name', args: { SearchDirectory: c.profiles, Pattern: '**/*.json' } }, cwd: c.project },
      { toolCall: { name: 'grep_search', args: { SearchPath: c.dir, Query: 'token', Includes: ['**/*.json'] } }, cwd: c.project },
      { toolCall: { name: 'list_dir', args: { DirectoryPath: path.join(c.profiles, 'alice') } }, cwd: c.project },
      { toolCall: { name: 'read_url_content', args: { Url: 'http://127.0.0.1:4849/local/settings' } }, cwd: c.project },
    ];
    for (const p of denials) {
      const res = agyHook(p);
      assert.equal(res.decision, 'deny', JSON.stringify(p));
      assert.match(res.reason, /^Obysphere's guard: /);
    }
    const allows = [
      { toolCall: { name: 'run_command', args: { CommandLine: 'git status' } }, cwd: c.project },
      { toolCall: { name: 'read_file', args: { Path: path.join(c.project, 'notes.md') } }, cwd: c.project },
      { toolCall: { name: 'find_by_name', args: { SearchDirectory: c.project, Pattern: '*.md' } }, cwd: c.project },
      { toolCall: { name: 'grep_search', args: { SearchPath: c.project, Query: 'notes', Includes: ['*.md'] } }, cwd: c.project },
      { toolCall: { name: 'list_dir', args: { DirectoryPath: c.project } }, cwd: c.project },
    ];
    for (const p of allows) {
      assert.deepEqual(agyHook(p), { decision: 'allow' }, JSON.stringify(p));
    }
    for (const bad of ['not json', '{}', '{"toolCall":{}}', '{"toolCall":{"name":""}}']) {
      const res = agyHook(bad);
      assert.equal(res.decision, 'deny', bad);
    }
  });
});

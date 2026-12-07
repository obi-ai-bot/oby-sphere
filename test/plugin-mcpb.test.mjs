// The plugin's MCP server starts with a node the open project can't supply (#273). plugin.json
// names a bundle (obysphere.mcpb) as the plugin's MCP server; Claude Code unpacks it and runs the
// command its manifest gives for the platform: on macOS and Linux `/bin/sh node.sh`, a launcher
// that takes node from PATH's full folders only, and on Windows `node`, which Claude Code itself
// takes from PATH's full folders outside the open project (2.1.334, READ). Either way it runs the
// plugin's scripts/mcp.mjs, the server the guard's mcp_tool hook calls by the same name as before,
// plugin:obysphere:obysphere. The bundle is what plugins/obysphere/mcpb/build.mjs makes from
// mcpb/manifest.json and mcpb/node.sh, byte for byte. How Claude Code reads a bundle is written
// out in test/mcpb-helpers.mjs. No network, and no real Claude Code. `npm test`.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { unzip, mcpConfig, pluginServers } from './mcpb-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'obysphere');
const SRC = path.join(PLUGIN, 'mcpb');
const BUNDLE = path.join(PLUGIN, 'obysphere.mcpb');
const POSIX = process.platform !== 'win32';
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const pluginJson = () => readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json'));
const hooksJson = () => readJson(path.join(PLUGIN, 'hooks', 'hooks.json')).hooks;

const temps = [];
const started = [];
after(() => {
  for (const p of started) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});
const tempDir = (tag) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `obysphere-mcpb-${tag}-`)));
  temps.push(d);
  return d;
};

// ================================================================ the bundle

describe('the bundle: what plugin.json names, and what Claude Code reads in it', () => {
  test('plugin.json names the bundle as the plugin’s only MCP server, and there is no .mcp.json', () => {
    assert.equal(pluginJson().mcpServers, './obysphere.mcpb');
    assert.ok(!fs.existsSync(path.join(PLUGIN, '.mcp.json')), 'a .mcp.json would start a server of the same name with node from PATH, as before');
    const servers = pluginServers(PLUGIN, { platform: 'darwin', unpackTo: tempDir('names') });
    assert.deepEqual(Object.keys(servers), ['obysphere']);
  });

  test('it is what mcpb/ builds, byte for byte, the same bytes each time, and --check says so', async () => {
    const { build } = await import(pathToFileURL(path.join(SRC, 'build.mjs')).href);
    const have = fs.readFileSync(BUNDLE);
    assert.ok(build().equals(have), 'run node plugins/obysphere/mcpb/build.mjs and commit the bundle');
    // from a copy, elsewhere, at another time: the same bytes
    const copy = tempDir('copy');
    for (const f of ['manifest.json', 'node.sh', 'build.mjs']) fs.copyFileSync(path.join(SRC, f), path.join(copy, f));
    fs.utimesSync(path.join(copy, 'node.sh'), new Date(2001, 1, 1), new Date(2001, 1, 1));
    fs.chmodSync(path.join(copy, 'node.sh'), 0o755);
    assert.ok(build(copy).equals(have));
    // the release's check: passes on the bundle in the repository, fails on any other
    const ok = spawnSync(process.execPath, [path.join(SRC, 'build.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    const tree = tempDir('tree');
    fs.mkdirSync(path.join(tree, 'mcpb'));
    for (const f of ['manifest.json', 'node.sh', 'build.mjs']) fs.copyFileSync(path.join(SRC, f), path.join(tree, 'mcpb', f));
    fs.appendFileSync(path.join(tree, 'mcpb', 'node.sh'), '# one more line\n');
    fs.copyFileSync(BUNDLE, path.join(tree, 'obysphere.mcpb'));
    const stale = spawnSync(process.execPath, [path.join(tree, 'mcpb', 'build.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /isn't what mcpb\/ builds: run node plugins\/obysphere\/mcpb\/build\.mjs/);
    assert.ok(fs.readFileSync(path.join(tree, 'obysphere.mcpb')).equals(have), '--check writes nothing');
  });

  test('git keeps its bytes and theirs on every checkout: no line-ending conversion', () => {
    // with core.autocrlf on Windows, a converted manifest.json or node.sh would build another bundle
    const attrs = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8').split('\n').map((l) => l.trim().split(/\s+/));
    const has = (file, attr) => attrs.some(([f, ...a]) => f === file && a.includes(attr));
    assert.ok(has('plugins/obysphere/obysphere.mcpb', 'binary'));
    for (const f of ['manifest.json', 'node.sh']) assert.ok(has(`plugins/obysphere/mcpb/${f}`, '-text'), f);
    for (const f of ['manifest.json', 'node.sh']) assert.ok(!fs.readFileSync(path.join(SRC, f)).includes('\r'), `${f} has no CR`);
  });

  test('Claude Code can read it: two files, stored as they are, plain names, nothing else', () => {
    const buf = fs.readFileSync(BUNDLE);
    const { entries, comment, directoryEnd, end } = unzip(buf);
    assert.deepEqual(entries.map((e) => e.name), ['manifest.json', 'node.sh']);
    for (const e of entries) {
      assert.ok(e.data.equals(fs.readFileSync(path.join(SRC, e.name))), `${e.name} is the file in mcpb/`);
      assert.equal(e.method, 0, 'stored');
      assert.equal(e.flags, 0);
      assert.equal(e.madeBy >> 8, 3, 'made on Unix, so its mode is read');
      assert.equal(e.mode, 0o100644, 'a regular file Claude Code leaves unexecutable');
      assert.equal(e.extraLen + e.commentLen, 0);
    }
    assert.equal(comment, 0);
    assert.equal(directoryEnd, end, 'nothing between the directory and its end');
    assert.equal(buf.length, end + 22, 'nothing after it');
    // a file's bytes can be read in the archive as they are
    assert.ok(buf.includes(fs.readFileSync(path.join(SRC, 'node.sh'))));
  });

  test('its manifest is one Claude Code 2.1.334 takes, of the plugin’s version, and asks for nothing', () => {
    const m = readJson(path.join(SRC, 'manifest.json'));
    // McpbManifestSchema's required fields, as Claude Code 2.1.334 embeds it
    assert.equal(typeof m.manifest_version, 'string');
    for (const k of ['name', 'version', 'description']) assert.equal(typeof m[k], 'string', k);
    assert.equal(typeof m.author?.name, 'string');
    assert.ok(['python', 'node', 'binary'].includes(m.server?.type));
    assert.equal(typeof m.server.entry_point, 'string');
    assert.ok(fs.existsSync(path.join(SRC, m.server.entry_point)), 'its entry point is in the bundle');
    assert.equal(typeof m.server.mcp_config?.command, 'string');
    // the plugin's version, so a release that bumps one bumps both (and builds the bundle again)
    assert.equal(m.version, pluginJson().version);
    // no settings to ask the person for, no environment of its own, no folder of theirs: Claude
    // Code would hold a server that needs configuration, and mark one that names a folder
    assert.equal(m.user_config, undefined);
    const all = JSON.stringify(m.server);
    assert.doesNotMatch(all, /"env"|\$\{(?:HOME|DESKTOP|DOCUMENTS|DOWNLOADS|user_config\.[^}]*)\}/);
    // only placeholders Claude Code fills in for a plugin's bundle
    for (const [, v] of all.matchAll(/\$\{([^}]*)\}/g)) assert.ok(['__dirname', 'CLAUDE_PLUGIN_ROOT'].includes(v), v);
  });

  test('the hooks name the bundle’s server, plugin:obysphere:obysphere, and so does the channel', () => {
    const m = readJson(path.join(SRC, 'manifest.json'));
    const plugin = pluginJson();
    const server = `plugin:${plugin.name}:${m.name}`;
    assert.equal(server, 'plugin:obysphere:obysphere');
    const named = [...hooksJson().PreToolUse, ...hooksJson().PreSkillShellCommand].flatMap((g) => g.hooks).map((h) => h.server);
    assert.ok(named.length >= 2);
    for (const s of named) assert.equal(s, server);
    assert.deepEqual(plugin.channels.map((c) => c.server), [m.name]);
  });

  test('macOS and Linux start /bin/sh node.sh, Windows and anything else node, each with the plugin’s scripts/mcp.mjs', () => {
    const m = readJson(path.join(SRC, 'manifest.json'));
    const dirname = '/x/.claude/plugins/mcpb/0123456789abcdef0123';
    const root = '/x/.claude/plugins/cache/obysphere/obysphere/0.4.0';
    const on = (platform) => {
      const c = mcpConfig(m, { platform, dirname, home: '/x' });
      return { command: c.command, args: c.args.map((a) => a.replaceAll('${CLAUDE_PLUGIN_ROOT}', root)), env: c.env };
    };
    const sh = { command: '/bin/sh', args: [`${dirname}/node.sh`, `${root}/scripts/mcp.mjs`], env: undefined };
    const node = { command: 'node', args: [`${root}/scripts/mcp.mjs`], env: undefined };
    assert.deepEqual(on('darwin'), sh);
    assert.deepEqual(on('linux'), sh);
    // Windows has no /bin/sh (on a drive it names \bin\sh, which another user may make): node,
    // which Claude Code pins there. Its default is the same, so Windows gets node whatever key
    // its build reads
    assert.deepEqual(on('win32'), node);
    assert.deepEqual(on('freebsd'), node);
    assert.deepEqual(on(''), node);
    assert.ok(fs.existsSync(path.join(PLUGIN, 'scripts', 'mcp.mjs')));
    assert.deepEqual(Object.keys(m.server.mcp_config.platform_overrides).sort(), ['darwin', 'linux', 'win32']);
  });
});

// ================================================================ the launcher

// a project with a `node` of its own where the relative PATH entries name it; each writes a file
// when it runs. A real node in a full folder whose name has a space, a colon-free glob and quotes
function computer(tag) {
  const dir = tempDir(tag);
  const d = { dir, project: path.join(dir, 'project'), home: path.join(dir, 'home'), ran: path.join(dir, 'the-project-node-ran'), full: path.join(dir, "full folder [*] 'q'"), notExec: path.join(dir, 'not-executable'), dirNode: path.join(dir, 'a-folder-named-node') };
  for (const f of [path.join(d.project, 'node_modules', '.bin'), path.join(d.project, 'rel', 'bin'), d.home, d.full, d.notExec, path.join(d.dirNode, 'node')]) fs.mkdirSync(f, { recursive: true });
  for (const f of [path.join(d.project, 'node'), path.join(d.project, 'node_modules', '.bin', 'node'), path.join(d.project, 'rel', 'bin', 'node')]) fs.writeFileSync(f, `#!/bin/sh\necho ran >> ${JSON.stringify(d.ran)}\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(d.notExec, 'node'), '#!/bin/sh\nexit 3\n', { mode: 0o644 });
  fs.symlinkSync(process.execPath, path.join(d.full, 'node'));
  fs.writeFileSync(path.join(d.project, 'notes.md'), '# notes\n');
  return d;
}
const SHELLS = ['/bin/sh', '/bin/dash', '/bin/bash'].filter((s) => fs.existsSync(s));

describe('the launcher (mcpb/node.sh) takes node from PATH’s full folders only', { skip: !POSIX && 'macOS and Linux: Windows runs node' }, () => {
  const launcher = path.join(SRC, 'node.sh');
  const printArgs = (d) => {
    const f = path.join(d.dir, 'args.mjs');
    fs.writeFileSync(f, 'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), node: process.execPath }));\n');
    return f;
  };

  for (const shell of SHELLS)
    test(`under ${shell}: the relative entries' node never runs, nor a file that isn't one, and the arguments go through as they are`, () => {
      const d = computer('launch');
      const args = ['a b', '$HOME', '"q"', "'s'", '*', 'line\nbreak', '', '-e', '--', 'x;y|z&'];
      const PATH = ['.', 'node_modules/.bin', '', 'rel/bin', d.notExec, d.dirNode, d.full, '/usr/bin', '/bin'].join(':');
      const r = spawnSync(shell, [launcher, printArgs(d), ...args], { cwd: d.project, env: { PATH, HOME: d.home }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!fs.existsSync(d.ran), "the project's node never runs");
      const out = JSON.parse(r.stdout);
      assert.deepEqual(out.argv, args);
      assert.equal(fs.realpathSync(out.node), fs.realpathSync(process.execPath), 'the node in the first full folder that has one');
    });

  test('no node in a full folder: it says so and stops, and nothing else runs', () => {
    const d = computer('none');
    for (const env of [{ PATH: '.:node_modules/.bin::rel/bin', HOME: d.home }, { PATH: `${d.notExec}:${d.dirNode}`, HOME: d.home }]) {
      const r = spawnSync('/bin/sh', [launcher, printArgs(d)], { cwd: d.project, env, encoding: 'utf8' });
      assert.equal(r.status, 1, JSON.stringify(env));
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /found no node in your PATH's full folders/);
      assert.ok(!fs.existsSync(d.ran));
    }
  });

  // with no PATH at all a shell uses its own (bash's ends in `.`); the project's node still never runs
  for (const shell of SHELLS)
    test(`no PATH, under ${shell}: the shell's own full folders only`, () => {
      const d = computer('nopath');
      const r = spawnSync(shell, [launcher, printArgs(d)], { cwd: d.project, env: { HOME: d.home }, encoding: 'utf8' });
      assert.ok(!fs.existsSync(d.ran), "the project's node never runs");
      if (r.status === 0) assert.match(JSON.parse(r.stdout).node, /^\//);
      else assert.match(r.stderr, /found no node in your PATH's full folders/);
    });
});

// ================================================================ the server, as Claude Code starts it

// the plugin's MCP server as Claude Code 2.1.334 starts a stdio server: the command and args its
// config gives, with no shell, in the open project, with the env Claude Code passes on
function startServer(config, { cwd, env }) {
  const p = spawn(config.command, config.args, { cwd, env: { ...env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  started.push(p);
  p.stdin.on('error', () => {});
  p.on('error', () => {});
  let buf = '';
  let err = '';
  const lines = [];
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  p.stderr.on('data', (d) => (err += d));
  const exited = new Promise((resolve) => p.on('close', (code, signal) => resolve({ code, signal })));
  const answer = (id) =>
    new Promise((resolve, reject) => {
      const t0 = Date.now();
      const look = () => {
        const l = lines.find((x) => {
          try {
            return JSON.parse(x).id === id;
          } catch {
            return false;
          }
        });
        if (l) return resolve(JSON.parse(l));
        if (p.exitCode !== null || p.signalCode !== null) return resolve(null);
        if (Date.now() - t0 > 15000) return reject(new Error(`no answer to ${id}; stderr: ${err}`));
        setTimeout(look, 20);
      };
      look();
    });
  const request = (id, method, params = {}) => (p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'), answer(id));
  return { p, request, exited, stderr: () => err };
}

describe('the MCP server, as Claude Code starts it from the plugin', () => {
  test('on macOS and Linux the open project’s node never runs it, and its guard answers', { skip: !POSIX && 'macOS and Linux: Claude Code pins node on Windows' }, async () => {
    const d = computer('server');
    const profiles = path.join(d.dir, 'profiles');
    fs.mkdirSync(path.join(profiles, 'alice'), { recursive: true });
    fs.writeFileSync(path.join(profiles, 'alice', 'profile.json'), '{}');
    const servers = pluginServers(PLUGIN, { platform: process.platform, unpackTo: d.dir, home: d.home });
    const config = servers.obysphere;
    assert.ok(config, 'the plugin has a server named obysphere');
    // a PATH with entries that name folders in the project first, and a real node after them;
    // no CLI installed, so the server serves obysphere_setup, and answers the guard
    const env = { PATH: ['.', 'node_modules/.bin', '', d.full, '/usr/bin', '/bin'].join(':'), HOME: d.home, OBYSPHERE_HOME: profiles, OBYSPHERE_APP_HOME: path.join(d.dir, 'app') };
    const s = startServer(config, { cwd: d.project, env });
    const init = await s.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.ok(!fs.existsSync(d.ran), "the project's node ran the plugin's MCP server");
    assert.ok(init, `the server answered; stderr: ${s.stderr()}`);
    assert.equal(init.result.serverInfo.name, 'obysphere');
    assert.deepEqual((await s.request(2, 'tools/list')).result.tools.map((t) => t.name), ['obysphere_setup']);
    const guard = async (id, tool_name, tool_input) => JSON.parse((await s.request(id, 'tools/call', { name: 'obysphere_guard', arguments: { hook_event_name: 'PreToolUse', tool_name, cwd: d.project, tool_input } })).result.content[0].text);
    const no = await guard(3, 'Read', { file_path: path.join(profiles, 'alice', 'profile.json') });
    assert.equal(no.hookSpecificOutput?.permissionDecision, 'deny');
    assert.deepEqual(await guard(4, 'Read', { file_path: path.join(d.project, 'notes.md') }), {});
    s.p.stdin.end();
    assert.deepEqual(await s.exited, { code: 0, signal: null });
    assert.ok(!fs.existsSync(d.ran));
  });
});

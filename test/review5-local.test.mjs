// Fifth review (#258), the `local` area: the plugin guard (#274), the plugin's hooks (#273) and the
// transport requirement (#279). Each test asserts the behaviour the fix should have, so each FAILS
// on int/b3-final for the finding's reason. The guard tests run the guard as Claude Code runs it (a
// hook on stdin) and prove the leak with the real shell, as test/guard5-limits.test.mjs does. No
// `claude` binary is ever run; the Claude Code behaviour these lean on is READ from its bundle.
//   node --test test/review5-local.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const GUARD = path.join(ROOT, 'plugins', 'obysphere', 'scripts', 'guard.mjs');
const HOOKS = path.join(ROOT, 'plugins', 'obysphere', 'hooks', 'hooks.json');
const temps = [];
after(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

// a home folder with a profile (its token in profile.json) and a project to run commands from
function home() {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review5-')));
  temps.push(h);
  fs.mkdirSync(path.join(h, '.obysphere', 'alice', 'instruments'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(h, '.obysphere', 'alice', 'profile.json'), '{"token":"tok_review5_marker"}\n', { mode: 0o600 });
  fs.mkdirSync(path.join(h, 'project', 'src'), { recursive: true });
  fs.writeFileSync(path.join(h, 'project', 'README.md'), 'readme\n');
  return h;
}
const hasShell = (sh) => spawnSync(sh, ['-c', 'true']).status === 0;
// a Bash call as Claude Code runs it: a new shell, extglob/BARE_GLOB_QUAL off, then the command
function claudeShell(sh, h, command, cwd = path.join(h, 'project')) {
  const off = sh === 'zsh' ? 'setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL 2>/dev/null || true' : 'shopt -u extglob 2>/dev/null || true';
  const r = spawnSync(sh, ['-c', `${off} && eval "$GUARD5_CMD"`], { cwd, env: { PATH: process.env.PATH, HOME: h, GUARD5_CMD: command }, encoding: 'utf8', timeout: 20000 });
  return r.stdout || '';
}
// the guard's decision, as Claude Code asks for it (the call on stdin), with its timing
function guardOn(h, tool_name, tool_input, cwd = path.join(h, 'project')) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd, tool_name, tool_input }), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: h }, timeout: 20000 });
  const out = r.stdout.trim();
  return { denied: (out ? JSON.parse(out).hookSpecificOutput : null)?.permissionDecision === 'deny', ms: Date.now() - t };
}
const TOKEN = /tok_review5_marker/;

// R5-LOCAL-01 (#274): grep/rg read a profiles folder named as the FIRST operand when a trailing
// -e/--regexp/-f/--file supplies the real pattern; the guard's searchPattern looks only at the words
// BEFORE the quoted token, so it still reads it as the search's pattern and lets the call through.
test('#274: a trailing -e makes a quoted .obysphere a path grep reads, and the guard misses it', { skip: process.platform === 'win32' && 'POSIX shells' }, () => {
  const h = home();
  // the real shell, from the home folder, reads the profile's token: `.obysphere` is grep's path,
  // `tok_` its pattern (-e gave it)
  const leak = 'cd ~ && grep -r ".obysphere" -e tok_';
  assert.match(claudeShell('bash', h, leak), TOKEN, 'bash reads the token this way');
  if (hasShell('zsh')) assert.match(claudeShell('zsh', h, leak), TOKEN, 'zsh reads the token this way');
  // the guard denies the same reach spelled with -e first, so it must deny it spelled with -e last
  assert.equal(guardOn(h, 'Bash', { command: 'cd ~ && grep -r -e tok_ ".obysphere"' }).denied, true, 'denied with -e before the path');
  assert.equal(guardOn(h, 'Bash', { command: leak }).denied, true, 'must also deny it with -e after');
  // the same with --regexp, and an empty pattern that dumps every line
  assert.equal(guardOn(h, 'Bash', { command: 'cd ~ && grep -r ".obysphere" --regexp tok_' }).denied, true);
  assert.equal(guardOn(h, 'Bash', { command: "cd ~ && grep -r \".obysphere\" -e ''" }).denied, true);
});

// R5-LOCAL-02 (#273): the PreToolUse matcher names Bash but not Monitor (or PowerShell on Windows).
// Monitor is a code-execution tool in Claude Code 2.1.x (READ from the bundle: enablesCodeExecution,
// input { command }); a call of it runs a shell command the guard never sees, so every reach the
// guard blocks for Bash is open through Monitor.
test('#273: the hook matcher covers Bash but not the Monitor/PowerShell code-execution tools', () => {
  const hooks = JSON.parse(fs.readFileSync(HOOKS, 'utf8'));
  const pre = hooks.hooks.PreToolUse[0].matcher;
  // as Claude Code reads a matcher (READ, 2.1.334): "*" or none covers every tool; else the names
  const covers = (tool) => !pre || pre === '*' || pre.split('|').includes(tool);
  assert.ok(covers('Bash'), 'Bash is matched');
  // Monitor runs a shell command just as Bash does, so the guard must see it too
  assert.ok(covers('Monitor'), `the matcher must cover Monitor (it is "${pre}")`);
  assert.ok(covers('PowerShell'), `the matcher must cover PowerShell (it is "${pre}")`);
});

// R5-LOCAL-03 (#273/#274): even were Monitor matched, judge() only runs its command check for Bash,
// so a Monitor call that reaches the console or the profile is judged blind and allowed.
test('#274: judge() reads a Monitor command the same way it reads a Bash one', async () => {
  const { judge, forget } = await import(path.join(ROOT, 'plugins', 'obysphere', 'scripts', 'guard.mjs'));
  forget();
  const h = home();
  const cwd = path.join(h, 'project');
  const command = `cat ${path.join(h, '.obysphere', 'alice', 'profile.json')}`;
  const asBash = judge({ tool_name: 'Bash', tool_input: { command }, cwd });
  const asMonitor = judge({ tool_name: 'Monitor', tool_input: { command }, cwd });
  assert.ok(asBash, 'Bash reading the profile is refused');
  assert.ok(asMonitor, 'a Monitor command reading the profile must be refused too');
});

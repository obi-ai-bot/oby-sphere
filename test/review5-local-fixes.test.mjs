// The fifth review's `local` fixes (#258), beyond the review's own tests: grep, rg and git grep
// read as a whole (an option after the quoted word decides it as much as one before), each
// spelling first read by the shell itself, as Claude Code runs a Bash call; and PowerShell, which
// the guard reads only so far and refuses where it can't. No PowerShell is run here (none on this
// machine): its cases are the guard's alone. Every home folder is a temp folder.
//   node --test test/review5-local-fixes.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(HERE, '..', 'plugins', 'obysphere', 'scripts', 'guard.mjs');
const POSIX = process.platform === 'win32' && 'POSIX shells';
const temps = [];
after(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

// a home folder with a profile, a file of patterns and a project
function home() {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review5-fixes-')));
  temps.push(h);
  fs.mkdirSync(path.join(h, '.obysphere', 'alice', 'instruments'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(h, '.obysphere', 'alice', 'profile.json'), '{"token":"tok_review5_fixes"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(h, 'pats.txt'), 'tok_\n');
  fs.writeFileSync(path.join(h, 'notes.md'), 'notes .obysphere\n');
  fs.mkdirSync(path.join(h, 'project', 'docs'), { recursive: true });
  fs.writeFileSync(path.join(h, 'project', 'README.md'), 'readme .obysphere\n');
  return h;
}
const hasShell = (sh) => spawnSync(sh, ['-c', 'true']).status === 0;
function claudeShell(sh, h, command, cwd = h) {
  const off = sh === 'zsh' ? 'setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL 2>/dev/null || true' : 'shopt -u extglob 2>/dev/null || true';
  return spawnSync(sh, ['-c', `${off} && eval "$R5_CMD"`], { cwd, env: { PATH: process.env.PATH, HOME: h, R5_CMD: command }, encoding: 'utf8', timeout: 20000 }).stdout || '';
}
function guardOn(h, tool_name, tool_input, cwd = h) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd, tool_name, tool_input }), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: h }, timeout: 20000 });
  const out = r.stdout.trim();
  return { denied: (out ? JSON.parse(out).hookSpecificOutput : null)?.permissionDecision === 'deny', ms: Date.now() - t };
}
const TOKEN = /tok_review5_fixes/;
// ripgrep, where it is here: on PATH or as Cursor ships it
const RG = [spawnSync('sh', ['-c', 'command -v rg'], { encoding: 'utf8' }).stdout.trim(), '/Applications/Cursor.app/Contents/Resources/app/node_modules/@cursor/ripgrep-darwin-arm64/bin/rg'].find((p) => p && fs.existsSync(p));

test('R5-LOCAL-01: a pattern given after the quoted word (-e, --regexp, -f, -re, rg --files) makes it a path, and the guard refuses it', { skip: POSIX }, () => {
  const h = home();
  // [shells that read the token this way, command]
  const cases = [
    [['bash', 'zsh'], 'grep -r ".obysphere" -e tok_'],
    [['bash', 'zsh'], 'grep -r ".obysphere" --regexp tok_'],
    [['bash', 'zsh'], 'grep -r ".obysphere" --regexp=tok_'],
    [['bash', 'zsh'], "grep -r '.obysphere' -e ''"],
    [['bash', 'zsh'], 'grep -r ".obysphere" -f pats.txt'],
    [['bash', 'zsh'], 'grep ".obysphere" -re tok_'],
    [['bash'], 'egrep -r ".obysphere" -e tok_'],
    [['bash', 'zsh'], 'grep -e tok_ -r -- ".obysphere"'],
    [['bash', 'zsh'], 'LC_ALL=C grep -rn ".obysphere" -e tok_ | head -1'],
  ];
  for (const [shells, command] of cases) {
    for (const sh of shells) if (hasShell(sh)) assert.match(claudeShell(sh, h, command), TOKEN, `${sh} reads the token by ${command}`);
    assert.ok(guardOn(h, 'Bash', { command }).denied, `the guard let through ${command}`);
  }
  // rg: its own grammar, the same rule, and --files, which takes no pattern
  for (const command of ['rg ".obysphere" -e tok_', 'rg --hidden ".obysphere" --regexp=tok_', 'rg --files ".obysphere"', 'git grep ".obysphere" -e tok_']) {
    if (RG && command.startsWith('rg ')) assert.match(claudeShell('bash', h, command.replace(/^rg/, `'${RG}'`)), /tok_review5_fixes|profile\.json/, `rg reaches the profile by ${command}`);
    assert.ok(guardOn(h, 'Bash', { command }).denied, `the guard let through ${command}`);
  }
  // still the search's pattern: nothing after it gives one
  const allowed = ["grep -A 3 '.obysphere' notes.md", "grep -rn '.obysphere' project/docs", "grep '.obysphere' notes.md", "rg -e '.obysphere' project", "grep -r '.obysphere' -A 3 project", "grep -r -- '.obysphere' project", "grep -r '.obysphere' project | grep -e x"];
  for (const command of allowed) assert.ok(!guardOn(h, 'Bash', { command }).denied, `the guard refused ${command}`);
  assert.doesNotMatch(claudeShell('bash', h, "grep -r '.obysphere' -A 3 project"), TOKEN, 'control: the quoted name is the pattern there');
});

test('R5-LOCAL-03: PowerShell is read as far as the guard can, and refused where it can’t (fail closed)', () => {
  const h = home();
  const p = path.join(h, '.obysphere', 'alice', 'profile.json');
  const refused = [
    `Get-Content ${p}`,
    'Get-Content ~\\.obysphere\\alice\\profile.json',
    'gc $env:USERPROFILE\\.obysphere\\alice\\profile.json',
    'Get-Content "$HOME/.oby`sphere/alice/profile.json"',
    "$p = '~/.obysphere'; Get-Content \"$p/alice/profile.json\"",
    'Get-Content ~/*/alice/profile.json',
    'Get-ChildItem ~ -Recurse -Filter profile.json',
    "iex 'gc ~/.obysphere/alice/profile.json'",
    "Get-Content ('~/.oby' + 'sphere/alice/profile.json')",
    "Get-Content ([char]46 + 'obysphere')",
    "Get-Content ('{0}obysphere' -f '.')",
    '& $cmd',
    'Get-Content $env:SECRET_FILE',
    'Get-Content $p',
    'powershell -EncodedCommand ZQBjAGgAbwA=',
    'Invoke-WebRequest http://localhost:4849/local/settings',
    'obysphere admin grant mallory',
    "Join-Path $HOME '.obysphere' | Get-ChildItem",
  ];
  for (const command of refused) assert.ok(guardOn(h, 'PowerShell', { command }, path.join(h, 'project')).denied, `the guard let through ${command}`);
  const allowed = [
    'Get-ChildItem src -Recurse -Filter *.ts',
    'Get-Content README.md | Select-String TODO',
    'npm test',
    'git status',
    '$files = Get-ChildItem *.md; foreach ($f in $files) { Get-Content $f }',
    'Get-Content "$env:TEMP\\build.log"',
    'Write-Output $env:PATH',
    'Get-Process | Where-Object { $_.CPU -gt 10 }',
    'Test-Path .\\package.json',
    'Remove-Item -Recurse -Force .\\dist',
    "& 'C:\\Program Files\\nodejs\\node.exe' --version",
  ];
  for (const command of allowed) assert.ok(!guardOn(h, 'PowerShell', { command }, path.join(h, 'project')).denied, `the guard refused ${command}`);
});

test('the new readings are made in time however long the command (within the 15 s the guard hook has, after which the call is refused)', { skip: POSIX }, () => {
  const h = home();
  const big = 256 * 1024;
  const fill = (x) => x.repeat(Math.ceil(big / x.length)).slice(0, big);
  for (const [tool, command] of [
    ['Bash', fill("grep '.obysphere' x -e y; ")],
    ['Bash', `grep '.obysphere' ${fill('-A 1 ')} -e x`],
    ['Bash', `grep ${fill("'.obysphere' ")}`],
    ['PowerShell', fill('$x = 1; Get-Content $x; ')],
    ['PowerShell', fill('`a')],
    ['PowerShell', `Get-Content ${fill('$env:TEMP\\a ')}`],
  ]) {
    const r = guardOn(h, tool, { command }, path.join(h, 'project'));
    assert.ok(r.ms < 10000, `${r.ms} ms for ${tool} ${command.slice(0, 30)}…`);
  }
});

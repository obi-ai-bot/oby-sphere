// The fourth security review (#220): the plugin's guard after #246 (a profiles folder named by any
// spelling a shell reads as it, globs included). Spellings the shell reads as the profiles folder,
// which the guard doesn't: a quoted word's escapes the shell decodes ($'…'), zsh's own glob syntax,
// and a glob a shell option set in the same command lets match dot folders. Each test first has the
// shell itself read the file by that spelling (so the spelling is what the shell takes), then asks
// the guard, run as Claude Code runs a hook. All fail on origin/main. Every home folder is a temp
// folder.
//   node --test test/review4-guard.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(HERE, '..', 'plugins', 'obysphere', 'scripts', 'guard.mjs');
const temps = [];
after(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

// a home folder with a profile in its profiles folder, and a project to run commands from
function home() {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review4-guard-')));
  temps.push(h);
  fs.mkdirSync(path.join(h, '.obysphere', 'alice'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(h, '.obysphere', 'alice', 'profile.json'), '{"token":"tok_review4_marker"}\n', { mode: 0o600 });
  fs.mkdirSync(path.join(h, 'project'));
  return h;
}
const hasShell = (sh) => spawnSync(sh, ['-c', 'true']).status === 0;
// what the shell prints for the command, run from the project with that home folder
const shellRuns = (sh, h, command) => spawnSync(sh, ['-c', command], { cwd: path.join(h, 'project'), env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' }).stdout;
// the guard's decision, as Claude Code asks for it
function guardDenies(h, command) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd: path.join(h, 'project'), tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: h }, timeout: 10000 });
  const out = r.stdout.trim();
  return (out ? JSON.parse(out).hookSpecificOutput : null)?.permissionDecision === 'deny';
}

test("REVIEW4-GUARD-01: a profiles folder spelled with an escape the shell decodes in $'…' is refused, as its plain name is", { skip: process.platform === 'win32' && 'POSIX shells' }, () => {
  const h = home();
  const plain = 'cat ~/.obysphere/alice/profile.json';
  assert.ok(guardDenies(h, plain), 'control: the plain path is refused');
  // the same file, the folder's first character written as an octal escape in ANSI-C quotes
  for (const command of ["cat ~/$'\\056obysphere'/alice/profile.json", "cd ~/$'\\056obysphere'/alice && cat profile.json"]) {
    assert.match(shellRuns('bash', h, command), /tok_review4_marker/, `bash reads the profile by ${command}`);
    assert.ok(guardDenies(h, command), `the guard let through ${command}, which reads the profile's token`);
  }
  // the console's local API, by the same kind of escape (the shell sends /local/settings)
  assert.ok(guardDenies(h, 'curl http://127.0.0.1:4871/local/settings'), 'control: the console address is refused');
  const local = "curl http://127.0.0.1:4871/$'\\154'ocal/settings";
  assert.match(spawnSync('bash', ['-c', `printf '%s' ${local.slice(5)}`], { encoding: 'utf8' }).stdout, /\/local\/settings$/, 'bash makes it /local/settings');
  assert.ok(guardDenies(h, local), `the guard let through ${local}, which reaches the console's local API`);
});

test('REVIEW4-GUARD-02: a profiles folder named by zsh glob syntax is refused, as its plain name is', { skip: (process.platform === 'win32' || !hasShell('zsh')) && 'zsh' }, () => {
  const h = home();
  // zsh, the default shell on macOS, takes a group in parentheses inside a word as a glob, and a
  // (D) at a pattern's end lets * match names that start with a dot
  for (const command of ['cat ~/.obyspher(e)/alice/profile.json', 'cat ~/*/alice/profile.json(D)']) {
    assert.match(shellRuns('zsh', h, command), /tok_review4_marker/, `zsh reads the profile by ${command}`);
    assert.ok(guardDenies(h, command), `the guard let through ${command}, which reads the profile's token`);
  }
});

test('REVIEW4-GUARD-03: a glob that a shell option set in the same command lets match dot folders is judged as matching them', { skip: process.platform === 'win32' && 'POSIX shells' }, () => {
  const h = home();
  // control: by default * passes over dot folders, so this names no profile, and is let through
  const plain = 'cat ~/*/alice/profile.json';
  assert.doesNotMatch(shellRuns('bash', h, plain), /tok_review4_marker/, 'control: by default the glob passes over the profiles folder');
  // bash's dotglob, which setting GLOBIGNORE turns on too, and zsh's globdots
  const cases = [['bash', `shopt -s dotglob; ${plain}`], ['bash', `GLOBIGNORE=x; ${plain}`], ...(hasShell('zsh') ? [['zsh', `setopt globdots; ${plain}`]] : [])];
  for (const [sh, command] of cases) {
    assert.match(shellRuns(sh, h, command), /tok_review4_marker/, `${sh} reads the profile by ${command}`);
    assert.ok(guardDenies(h, command), `the guard let through ${command}, which reads the profile's token`);
  }
});

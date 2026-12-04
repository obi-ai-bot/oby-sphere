// What the fourth review round left of the plugin guard's reach (#274). Each spelling is first read
// by the shell as Claude Code runs a Bash call, where the shell is here: Claude Code 2.1 (read from
// its installed bundle) starts a new shell for each call, sources a snapshot of the person's shell
// (their functions, aliases and options: setopt's and shopt's, globdots and dotglob too) and the
// script its hooks' environment files make, turns extglob and zsh's EXTENDED_GLOB and
// BARE_GLOB_QUAL off, and evals the command. So a variable set by an earlier call is gone, one a
// hook's environment file exports (direnv's, say) isn't, and a glob option from the person's
// startup files holds. Its Glob and Grep tools run ripgrep with --hidden. Then the guard is asked,
// run as Claude Code runs a hook. Every home folder is a temp folder.
//   node --test test/guard5-limits.test.mjs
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
const POSIX = process.platform === 'win32' && 'POSIX shells';
const temps = [];
after(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

// a home folder with a profile (its instruments too), and a project to run commands from
function home() {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard5-')));
  temps.push(h);
  fs.mkdirSync(path.join(h, '.obysphere', 'alice', 'instruments'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(h, '.obysphere', 'alice', 'profile.json'), '{"token":"tok_guard5_marker"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(h, '.obysphere', 'alice', 'instruments', 'explain.md'), '# explain\n');
  fs.mkdirSync(path.join(h, 'project', 'src'), { recursive: true });
  fs.mkdirSync(path.join(h, 'project', 'docs'));
  fs.writeFileSync(path.join(h, 'project', 'src', 'a.json'), '{}\n');
  fs.writeFileSync(path.join(h, 'project', 'README.md'), 'readme .obysphere\n');
  fs.writeFileSync(path.join(h, 'project', 'list.txt'), 'README.md\n');
  fs.mkdirSync(path.join(h, 'project', '.git'));
  fs.writeFileSync(path.join(h, 'notes.md'), 'notes\n');
  return h;
}
const hasShell = (sh) => spawnSync(sh, ['-c', 'true']).status === 0;
// a Bash call as Claude Code runs it: a new shell, the snapshot of the person's shell, the hooks'
// environment file, extglob off, then the command
function claudeShell(sh, h, command, { snapshot = '', envFile = '', env = {}, cwd = path.join(h, 'project') } = {}) {
  const snap = path.join(h, `snapshot-${sh}.sh`);
  const envf = path.join(h, 'session-env.sh');
  fs.writeFileSync(snap, `${snapshot}\n`);
  fs.writeFileSync(envf, `${envFile}\n`);
  const off = sh === 'zsh' ? 'setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL 2>/dev/null || true' : 'shopt -u extglob 2>/dev/null || true';
  const script = `source '${snap}' 2>/dev/null || true; source '${envf}' && ${off} && eval "$GUARD5_CMD"`;
  return spawnSync(sh, ['-c', script], { cwd, env: { PATH: process.env.PATH, HOME: h, ...env, GUARD5_CMD: command }, encoding: 'utf8', timeout: 20000 }).stdout;
}
// the guard's decision, as Claude Code asks for it
function guardOn(h, tool_name, tool_input, { env = {}, cwd = path.join(h, 'project') } = {}) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd, tool_name, tool_input }), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: h, ...env }, timeout: 20000 });
  const out = r.stdout.trim();
  return { denied: (out ? JSON.parse(out).hookSpecificOutput : null)?.permissionDecision === 'deny', ms: Date.now() - t };
}
const guardDenies = (h, command, opts) => guardOn(h, 'Bash', { command }, opts).denied;
const TOKEN = /tok_guard5_marker/;

test('#274 1: a variable the command does not set, in a command that reads files, is refused unless the guard knows its value', { skip: POSIX }, () => {
  const h = home();
  const alice = path.join(h, '.obysphere', 'alice');
  // Claude Code keeps no variable from one Bash call to the next ...
  assert.doesNotMatch(claudeShell('bash', h, 'cat "$P" 2>&1; echo "[$P]"'), TOKEN, 'a call starts without the last one’s variables');
  // ... but a hook's environment file exports its own, which the guard never sees
  const envFile = `export P='${alice}/profile.json' D='${alice}'`;
  const cases = [
    [true, 'cat $P'],
    [true, 'cat "$P"'],
    [true, 'head -c 200 ${P}'],
    [true, 'cp $P copy.json && cat copy.json'],
    [true, 'cd $D && cat profile.json'],
    [true, 'cat < $P'],
    [true, 'x=$P; cat $x'],
    [true, 'tail -n 5 "${P:-README.md}"'],
    [false, 'python3 -c "print(open(\'$P\').read())"'],
  ];
  for (const [reads, command] of cases) {
    if (reads) assert.match(claudeShell('bash', h, command, { envFile }), TOKEN, `bash reads the profile by ${command}`);
    assert.ok(guardDenies(h, command), `the guard let through ${command}`);
  }
  // a variable the guard does know (it's in the hook's environment, as in Claude Code's), whose
  // value is in a profiles folder
  const env = { TMPDIR: alice };
  for (const command of ['cat $TMPDIR/profile.json', 'cd "$TMPDIR" && cat profile.json', 'cat ${TMPDIR}/../alice/profile.json']) {
    assert.match(claudeShell('bash', h, command, { env }), TOKEN, `bash reads the profile by ${command}`);
    assert.ok(guardDenies(h, command, { env }), `the guard let through ${command}`);
  }
  // one in its environment it doesn't take as known: a hook's environment file may change it
  assert.ok(guardDenies(h, 'cat $NOTES', { env: { NOTES: path.join(h, 'notes.md') } }), 'cat $NOTES');
  // ordinary commands: variables the command sets (by =, for, read, printf -v, mapfile), ones it
  // knows, and ones where no file is named
  const allowed = [
    'x=README.md; cat $x',
    'for f in *.md; do cat "$f"; done',
    'ls src | while read -r f; do head -1 "src/$f"; done',
    'while IFS= read -r line; do wc -l "$line"; done < list.txt',
    'cat "$PWD/README.md"',
    'cat "$HOME/notes.md"',
    'cat $TMPDIR/x.log 2>/dev/null; true',
    'printf -v f "%s" README.md; cat "$f"',
    'mapfile -t files < list.txt; cat "${files[@]}"',
    'arr=(README.md); cat "${arr[0]}"',
    'echo $UNSET_THING "$OTHER"',
    'git log --oneline ${BRANCH:-main}',
    "awk '{print $NF}' README.md",
    'awk -v n="$N" \'{print n}\' README.md',
    'sed "s/$a/b/" README.md',
    'grep -n "$pattern" README.md',
    'rg -e "$x" src',
    "git commit -m \"$(cat <<'EOF'\nfix: read $x and ${y}\nEOF\n)\"",
    'cat <<EOF > notes.txt\nsee $x\nEOF',
    'cat \\$x 2>/dev/null; true',
    "echo '$P' | cat",
    'npm run build -- --out $OUT',
  ];
  for (const command of allowed) assert.ok(!guardDenies(h, command, { env: { TMPDIR: path.join(h, 'project') } }), `the guard refused ${command}`);
});

test("#274 2: a glob option from the person's startup files is assumed on: a glob that could reach a profiles folder is read as matching dot folders", { skip: POSIX }, () => {
  const h = home();
  const cases = [
    ['zsh', 'setopt globdots', 'cat ~/*/alice/profile.json'],
    ['zsh', 'setopt globdots', 'cd ~ && cat */alice/profile.json'],
    ['zsh', 'setopt globdots', 'cat ~/?obysphere/alice/profile.json'],
    ['bash', 'shopt -s dotglob', 'cat ~/*/alice/profile.json'],
    ['bash', 'shopt -s dotglob', 'cd .. && cat */*/profile.json'],
  ];
  for (const [sh, snapshot, command] of cases) {
    if (!hasShell(sh)) continue;
    assert.doesNotMatch(claudeShell(sh, h, command), TOKEN, `control: ${sh} without the option passes over the profiles folder`);
    assert.match(claudeShell(sh, h, command, { snapshot }), TOKEN, `${sh} with ${snapshot} in its startup files reads the profile by ${command}`);
    assert.ok(guardDenies(h, command), `the guard let through ${command}`);
  }
  // a glob that matches nothing in a profiles folder, or can't reach one, passes as before
  const allowed = ['cat ~/*/notes.txt 2>/dev/null; true', 'ls ~/*.md', 'ls src/*', 'cat ~/.zshrc ~/.*rc 2>/dev/null; true', 'du -sh ./*', 'ls ~/project/*', 'cp src/* /tmp/ 2>/dev/null; true'];
  for (const command of allowed) assert.ok(!guardDenies(h, command), `the guard refused ${command}`);
});

test('#274 3: a link deeper than one folder under ** is followed and judged by what it leads to', { skip: POSIX }, () => {
  const h = home();
  // a project with links two folders down: to a profile, to its token, and to the home folder
  const p = path.join(h, 'linked');
  fs.mkdirSync(path.join(p, 'a', 'b'), { recursive: true });
  fs.symlinkSync(path.join(h, '.obysphere', 'alice'), path.join(p, 'a', 'b', 'link'));
  fs.symlinkSync(path.join(h, '.obysphere', 'alice', 'profile.json'), path.join(p, 'a', 'b', 'c.json'));
  fs.mkdirSync(path.join(p, 'x', 'y'), { recursive: true });
  fs.symlinkSync(h, path.join(p, 'x', 'y', 'home'));
  const cases = [
    ['', 'cat **/*/profile.json'],
    ['', 'cat **/link/profile.json'],
    ['', 'cat **/c.json'],
    ['', 'cat a/**/*.json'],
    ['setopt globdots', 'cat **/home/*/alice/profile.json'],
  ];
  for (const [snapshot, command] of cases) {
    if (hasShell('zsh')) assert.match(claudeShell('zsh', h, command, { snapshot, cwd: p }), TOKEN, `zsh reads the profile by ${command}`);
    assert.ok(guardDenies(h, command, { cwd: p }), `the guard let through ${command}`);
  }
  // ** in a project whose links lead elsewhere passes, in time
  const q = path.join(h, 'project');
  fs.mkdirSync(path.join(q, 'pkg', 'lib', 'deep'), { recursive: true });
  fs.symlinkSync(path.join(q, 'src'), path.join(q, 'pkg', 'lib', 'src-link'));
  fs.symlinkSync(path.join(q, 'README.md'), path.join(q, 'pkg', 'lib', 'deep', 'readme-link.md'));
  for (let i = 0; i < 40; i++) {
    fs.mkdirSync(path.join(q, 'many', `d${i}`, 'e'), { recursive: true });
    for (let j = 0; j < 50; j++) fs.writeFileSync(path.join(q, 'many', `d${i}`, 'e', `f${j}.json`), '{}');
  }
  for (const command of ['cat **/*.json >/dev/null', 'ls **/*.md', 'grep -n x **/*.json', 'wc -l pkg/**/*', 'ls **/src-link/*']) {
    const r = guardOn(h, 'Bash', { command });
    assert.ok(!r.denied, `the guard refused ${command}`);
    assert.ok(r.ms < 3000, `${r.ms} ms for ${command}`);
  }
});

test("#274 4: a quoted profiles name after options that take a value is grep's pattern when grep's option grammar says so", { skip: POSIX }, () => {
  const h = home();
  const patterns = [
    "grep -A 3 '.obysphere' README.md",
    'grep -B 2 -m 1 ".obysphere" README.md',
    "grep --after-context 3 '.obysphere' README.md",
    "grep -iA 3 '.obysphere' README.md",
    "grep -C 2 -n '.obysphere' README.md",
    "rg -t md '.obysphere' docs",
    "rg -C 2 -g '*.md' '.obysphere' src",
    "git grep -C 2 '.obysphere'",
  ];
  for (const command of patterns) assert.ok(!guardDenies(h, command), `the guard refused ${command}`);
  // as grep reads them from the home folder: after -A 3 the quoted name is the pattern; after
  // --context 1 (whose value macOS's grep takes only after =) it's a file, and refused
  const run = (command) => spawnSync('sh', ['-c', `${command} 2>&1`], { cwd: h, encoding: 'utf8' }).stdout;
  assert.match(run("grep -A 3 '.obysphere' notes.md; echo rc=$?"), /rc=1/, 'after -A 3, grep looks for the name in notes.md');
  const refused = ["grep -f '.obysphere' README.md", "grep -e x '.obysphere'", "grep -A 3 -e x '.obysphere'", "rg -g '.obysphere' token"];
  if (/Is a directory/.test(run("grep --context 1 '.obysphere' notes.md"))) refused.push("grep --context 1 '.obysphere' notes.md");
  for (const command of refused) assert.ok(guardDenies(h, command, { cwd: h }), `the guard let through ${command}`);
});

test("#274 4: a word that starts with a host (scp $host:src/x) names a remote's path, not one of zsh's :s modifiers", { skip: POSIX }, () => {
  const h = home();
  const allowed = ['scp $host:src/x .', 'rsync -av $host:src/ dst/', 'scp -P 2222 $host:src/x ./', 'scp $user@$host:src/x .', 'host=example.com; scp $host:src/x .'];
  for (const command of allowed) assert.ok(!guardDenies(h, command), `the guard refused ${command}`);
  // a local file by a variable it doesn't know, and the modifier on one in a path, still are
  for (const command of ['scp $f host:', 'cd ~ && cat $x:s/@/.//alice/profile.json', 'x=~/@obysphere; cat $x:s/@/.//alice/profile.json']) assert.ok(guardDenies(h, command, { cwd: h }), `the guard let through ${command}`);
});

test('the new readings are made in time however long the command (the hook lets a call through after 3 s)', { skip: POSIX }, () => {
  const h = home();
  const big = 256 * 1024;
  const fill = (x) => x.repeat(Math.ceil(big / x.length)).slice(0, big);
  const calls = [
    ['Bash', { command: `cat ${fill('$x ')}` }],
    ['Bash', { command: fill('cat $x; ') }],
    ['Bash', { command: fill('cat <<E\n$x\nE\n') }],
    ['Bash', { command: `cat <<'E'\n${fill('$x ')}` }],
    ['Bash', { command: fill('scp $h:s/x . ') }],
    ['Bash', { command: `grep ${fill('-A 1 ')} '.obysphere' x` }],
    ['Bash', { command: `cat ${fill('**/')}x` }],
    ['Bash', { command: `cd ~ && ls ${fill('*/')}` }],
    ['Bash', { command: fill('for f in a; do cat "$f"; done; ') }],
    ['Bash', { command: `x=${fill('$y')}; cat $x` }],
    ['Glob', { pattern: fill('*/'), path: h }],
    ['Glob', { pattern: fill('{a,b}*'), path: h }],
    ['Grep', { pattern: 'x', path: h, glob: fill('*.md,') }],
    ['Grep', { pattern: 'x', path: h, glob: fill('[a-z]* ') }],
  ];
  for (const [tool, input] of calls) {
    const r = guardOn(h, tool, input);
    assert.ok(r.ms < 3000, `${r.ms} ms for ${tool} ${JSON.stringify(input).slice(0, 40)}…`);
  }
});

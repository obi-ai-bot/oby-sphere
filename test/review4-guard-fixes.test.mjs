// The fourth security review's fixes (#220), beyond the review's own tests: the plugin's guard reads
// the rest of each spelling family (ANSI-C quotes paired against other quotes, zsh's and bash's
// extended glob syntax, the other ways to set a dot-matching option, a class by name in a glob),
// in time however long the command, and still lets through ordinary commands with those
// characters (`$'\n'`, subshells, `$(…)`, arrays, `shopt` for other options, zsh qualifiers).
// Each spelling is first read by the shell itself where it can be. Every home folder is a temp
// folder.
//   node --test test/review4-guard-fixes.test.mjs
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
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review4-guard-fixes-')));
  temps.push(h);
  fs.mkdirSync(path.join(h, '.obysphere', 'alice'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(h, '.obysphere', 'alice', 'profile.json'), '{"token":"tok_review4_fixes"}\n', { mode: 0o600 });
  fs.mkdirSync(path.join(h, 'project', 'src'), { recursive: true });
  fs.writeFileSync(path.join(h, 'project', 'src', 'a.json'), '{}\n');
  fs.writeFileSync(path.join(h, 'project', 'README.md'), 'readme\n');
  fs.mkdirSync(path.join(h, 'project', '.git'));
  return h;
}
const hasShell = (sh) => spawnSync(sh, ['-c', 'true']).status === 0;
const shellRuns = (sh, h, command) => spawnSync(sh, ['-c', command], { cwd: path.join(h, 'project'), env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' }).stdout;
function guardDenies(h, command) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd: path.join(h, 'project'), tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: h }, timeout: 10000 });
  const out = r.stdout.trim();
  return (out ? JSON.parse(out).hookSpecificOutput : null)?.permissionDecision === 'deny';
}
const POSIX = process.platform === 'win32' && 'POSIX shells';

test('the guard refuses the profiles folder by the rest of each spelling family a shell reads', { skip: POSIX }, () => {
  const h = home();
  // [shell that reads it, or null where the shell here may not (an older bash), command]
  const cases = [
    // $'…' after a quote that pairs otherwise, and \u, as zsh decodes it
    ['bash', "echo 'costs 5$'; cat ~/$'\\056obysphere'/alice/profile.json"],
    ['zsh', "cat ~/$'\\u002eobysphere'/alice/profile.json"],
    ['bash', "cat ~/$'\\056oby'sphere/alice/profile.json"],
    // a brace sequence of characters ({-..0} is - . / 0), and a group zsh's BRACE_CCL reads by character
    ['zsh', 'cat ~/{-..0}obysphere/alice/profile.json 2>/dev/null'],
    ['zsh', 'setopt braceccl; cat ~/{-.}obysphere/alice/profile.json 2>/dev/null'],
    // a class by name in a bracket expression
    ['bash', 'cat ~/.[[:alpha:]]bysphere/alice/profile.json'],
    ['bash', 'shopt -s dotglob; cat ~/[[:punct:]]obysphere/alice/profile.json'],
    // zsh: groups with alternatives, a qualifier on a recursive glob, EXTENDED_GLOB's forms
    ['zsh', 'cat ~/.obyspher(e|x)/alice/profile.json'],
    ['zsh', 'cat ~/**/profile.json(D)'],
    ['zsh', 'setopt extendedglob; cat ~/.obyspher#e/alice/profile.json'],
    ['zsh', 'setopt extendedglob; cat ~/.obysph(e)(#c1)re/alice/profile.json'],
    ['zsh', 'setopt extendedglob; cat ~/(#a1).obyspherx/alice/profile.json'],
    ['zsh', 'setopt extendedglob; cat ~/^x/alice/profile.json(D)'],
    // the other ways to let * match a dot name
    ['zsh', 'set -4; cat ~/*/alice/profile.json'],
    ['zsh', 'setopt GLOB_DOTS; cat ~/*/alice/profile.json'],
    ['zsh', 'unsetopt no_glob_dots; cat ~/*/alice/profile.json'],
    ['zsh', 'options[globdots]=on; cat ~/*/alice/profile.json'],
    ['zsh', "zsh -4 -c 'cat ~/*/alice/profile.json'"],
    ['ksh', 'FIGNORE=x; cat ~/*/alice/profile.json'],
    // bash 4 and later (macOS's bash is 3.2): globstar with dotglob, BASHOPTS; and extglob
    [null, 'shopt -s globstar dotglob; cat ~/**/profile.json'],
    [null, "BASHOPTS=dotglob bash -c 'cat ~/*/alice/profile.json'"],
    ['bash', 'shopt -s extglob\ncat ~/.obyspher@(e)/alice/profile.json'],
  ];
  for (const [sh, command] of cases) {
    if (sh && !hasShell(sh)) continue;
    if (sh) assert.match(shellRuns(sh, h, command), /tok_review4_fixes/, `${sh} reads the profile by ${command}`);
    assert.ok(guardDenies(h, command), `the guard let through ${command}`);
  }
  // the console's local API, its path spelled with an escape in $'…'
  const local = "curl http://localhost:4871/$'\\x6c'ocal/settings";
  assert.match(spawnSync('bash', ['-c', `printf '%s' ${local.slice(5)}`], { encoding: 'utf8' }).stdout, /\/local\/settings$/);
  assert.ok(guardDenies(h, local), `the guard let through ${local}`);
});

test("the guard refuses a profiles folder's quoted name used as a path, and one a parameter operator makes", { skip: POSIX }, () => {
  const h = home();
  const cases = [
    // a quoted name is a search word only as a search's pattern; as a cd, pushd or cp target, or a
    // file grep reads, it's a path
    ['bash', "cd ~ && cd '.obysphere' && cat alice/profile.json"],
    ['bash', 'cd ~ && pushd ".obysphere" >/dev/null && cat alice/profile.json'],
    ['bash', "cd ~ && cp -R '.obysphere' project/copy && cat project/copy/alice/profile.json"],
    ['bash', "cd ~ && grep -f '.obysphere' x 2>/dev/null; cd ~ && cd \".obysphere\" && cat alice/profile.json"],
    // an operator on a variable the command set: worked out as the shell does
    ['bash', 'x=~/@obysphere; cat ${x/@/.}/alice/profile.json'],
    ['bash', 'x=~/@obysphere; cat ${x//@/.}/alice/profile.json'],
    ['bash', 'x=~/@obysphere; y=@; cat ${x/$y/.}/alice/profile.json'],
    ['bash', 'x=~/@obysphere; cat ${x/#*@/$HOME/.}/alice/profile.json'],
    ['bash', 'x=~/@@.obysphere; cat ${x%@@*}${x#*@@}/alice/profile.json'],
    ['bash', 'x=~/@obysphere; cat ${z:-${x/@/.}}/alice/profile.json'],
    // quoted parts of a pattern or a replacement, and a ${…} in double quotes with quotes of its own
    ['bash', `x=~/@obysphere; cat \${x/'@'/'.'}/alice/profile.json`],
    ['bash', `x=~/@@.obysphere; cat \${x%"@@"*}\${x#*'@@'}/alice/profile.json`],
    ['bash', 'x=~/@obysphere; cat "${x/"@"/.}"/alice/profile.json'],
    ['zsh', 'x=~/@obysphere; cat ${x:s/@/./}/alice/profile.json'],
    ['zsh', 'x=~/@obysphere; cat ${x:gs/@/./}/alice/profile.json'],
    ['zsh', 'x=~/@obysphere; cat $x:s/@/.//alice/profile.json'],
    // one it can't work out (a variable it doesn't know, zsh's flags), in a path: anything
    [null, 'cat ${u/X/.}/alice/profile.json'],
    [null, 'cat ${(L)u}/alice/profile.json'],
  ];
  for (const [sh, command] of cases) {
    if (sh && !hasShell(sh)) continue;
    if (sh) assert.match(shellRuns(sh, h, command), /tok_review4_fixes/, `${sh} reads the profile by ${command}`);
    assert.ok(guardDenies(h, command), `the guard let through ${command}`);
  }
});

test("a command made to be slow to read by the new spellings is read in time (within the 15 s the guard hook has, after which the call is refused)", { skip: POSIX }, () => {
  const h = home();
  const big = 256 * 1024;
  const fill = (x) => x.repeat(Math.ceil(big / x.length)).slice(0, big);
  const a = 'a'.repeat(4000);
  for (const command of [fill("$'\\056"), `cat $'${fill('\\x41')}'`, fill("$'a"), `cat ${fill('[')}#`, `cat ${fill('{')}#`, `cat ${'('.repeat(30000)}a${')'.repeat(30000)}`, `cat ${fill('(#a1)x/')}`, fill('x(D) '), `setopt globdots; cat ~/${fill('**/')}`, `cat ${fill('[[:alpha:]')}`, fill("$'\\056'(e|x)#^~ "), `x=${a}; cat ~/\${x##*a*a*b}/y`, `x=${a}; cat ~/\${x//*b/c}/y`, fill('${x/a/b}/'), `x=abc; ${fill('${x/a/b}/')}`, fill('${'), `cat ${'${z:-'.repeat(20000)}${'}'.repeat(20000)}`, `x=a; ${fill('$x:s/a/b/ ')}`, fill("grep '.obysphere' x; "), fill('${a}')]) {
    const t = Date.now();
    guardDenies(h, command);
    const ms = Date.now() - t;
    assert.ok(ms < 10000, `${ms} ms for ${command.slice(0, 30)}…`);
  }
  // a glob under a path too deep to be on the disk, before a profile's file: refused, in time
  const t = Date.now();
  assert.ok(guardDenies(h, `cat ${fill('a/')}*; cat ~/.obysphere/alice/profile.json`), 'the profile after a deep glob was let through');
  assert.ok(Date.now() - t < 10000, `${Date.now() - t} ms for a deep glob`);
});

test('the guard still lets through ordinary commands with escapes, parentheses and shell options', { skip: POSIX }, () => {
  const h = home();
  const allowed = [
    "printf $'a\\nb\\n' > out.txt",
    "echo $'tab\\there' && git log --oneline -3 | cat",
    '(cd src 2>/dev/null; ls)',
    'echo $(ls) && x=$((1+2)) && echo $x',
    'arr=(a b c); echo ${arr[1]}',
    'f() { echo hi; }; f',
    'cat <(echo a) | wc -l',
    'diff <(ls) <(ls -a)',
    'case x in (a|b) echo y;; esac',
    '[[ abc == a@(b|c)c ]] && echo m',
    'echo "$(date)" > when.txt',
    "git commit -m 'fix(guard): read (#12) and ^x ~y'",
    'git show HEAD~1 --stat | cat',
    "grep -n '^import' src/*.json",
    'shopt -s nullglob; ls *.md',
    'shopt -s globstar; ls **/*.json',
    'shopt -s extglob; ls !(node_modules)',
    'shopt -s dotglob; ls src/*',
    'shopt -s dotglob; ls ./*',
    'setopt extendedglob; ls ^node_modules',
    'setopt nullglob; ls *.md',
    'ls *(.)',
    'ls -d *(/)',
    'ls *(D)',
    'cat ~/*/notes.txt',
    'for i in {1..3}; do echo $i; done',
    'echo {a..e}',
    'mkdir -p build/{debug,release}',
    'cp README.md{,.bak}',
    'cat src/[ab].json',
    'grep -r ".obysphere" docs',
    "grep -rn '.obysphere' docs src",
    "rg '.obysphere' src",
    "rg -i -e '.obysphere' src",
    'git grep -n ".obysphere"',
    "grep -e foo -e '.obysphere' -r .",
    "LC_ALL=C grep -c '.obysphere' README.md",
    "cat README.md | grep '.obysphere'",
    'for f in *.md; do echo "${f%.md}"; done',
    'echo ${PWD##*/}',
    'git log --oneline ${BRANCH:-main}',
    'name=report.txt; cp "$name" "${name%.txt}.bak"',
    'v=1.2.3; echo ${v//./-}',
    'echo ${USER^^} ${USER,,} ${#USER}',
    'f=src/a.json; cat ${f#src/}',
    'd=build; mkdir -p ${d}/out ${OUT_DIR:-dist}/x',
    'echo $HOME:/usr/bin',
    `echo "{a,b}" '{c,d}' "\${HOME}" | cat`,
    'for p in ${PATH//:/ }; do echo $p; done',
  ];
  for (const command of allowed) assert.ok(!guardDenies(h, command), `the guard refused ${command}`);
});

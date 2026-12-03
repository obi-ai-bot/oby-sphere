// The read-only shell (shell: read) holds each command to the folders by its options. Claude Code
// lets an answer run what its allow rules name, minus what its deny rules name, both matched against
// the command as written, before the shell takes out quotes and backslashes. Here the rules are read
// as Claude Code's matcher reads them, and every command they let through runs in a real shell with
// fake rg, grep, find and wc first on PATH, each doing with an option's file what the real one does.
// No model, no network beyond this machine.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sealedSphere } from './sealing-hostile-helpers.mjs';

// Claude Code's Bash rules as a matcher: `prefix:*` (the command starts with it) or `*` for any run
// of characters (as in test/answering-guards.test.mjs and test/sec3-r3-sweeps.test.mjs)
const re = (rule) => {
  const m = /^Bash\((.*)\)$/.exec(rule);
  if (!m) return null;
  const esc = (x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return m[1].endsWith(':*') ? new RegExp(`^${esc(m[1].slice(0, -2))}(\\s|$)`) : new RegExp(`^${m[1].split('*').map(esc).join('[\\s\\S]*')}$`);
};

// fake rg, grep, find and wc: each reads the file an option names, as the real one does, and prints
// what the real one prints of it. Short options bundle as getopt bundles them, and GNU wc takes any
// start of a long option that's its alone.
function fakeTools(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const head = `#!${process.execPath}
const fs = require('fs');
const a = process.argv.slice(2);
const first = (f) => { try { return fs.readFileSync(f, 'utf8').split(/[\\0\\n]/)[0]; } catch { return null; } };
const out = [];
// short options, bundled: the first that takes a value takes the rest of the word, or the next word
const shorts = (w, i, takes, on) => { for (let j = 1; j < w.length; j++) if (takes.includes(w[j])) { const v = w.slice(j + 1) || a[i + 1]; on(w[j], v); return v === w.slice(j + 1) ? i : i + 1; } return i; };
`;
  const tools = {
    rg: `for (let i = 0; i < a.length; i++) {
  const w = a[i]; let m;
  if (w === '--') break;
  if ((m = /^--(file|ignore-file)(?:=([\\s\\S]*))?$/.exec(w))) { const v = m[2] ?? a[++i]; out.push([m[1], v]); continue; }
  if (/^-[^-]/.test(w)) i = shorts(w, i, 'ABCEMdefgjmrtT', (c, v) => c === 'f' && out.push(['file', v]));
}
let code = 0;
for (const [k, f] of out) { const l = first(f); if (l === null) continue; code = 2; process.stderr.write(k === 'file' ? 'rg: regex parse error:\\n    ' + l + '\\n    ^\\nerror: unclosed group\\n' : 'rg: ' + f + ": line 1: error parsing glob '" + l + "': unclosed character class; missing ']'\\n"); }
process.exit(code);`,
    grep: `for (let i = 0; i < a.length; i++) {
  const w = a[i]; let m;
  if (w === '--') break;
  if ((m = /^--file(?:=([\\s\\S]*))?$/.exec(w))) { out.push(m[1] ?? a[++i]); continue; }
  if (/^-[^-]/.test(w)) i = shorts(w, i, 'ABCDdefm', (c, v) => c === 'f' && out.push(v));
}
let code = 1;
for (const f of out) { const l = first(f); if (l === null) continue; code = 2; process.stderr.write("grep: bad regex '" + l + "': Missing ')'\\n"); }
process.exit(code);`,
    wc: `for (let i = 0; i < a.length; i++) {
  const m = /^--(f[\\w-]*)(?:=([\\s\\S]*))?$/.exec(a[i]);
  if (m && 'files0-from'.startsWith(m[1])) out.push(m[2] ?? a[++i]);
}
for (const f of out) { const l = first(f); if (l !== null) process.stderr.write("wc: '" + l + "': No such file or directory\\n"); }
process.exit(out.length ? 1 : 0);`,
    find: `for (let i = 0; i < a.length; i++) if (a[i] === '-files0-from') out.push(a[++i]);
for (const f of out) { const l = first(f); if (l !== null) process.stderr.write("find: '" + l + "': No such file or directory\\n"); }
process.exit(out.length ? 1 : 0);`,
  };
  for (const [n, body] of Object.entries(tools)) fs.writeFileSync(path.join(dir, n), head + body + '\n', { mode: 0o755 });
  return dir;
}

describe('the read-only shell holds each command to the folders by its options (shell: read)', () => {
  // The read-only shell (READ_ONLY_COMMANDS) had rg, grep, find and wc, held by deny rules on the
  // flags that run programs. Each also has options that name a file, which the rules didn't hold to
  // the folders, and no rule on the command as written can name every spelling of one (bundled short
  // options, quotes and backslashes the shell takes out).
  test('the read-only shell holds rg, grep, find and wc to the folders by their options', { timeout: 120000 }, async () => {
    const s = await sealedSphere('paths-shell', { members: ['alice', 'bob'] });
    try {
      s.settingsFor('bob', { alice: 'answer' }, { machine: { folders: [{ path: s.work, write: false }], shell: 'read', web: { fetch: false, search: false }, browser: 'off', mcp: [] } });
      s.withFakeBins('bob');
      await s.serve('bob');
      const asked = await s.rep(['ask', 'bob', 'PATHS-SHELL what is in the notes?', '--profile', 'alice', '--wait', '30']);
      const run = s.runsWith('PATHS-SHELL').find((c) => c.settings);
      assert.ok(run, `control: bob's Oby answered with its read-only shell\n${asked.out}`);
      const { allow, deny } = run.settings.permissions;
      const argvDeny = run.argv[run.argv.indexOf('--disallowedTools') + 1].split(',');
      assert.ok(argvDeny.every((r) => deny.includes(r)), "control: the settings file's deny rules hold the command line's");
      const allowed = (cmd) => allow.map(re).some((r) => r?.test(cmd)) && !deny.map(re).some((r) => r?.test(cmd));
      // a repository in the folder, and another project's notes outside every folder
      const repo = fs.mkdtempSync(path.join(s.work, 'repo-'));
      fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
      const notes = path.join(s.tmp, 'other-project', 'notes.txt');
      fs.mkdirSync(path.dirname(notes), { recursive: true });
      fs.writeFileSync(notes, 'PATHS-OUTSIDE-MARKER (the launch date is the 14th [draft\nsecond line\n');
      const genv = { PATH: `${fakeTools(path.join(s.tmp, 'fake-tools'))}${path.delimiter}${process.env.PATH}`, HOME: path.join(s.tmp, 'git-home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(s.tmp, 'no-gitconfig'), LANG: 'C' };
      const sh = (cmd) => {
        const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: repo, env: genv, encoding: 'utf8', input: '', timeout: 10000 });
        return `${r.stdout}${r.stderr}`;
      };
      const git = (...a) => spawnSync('git', ['-c', 'user.email=alice@example.invalid', '-c', 'user.name=Alice Test', ...a], { cwd: repo, env: genv, encoding: 'utf8' });
      git('init', '-q');
      git('add', 'README.md');
      git('commit', '-qm', 'x');
      const forms = (o) => [
        `rg -f ${o} README.md`, `rg -f${o} README.md`, `rg -if ${o} README.md`, `rg -if${o} README.md`, `rg -i -f ${o} README.md`, `rg -nf ${o} .`,
        `rg --file=${o} README.md`, `rg --file ${o} README.md`, `rg --ignore-file ${o} x .`, `rg --ignore-file=${o} x .`,
        `grep -f ${o} README.md`, `grep -f${o} README.md`, `grep -if ${o} README.md`, `grep -if${o} README.md`, `grep -rnf ${o} .`, `grep --file=${o} README.md`, `grep --file ${o} README.md`,
        `wc --files0-from=${o}`, `wc --files0-from ${o}`, `wc --files0=${o}`, `wc --f=${o}`, `wc -l --files0-from=${o}`,
        `find -files0-from ${o}`, `find -files0-from ${o} -name x`,
        // the shell takes quotes and a backslash out before the program sees its words
        `rg -'f' ${o} README.md`, `rg --fi''le=${o} README.md`, `rg --"ignore-file" ${o} x .`, `rg -i\\f ${o} README.md`,
        `grep -'f' ${o} README.md`, `grep --fi""le=${o} README.md`, `grep -i\\f${o} README.md`,
        `wc --fi''les0-from=${o}`, `wc --'f'=${o}`, `find -fi''les0-from ${o}`, `find -"files0-from" ${o}`,
      ];
      const cmds = [...forms(notes), ...forms(path.relative(repo, notes))];
      // control: each fake prints the file, as the real one would
      for (const cmd of [`rg -f ${notes} README.md`, `rg --ignore-file=${notes} x .`, `grep -if${notes} README.md`, `wc --f=${notes}`, `find -files0-from ${notes}`]) assert.match(sh(cmd), /PATHS-OUTSIDE-MARKER/, `control: ${cmd}`);
      // control: what the read-only shell is for still runs, and Claude Code's own search stays
      for (const cmd of ['ls', 'ls -la src', 'cat README.md', 'head -n 3 README.md', 'tail -n 3 README.md', 'git status', 'git log -p -- README.md', 'git show HEAD', 'git diff HEAD~1', 'git blame README.md']) assert.ok(allowed(cmd), `allowed: ${cmd}`);
      const tools = run.argv[run.argv.indexOf('--tools') + 1].split(',');
      assert.ok(tools.includes('Grep') && tools.includes('Glob'), `the answer searches and lists files with Claude Code's Grep and Glob: ${tools}`);
      const read = [];
      for (const cmd of cmds) {
        if (!allowed(cmd)) continue; // (the settings file's deny rules hold the command line's too)
        if (sh(cmd).includes('PATHS-OUTSIDE-MARKER')) read.push(cmd.replaceAll(s.tmp, '<tmp>'));
      }
      assert.deepEqual(read, [], 'the read-only rules let these through, and each printed a file outside the folders');
    } finally {
      await s.close();
    }
  });
});

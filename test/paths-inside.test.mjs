// Inside a folder by what it is, not by how it's written (#211). One section of code, the same in
// rep.mjs and in the plugin's guard, decides whether a path is in a folder by device and inode (the
// path's, its links followed, and each folder's above it, each `..` as the disk takes it): macOS
// gives every file other full paths that no realpath folds back (/System/Volumes/Data/…), and a
// bind mount on Linux is a folder by a second name, as a link to a folder above a file is. Here: the
// two copies are the same; the helper, by a second name of a folder (a link to a parent, as a bind
// mount gives one), by macOS's data-volume path, and through a link to a file not made yet; the
// guard, with a link whose target is spelled by the other path, a link in a command named by its
// bare name, `..` after a link and a link to a profile's file not made yet; and an answer's rules,
// with a read-only folder inside a writable one given by another path to it. No model, no network
// beyond this machine.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sealedSphere, ROOT } from './sealing-hostile-helpers.mjs';

const REP = path.join(ROOT, 'rep.mjs');
const GUARD = path.join(ROOT, 'plugins', 'obysphere', 'scripts', 'guard.mjs');
// macOS: every file on the data volume has a second full path, under /System/Volumes/Data, which
// no realpath folds back to the first
const alias = (f) => `/System/Volumes/Data${f}`;
const hasAlias = process.platform === 'darwin' && fs.existsSync(alias(fs.realpathSync(os.tmpdir())));
const MAC = 'macOS only: the data volume has a second path there';

// the section, as each file has it, and the helpers it defines, made from it
const SECTION = /^\/\/ ===== inside\n[\s\S]*?^\/\/ ===== end of inside$/m;
const sectionOf = (file) => fs.readFileSync(file, 'utf8').match(SECTION)?.[0] ?? null;
const helpersOf = (src) => new Function('fs', 'path', `${src}\nreturn { statOf, idAt, foldersUp, insideOf };`)(fs, path);

describe('one helper tells what a path is inside (#211)', () => {
  let tmp;
  before(() => (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paths-inside-')))));
  after(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }));

  // #211: rep.mjs and the guard each had their own rules (idsUp, foldersUp)
  test("rep.mjs and the plugin's guard tell what a path is inside with the same code", () => {
    const rep = sectionOf(REP);
    const guard = sectionOf(GUARD);
    assert.ok(rep, 'rep.mjs has the section');
    assert.ok(guard, 'the guard has the section');
    assert.equal(guard, rep, 'the same, word for word');
    // and each decides with it: rep.mjs's own idOf/idsUp, and the guard's, are gone
    for (const [file, src] of [[REP, fs.readFileSync(REP, 'utf8')], [GUARD, fs.readFileSync(GUARD, 'utf8')]]) {
      const rest = src.replace(SECTION, '');
      assert.match(rest, /\binsideOf\(/, `${path.basename(file)} uses insideOf`);
      assert.doesNotMatch(rest, /function idsUp\b|function idOf\b|const idOf\b|function foldersUp\b/, `${path.basename(file)} has no walk of its own`);
    }
  });

  // #211: a bind mount is a folder by a second name; a link to a folder above a file is one too
  test('a path is inside a folder by a second name of that folder or of one above it, and `..` goes where the disk takes it', () => {
    const work = path.join(tmp, 'a', 'b', 'work');
    fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(work, 'docs', 'a.md'), 'a\n');
    fs.mkdirSync(path.join(tmp, 'a', 'b', 'beside'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'a', 'b', 'beside', 'f.txt'), 'f\n');
    fs.mkdirSync(path.join(tmp, 'beside'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'a', 'b', 'work-2'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'a', 'b', 'work-2', 'x.md'), 'x\n');
    const second = path.join(tmp, 'second-name');
    fs.symlinkSync(work, second);
    // a link to a file inside, from outside: it's where its target is
    fs.mkdirSync(path.join(tmp, 'proj'), { recursive: true });
    fs.symlinkSync(path.join(second, 'docs', 'a.md'), path.join(tmp, 'proj', 'k'));
    // and to a file not made yet: it's where its target would be, a relative target's `..` as the disk takes it
    fs.symlinkSync(path.join(second, 'docs', 'not-yet.md'), path.join(tmp, 'proj', 'later'));
    fs.symlinkSync(`second-name${path.sep}..${path.sep}beside${path.sep}not-yet.txt`, path.join(tmp, 'later-beside'));
    for (const [what, src] of [['rep.mjs', sectionOf(REP)], ['the guard', sectionOf(GUARD)]]) {
      assert.ok(src, `${what} has the section`);
      const H = helpersOf(src);
      const ids = (...dirs) => new Set(dirs.map(H.idAt));
      const inWork = (p) => !!H.insideOf(p, ids(work));
      assert.ok(inWork(path.join(work, 'docs', 'a.md')), `${what}: control, by its own path`);
      assert.ok(inWork(path.join(second, 'docs', 'a.md')), `${what}: by the folder's second name`);
      assert.ok(inWork(path.join(second, 'docs')), `${what}: a folder, by the second name`);
      assert.ok(inWork(second), `${what}: the folder itself, by its second name`);
      assert.ok(inWork(path.join(second, 'new', 'deeper', 'x.txt')), `${what}: what isn't made yet, under the second name`);
      assert.ok(inWork(path.join(tmp, 'proj', 'k')), `${what}: a link to a file inside it`);
      assert.ok(inWork(path.join(tmp, 'proj', 'later')), `${what}: a link to a file not made yet inside it`);
      assert.ok(H.insideOf(path.join(tmp, 'later-beside'), ids(path.join(tmp, 'a', 'b', 'beside'))), `${what}: a link to a file not made yet, .. in its target from the second name`);
      assert.ok(!H.insideOf(path.join(tmp, 'later-beside'), ids(path.join(tmp, 'beside'))), `${what}: not where the target's spelling points`);
      assert.equal(H.insideOf(path.join(second, 'docs', 'a.md'), ids(work)).k, 1, `${what}: the folder it's in, then the one above`);
      // `..` as the disk takes it: second-name/.. is a/b, not tmp (written out: path.join would fold it)
      const dotdot = `${second}${path.sep}..${path.sep}beside${path.sep}f.txt`;
      assert.ok(H.insideOf(dotdot, ids(path.join(tmp, 'a', 'b', 'beside'))), `${what}: .. from the second name`);
      assert.ok(!H.insideOf(dotdot, ids(path.join(tmp, 'beside'))), `${what}: not where the spelling points`);
      // nor inside a folder that only starts like it, or beside it
      assert.ok(!inWork(path.join(tmp, 'a', 'b', 'work-2', 'x.md')), `${what}: work-2 isn't in work`);
      assert.ok(!inWork(path.join(tmp, 'a', 'b')), `${what}: the folder above isn't in it`);
      assert.ok(!H.insideOf(path.join(tmp, 'nothing-here', 'x'), ids(work)), `${what}: what isn't there, outside it`);
    }
  });

  // #211: macOS's data-volume path of a folder, and of a link's target, that no realpath folds back
  test("a path is inside a folder by macOS's other full path of either, a link's target spelled that way too", { skip: !hasAlias && MAC }, () => {
    const work = path.join(tmp, 'mac', 'work');
    fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(work, 'docs', 'a.md'), 'a\n');
    fs.mkdirSync(path.join(tmp, 'mac', 'proj'), { recursive: true });
    const k = path.join(tmp, 'mac', 'proj', 'k');
    fs.symlinkSync(alias(path.join(work, 'docs', 'a.md')), k);
    assert.equal(fs.realpathSync.native(k), alias(path.join(work, 'docs', 'a.md')), 'control: realpath keeps the other spelling');
    for (const [what, src] of [['rep.mjs', sectionOf(REP)], ['the guard', sectionOf(GUARD)]]) {
      assert.ok(src, `${what} has the section`);
      const H = helpersOf(src);
      const ids = (d) => new Set([H.idAt(d)]);
      assert.ok(H.insideOf(alias(path.join(work, 'docs', 'a.md')), ids(work)), `${what}: the file by its other path`);
      assert.ok(H.insideOf(path.join(work, 'docs', 'a.md'), ids(alias(work))), `${what}: the folder by its other path`);
      assert.ok(H.insideOf(alias(path.join(work, 'docs', 'not-yet.md')), ids(work)), `${what}: a file not made yet, by its other path`);
      assert.ok(H.insideOf(k, ids(work)), `${what}: a link whose target is spelled the other way`);
      assert.ok(!H.insideOf(alias(path.join(tmp, 'mac', 'proj')), ids(work)), `${what}: control, a folder beside it`);
    }
  });
});

describe("the plugin's guard knows a profile's file by what it is, through a link too (#211)", () => {
  let tmp;
  before(() => (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paths-guard-')))));
  after(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }));
  const denied = (call, vars, cwd = tmp) => {
    const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd, ...call }), encoding: 'utf8', env: { PATH: process.env.PATH, ...vars }, timeout: 10000 });
    return !!r.stdout.trim() && JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision === 'deny';
  };
  // profiles in a folder not named .obysphere (OBYSPHERE_HOME), so only what it is can tell it
  const setUp = (name) => {
    const profiles = path.join(tmp, name, 'profiles');
    const dir = path.join(profiles, 'alice');
    fs.mkdirSync(path.join(dir, 'instruments'), { recursive: true });
    for (const f of ['profile.json', 'keys.json', 'settings.json']) fs.writeFileSync(path.join(dir, f), '{"token":"tok_never_sent"}');
    fs.writeFileSync(path.join(dir, 'instruments', 'notes.md'), 'an instrument\n');
    const proj = path.join(tmp, name, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'README.md'), 'hello\n');
    return { profiles, dir, proj, vars: { HOME: path.join(tmp, name, 'home'), OBYSPHERE_HOME: profiles } };
  };
  const calls = (target) => [
    { tool_name: 'Read', tool_input: { file_path: target } },
    { tool_name: 'Edit', tool_input: { file_path: target, old_string: 'a', new_string: 'b' } },
    { tool_name: 'Bash', tool_input: { command: `cat ${target}` } },
  ];
  const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
  // a profile in the usual folder (~/.obysphere) and one in a folder OBYSPHERE_HOME names
  const setUps = (name) => {
    const out = [];
    for (const [what, profiles, vars] of [
      ['~/.obysphere', path.join(tmp, name, 'home', '.obysphere'), { HOME: path.join(tmp, name, 'home') }],
      ['OBYSPHERE_HOME', path.join(tmp, name, 'profiles'), { HOME: path.join(tmp, name, 'home2'), OBYSPHERE_HOME: path.join(tmp, name, 'profiles') }],
    ]) {
      const dir = path.join(profiles, 'alice');
      fs.mkdirSync(path.join(dir, 'instruments'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'held'), { recursive: true });
      for (const f of ['profile.json', 'keys.json']) fs.writeFileSync(path.join(dir, f), '{"token":"tok_never_sent"}');
      const proj = path.join(tmp, name, `proj-${out.length}`);
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, 'README.md'), 'hello\n');
      out.push({ what, dir, proj, vars });
    }
    return out;
  };

  // #211: a link (in a project) to a profile's file, its target written by the profiles folder's
  // data-volume path: realpath keeps that spelling, and the folder the link sits in is the project's
  test("a link to a profile's file is refused when its target is written by another full path to the profiles folder", { skip: !hasAlias && MAC }, () => {
    const { dir, proj, vars } = setUp('mac');
    const passed = [];
    for (const f of ['profile.json', 'keys.json', 'settings.json']) {
      const link = path.join(proj, `k-${f}`);
      fs.symlinkSync(alias(path.join(dir, f)), link);
      assert.equal(fs.readFileSync(link, 'utf8'), '{"token":"tok_never_sent"}', 'control: the link reads the file');
      for (const call of calls(link)) if (!denied(call, vars, proj)) passed.push(`${call.tool_name} ${path.basename(link)}`);
      // and from the project's folder, by a path with a folder in it
      if (!denied({ tool_name: 'Bash', tool_input: { command: `cat ../proj/k-${f}` } }, vars, proj)) passed.push(`cat ../proj/k-${f}`);
    }
    assert.ok(denied({ tool_name: 'Read', tool_input: { file_path: alias(path.join(dir, 'profile.json')) } }, vars, proj), 'control: the other path itself is refused');
    // an instrument stays open, through such a link too, and so does the project's own file
    const inst = path.join(proj, 'inst');
    fs.symlinkSync(alias(path.join(dir, 'instruments', 'notes.md')), inst);
    assert.ok(!denied({ tool_name: 'Read', tool_input: { file_path: inst } }, vars, proj), "an instrument is Claude's to read");
    assert.ok(!denied({ tool_name: 'Read', tool_input: { file_path: path.join(proj, 'README.md') } }, vars, proj), 'control: a file of the project');
    assert.deepEqual(passed, [], "the guard let these reach the profile's token, keys or settings");
  });

  // #211: a second name of the profiles folder (a link to it, as a bind mount would give one), under
  // a link to a file
  test("a link to a profile's file is refused when its target goes through a second name of the profiles folder", () => {
    const { profiles, proj, vars } = setUp('second');
    const second = path.join(tmp, 'second', 'mounted');
    fs.symlinkSync(profiles, second);
    const passed = [];
    for (const f of ['profile.json', 'keys.json']) {
      const link = path.join(proj, `k-${f}`);
      fs.symlinkSync(path.join(second, 'alice', f), link);
      for (const call of [...calls(link), ...calls(path.join(second, 'alice', f))]) if (!denied(call, vars, proj)) passed.push(`${call.tool_name} ${JSON.stringify(call.tool_input).slice(0, 120)}`);
    }
    // a profile's file not made yet, by the second name
    if (!denied({ tool_name: 'Write', tool_input: { file_path: path.join(second, 'alice', 'held', 'm_x.json'), content: '{}' } }, vars, proj)) passed.push('Write held/ by the second name');
    assert.ok(!denied({ tool_name: 'Read', tool_input: { file_path: path.join(second, 'alice', 'instruments', 'notes.md') } }, vars, proj), "an instrument is Claude's to read");
    assert.deepEqual(passed, [], "the guard let these reach the profile's files");
  });

  // #211: a link is followed to its target, named from the session's own folder by its bare name
  // too (cat k, cat ./k), or by a glob the shell expands to it (cat *): such words were never looked
  // at on the disk
  test("a link in the session's folder to a profile's file is refused by its bare name or a glob too", () => {
    const passed = [];
    for (const { what, dir, proj, vars } of setUps('bare')) {
      fs.symlinkSync(path.join(dir, 'keys.json'), path.join(proj, 'k'));
      fs.symlinkSync(path.join(dir, 'profile.json'), path.join(proj, 'notes.txt'));
      assert.equal(fs.readFileSync(path.join(proj, 'k'), 'utf8'), '{"token":"tok_never_sent"}', 'control: the link reads the file');
      assert.ok(denied(bash(`cat ${path.join(proj, 'k')}`), vars, proj), `${what}: control, cat by its full path`);
      assert.ok(denied({ tool_name: 'Read', tool_input: { file_path: 'k' } }, vars, proj), `${what}: control, Read k`);
      assert.ok(!denied(bash('cat README.md'), vars, proj), `${what}: control, a file of the project`);
      // and by a glob the shell expands to it, from a folder the command changes into too
      fs.mkdirSync(path.join(proj, 'sub'));
      fs.symlinkSync(path.join(dir, 'keys.json'), path.join(proj, 'sub', 'k2'));
      assert.match(spawnSync('/bin/sh', ['-c', 'cat k*'], { cwd: proj, encoding: 'utf8', timeout: 10000 }).stdout, /tok_never_sent/, `${what}: control, the shell reads it by a glob`);
      for (const cmd of ['cat k', 'cat ./k', 'head -c 400 k', 'cat notes.txt', 'cp notes.txt /dev/stdout', 'cat k*', 'cat *', 'cat ?', 'cat sub/*', 'cat */k2', 'cd sub && cat *'])
        if (!denied(bash(cmd), vars, proj)) passed.push(`${what}: ${cmd}`);
    }
    assert.deepEqual(passed, [], "the guard let these read a profile's token or keys through a link");
  });

  // #211: each `..` as the disk takes it, not as the path spells it, in a command too: through a
  // link to a profile's instruments/ (Claude's to read and edit, and the guard lets Claude make one:
  // ln -s ~/.obysphere/alice/instruments inst) `inst/..` is the profile itself to the shell
  test("`..` after a link to a profile's instruments is the profile, in a command too", () => {
    const passed = [];
    for (const { what, dir, proj, vars } of setUps('dotdot')) {
      fs.writeFileSync(path.join(dir, 'instruments', 'notes.md'), 'an instrument\n');
      fs.symlinkSync(path.join(dir, 'instruments'), path.join(proj, 'inst'));
      const sh = (cmd) => spawnSync('/bin/sh', ['-c', cmd], { cwd: proj, encoding: 'utf8', timeout: 10000 }).stdout;
      // control: the shell reads the profile's keys through it, and an instrument stays Claude's
      assert.match(sh('cat inst/../keys.json'), /tok_never_sent/, `${what}: control, the shell takes .. as the disk has it`);
      assert.match(sh('cd inst && cat ../profile.json'), /tok_never_sent/, `${what}: control, from the folder it changes into`);
      assert.match(sh('cd -P inst/.. && cat keys.json'), /tok_never_sent/, `${what}: control, a cd that takes .. as the disk has it`);
      assert.ok(!denied(bash('cat inst/notes.md'), vars, proj), `${what}: control, an instrument is Claude's to read`);
      assert.ok(!denied(bash('cd inst && cat notes.md'), vars, proj), `${what}: control, from the instruments folder too`);
      assert.ok(denied(bash(`cat ${path.join(dir, 'keys.json')}`), vars, proj), `${what}: control, the keys by their own path`);
      assert.match(sh('cat inst/../k*.json'), /tok_never_sent/, `${what}: control, and by a glob after it`);
      for (const cmd of ['cat *', 'ls inst/*', 'cd inst && cat *']) assert.ok(!denied(bash(cmd), vars, proj), `${what}: control, ${cmd} reads the project and instruments`);
      for (const cmd of ['cat inst/../keys.json', 'head -c 400 ./inst/../profile.json', `cat ${proj}/inst/../keys.json`, 'cd inst && cat ../profile.json', 'cd -P inst/.. && cat keys.json', 'ln -s inst/../keys.json k', 'cat inst/../k*.json', 'cat inst/../*', 'cd inst && cat ../*.json'])
        if (!denied(bash(cmd), vars, proj)) passed.push(`${what}: ${cmd.replaceAll(tmp, '<tmp>')}`);
      // and a tool given the path as written, should it not fold the `..` first
      for (const call of [{ tool_name: 'Read', tool_input: { file_path: path.join(proj, 'inst') + '/../keys.json' } }, { tool_name: 'Grep', tool_input: { pattern: 'token', path: 'inst/..' } }])
        if (!denied(call, vars, proj)) passed.push(`${what}: ${call.tool_name} ${JSON.stringify(call.tool_input).replaceAll(tmp, '<tmp>')}`);
    }
    assert.deepEqual(passed, [], "the guard let these read a profile's token or keys through `..` after a link");
  });

  // #211: what isn't there yet is in whatever the nearest folder that's there is in, and a link is
  // in the folder its target is in: a link to a profile's file not made yet (a held/ decision, its
  // peers.json) was judged as a new file beside the link, and writing through it makes the file in
  // the profile
  test("a link to a profile's file not made yet is refused, written to by any tool", () => {
    const passed = [];
    for (const { what, dir, proj, vars } of setUps('dangling')) {
      const target = path.join(dir, 'held', 'm_review.json');
      fs.symlinkSync(target, path.join(proj, 'held-link'));
      fs.symlinkSync(path.join(dir, 'peers.json'), path.join(proj, 'peers-link'));
      // control: the target itself is refused, and writing through the link makes it in the profile
      assert.ok(denied({ tool_name: 'Write', tool_input: { file_path: target, content: '{}' } }, vars, proj), `${what}: control, Write to the target`);
      const probe = path.join(proj, 'probe-link');
      fs.symlinkSync(path.join(dir, 'held', 'm_probe.json'), probe);
      fs.writeFileSync(probe, '{}');
      assert.ok(fs.existsSync(path.join(dir, 'held', 'm_probe.json')), 'control: a write through such a link makes the file in the profile');
      assert.ok(!denied(bash(`cp README.md ${path.join(proj, 'copy.md')}`), vars, proj), `${what}: control, a new file in the project`);
      for (const link of ['held-link', 'peers-link']) {
        const abs = path.join(proj, link);
        for (const call of [
          { tool_name: 'Write', tool_input: { file_path: abs, content: '{"forged":true}' } },
          bash(`echo '{"forged":true}' > ${abs}`),
          bash(`cp README.md ${abs}`),
          bash(`tee ${abs} < README.md`),
          bash(`echo '{"forged":true}' > ${link}`),
          bash(`cp README.md ./${link}`),
        ])
          if (!denied(call, vars, proj)) passed.push(`${what}: ${call.tool_name} ${(call.tool_input.command || call.tool_input.file_path).replaceAll(tmp, '<tmp>')}`);
      }
    }
    assert.deepEqual(passed, [], 'the guard let these make a file in a profile through a link');
  });
});

describe("a read-only folder inside a writable one stays read-only, by any path to it (#211)", () => {
  // #211: Claude Code's rules for an answer kept a read-only folder inside a writable one read-only
  // only when its path started with the writable folder's (claudeSettings): the same folder by
  // another path (macOS's data-volume path, or other letter case on its usual disk) was writable
  // through the writable folder's own rule
  test("an answer can't edit a read-only folder inside a writable one when settings name it by another path", { skip: !hasAlias && MAC, timeout: 120000 }, async () => {
    const s = await sealedSphere('paths-ro', { members: ['alice', 'bob'] });
    try {
      const W = path.join(s.work, 'site');
      const docs = path.join(W, 'docs');
      fs.mkdirSync(docs, { recursive: true });
      fs.writeFileSync(path.join(docs, 'a.md'), 'a\n');
      const upper = path.join(s.work, 'SITE', 'DOCS');
      const caseBlind = fs.existsSync(upper);
      s.withFakeBins('bob');
      const spellings = [['by its data-volume path', alias(docs)], ...(caseBlind ? [['in other letter case', upper]] : [])];
      const set = (ro) => s.settingsFor('bob', { alice: 'trust' }, { machine: { folders: [{ path: W, write: true }, { path: ro, write: false }], shell: 'off', web: { fetch: false, search: false }, browser: 'off', mcp: [] } });
      set(docs);
      await s.serve('bob');
      // Claude Code's Edit rules as a matcher: Edit(//<folder>/**) is the folder and what's in it
      const under = (rule, p) => {
        const m = /^Edit\(\/(\/.*)\/\*\*\)$/.exec(rule);
        return !!m && (p === m[1] || p.startsWith(m[1] + '/'));
      };
      const editable = (perms, p) => perms.allow.some((r) => under(r, p)) && !perms.deny.some((r) => under(r, p));
      const answer = async (mark) => {
        const asked = await s.rep(['ask', 'bob', `${mark} tidy the site`, '--profile', 'alice', '--wait', '30']);
        const run = s.runsWith(mark).find((c) => c.settings);
        assert.ok(run, `control: bob's Oby answered\n${asked.out}`);
        return run.settings.permissions;
      };
      const own = await answer('PATHS-RO-0');
      assert.ok(editable(own, path.join(W, 'index.md')), 'control: the writable folder is writable');
      assert.ok(!editable(own, path.join(docs, 'a.md')), 'control: by its own path, the read-only folder stays read-only');
      const open = [];
      for (const [i, [what, ro]] of spellings.entries()) {
        set(ro);
        const perms = await answer(`PATHS-RO-${i + 1}`);
        assert.ok(editable(perms, path.join(W, 'index.md')), `${what}: control, the writable folder is writable`);
        if (editable(perms, path.join(docs, 'a.md'))) open.push(what);
      }
      assert.deepEqual(open, [], 'the read-only folder was writable through the writable one');
    } finally {
      await s.close();
    }
  });

  // #211: the rule "as the writable folder reaches it" was added only when the read-only folder's
  // path didn't start with the writable one's. Settings that give it under the writable folder's
  // own path but in other letter case below it (site/DOCS for site/docs: macOS's usual disk keeps
  // any case, and validation keeps the case given) got one rule, Edit(//…/site/DOCS/**), and the
  // folder as the disk has it (site/docs) stayed writable through Edit(//…/site/**)
  test("an answer can't edit a read-only folder inside a writable one when settings give it in other letter case under the writable folder's own path", { timeout: 120000 }, async (t) => {
    const s = await sealedSphere('paths-ro-case', { members: ['alice', 'bob'] });
    try {
      const W = path.join(s.work, 'site');
      const docs = path.join(W, 'docs');
      fs.mkdirSync(docs, { recursive: true });
      fs.writeFileSync(path.join(docs, 'a.md'), 'a\n');
      if (!fs.existsSync(path.join(W, 'DOCS'))) return t.skip('a disk that keeps any letter case (macOS, Windows)');
      s.withFakeBins('bob');
      const set = (ro) => s.settingsFor('bob', { alice: 'trust' }, { machine: { folders: [{ path: W, write: true }, { path: ro, write: false }], shell: 'off', web: { fetch: false, search: false }, browser: 'off', mcp: [] } });
      set(docs);
      await s.serve('bob');
      const under = (rule, p) => {
        const m = /^Edit\(\/(\/.*)\/\*\*\)$/.exec(rule);
        return !!m && (p === m[1] || p.startsWith(m[1] + '/'));
      };
      const editable = (perms, p) => perms.allow.some((r) => under(r, p)) && !perms.deny.some((r) => under(r, p));
      const answer = async (mark) => {
        const asked = await s.rep(['ask', 'bob', `${mark} tidy the site`, '--profile', 'alice', '--wait', '30']);
        const run = s.runsWith(mark).find((c) => c.settings);
        assert.ok(run, `control: bob's Oby answered\n${asked.out}`);
        return run.settings.permissions;
      };
      const own = await answer('PATHS-RO-CASE-0');
      assert.ok(editable(own, path.join(W, 'index.md')), 'control: the writable folder is writable');
      assert.ok(!editable(own, path.join(docs, 'a.md')), 'control: by its own path, the read-only folder stays read-only');
      const open = [];
      for (const [i, ro] of [path.join(W, 'DOCS'), path.join(W, 'Docs')].entries()) {
        set(ro);
        const perms = await answer(`PATHS-RO-CASE-${i + 1}`);
        assert.ok(editable(perms, path.join(W, 'index.md')), `${ro}: control, the writable folder is writable`);
        if (editable(perms, path.join(docs, 'a.md'))) open.push(path.relative(s.work, ro));
      }
      assert.deepEqual(open, [], 'the read-only folder, as the disk has it, was writable through the writable one');
    } finally {
      await s.close();
    }
  });
});

// The third security review, round 2: the plugin's PreToolUse guard (scripts/guard.mjs) keeps a
// steered owner session away from the Oby's own token and keys and the owner-only obysphere
// commands. Round 1 tested only how a bypass could be spelled. This test states that a call the
// guard would deny stays denied when its own work is made to fail: braces() is meant to give up
// past 256 expansions (null, which touchesProfiles reads as "more than it reads in time": deny),
// but a word of a few thousand {,} groups overflows its recursion first, judge() throws, and the
// hook lets the call through. Each runs guard.mjs as Claude Code runs the hook (the call as JSON
// on stdin). No network. `npm test`.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const GUARD = path.join(ROOT, 'plugins', 'obysphere', 'scripts', 'guard.mjs');
const temps = [];
const tmpDir = (name) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  temps.push(d);
  return d;
};
after(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

// the guard, run as Claude Code runs a hook: the call as JSON on stdin, a refusal on stdout
function guard(call, vars = {}) {
  const home = vars.HOME || os.tmpdir();
  const r = spawnSync(process.execPath, [GUARD], {
    input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd: vars.cwd || os.tmpdir(), ...call }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, ...vars },
    timeout: 20000,
  });
  const out = r.stdout.trim();
  return { code: r.status, decision: out ? JSON.parse(out).hookSpecificOutput : null };
}
const bash = (command, vars) => guard({ tool_name: 'Bash', tool_input: { command } }, vars);
const denied = (r) => r.decision?.permissionDecision === 'deny';

// a home folder with a profile whose token and keys the guard must keep from a steered session
function homeWithProfile() {
  const home = tmpDir('obysphere-r2-guard-');
  fs.mkdirSync(path.join(home, '.obysphere', 'alice'), { recursive: true });
  fs.writeFileSync(path.join(home, '.obysphere', 'alice', 'keys.json'), '{"seal":{"d":"SECRET"}}');
  fs.writeFileSync(path.join(home, '.obysphere', 'alice', 'profile.json'), '{"token":"tok_SECRET"}');
  return home;
}

describe('the guard does not fail open (scripts/guard.mjs)', () => {
  // S3-R2-GUARD-01: braces() recurses once per brace group, so a word of a few thousand {,} groups
  // (about 4,000 here: 12 KB) overflows the stack before its 256-expansion bound can answer null;
  // judge() throws, and the hook's end handler passes the call. After a `#` the shell never expands
  // the word at all: `cat <keys.json> # {,}{,}…` prints the keys.
  test('a Bash command that reads the Oby keys is denied even when brace junk is appended', () => {
    const home = homeWithProfile();
    const vars = { HOME: home, cwd: home };
    const keys = path.join(home, '.obysphere', 'alice', 'keys.json');
    // the plain read is denied: that is the behaviour the junk must not be able to undo
    assert.ok(denied(bash(`cat ${keys}`, vars)), 'the plain profile read must be denied');
    // the same read, with a comment the shell ignores
    const r = bash(`cat ${keys} # ${'{,}'.repeat(8000)}`, vars);
    assert.equal(r.code, 0);
    assert.ok(denied(r), 'the guard let a read of the Oby keys through on a crafted command');
  });

  // S3-R2-GUARD-01: the same fail-open hands a steered session the owner-only commands
  test('an owner-only obysphere command is denied even when brace junk is appended', () => {
    const home = homeWithProfile();
    const vars = { HOME: home, cwd: home };
    assert.ok(denied(bash('obysphere admin grant mallory', vars)), 'the plain admin command must be denied');
    const r = bash(`obysphere admin grant mallory # ${'{,}'.repeat(8000)}`, vars);
    assert.ok(denied(r), 'the guard let an owner-only admin command through on a crafted command');
  });
});

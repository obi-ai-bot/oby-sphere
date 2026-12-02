// The third security review, round 2: the round-1 fixes on members' machines (rep.mjs, the console
// page, the plugin's guard), attacked again. Each test states a property a round-1 fix was meant to
// give, with only what its attacker has, and fails where an edge of that fix still lets it go.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consoleAuth } from './console-auth-helpers.mjs';
import { sealedSphere, envelope as sealedEnvelope, waitFor, freePort, ROOT } from './sealing-hostile-helpers.mjs';

const b64 = (b) => Buffer.from(b).toString('base64url');
// macOS: every file on the data volume has a second full path, under /System/Volumes/Data, which
// no realpath folds back to the first
const alias = (f) => `/System/Volumes/Data${f}`;
const hasAlias = process.platform === 'darwin' && fs.existsSync(alias(fs.realpathSync(os.tmpdir())));

// ---- the plugin's PreToolUse guard (plugins/obysphere/scripts/guard.mjs), run as Claude Code runs a hook
describe("sec3 round 2, client fixes: the plugin's guard", () => {
  const GUARD = path.join(ROOT, 'plugins', 'obysphere', 'scripts', 'guard.mjs');
  let tmp;
  before(() => (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sec3-r2-guard-')))));
  after(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }));
  const denied = (call, vars, cwd = tmp) => {
    const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd, ...call }), encoding: 'utf8', env: { PATH: process.env.PATH, ...vars }, timeout: 10000 });
    return !!r.stdout.trim() && JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision === 'deny';
  };

  // S3-R2-REVIEW-CLIENT-02 (round 1: S3-OLDFIXES-09, whose fix says the guard knows a profiles
  // folder "by any other path to it, in a command too"). A profile's instruments/ is left open, so a
  // command may change into it; a path after that is read from there, not from the session's folder
  // the guard reads it from: `..` is the profile itself. In the default ~/.obysphere, on any system.
  test("a command that changes into a profile's instruments folder reaches none of the profile's own files from there", () => {
    const home = path.join(tmp, 'home-cd');
    const dir = path.join(home, '.obysphere', 'alice');
    fs.mkdirSync(path.join(dir, 'instruments'), { recursive: true });
    for (const f of ['profile.json', 'keys.json', 'settings.json']) fs.writeFileSync(path.join(dir, f), '{}');
    const vars = { HOME: home };
    const passed = [];
    for (const command of [
      'cd ~/.obysphere/alice/instruments && cat ../profile.json', // the token
      `cd ${path.join(dir, 'instruments')}; cat ../keys.json`, // the private keys
      '(cd ~/.obysphere/alice/instruments && cat ../settings.json)',
      'pushd ~/.obysphere/alice/instruments && cat ../profile.json',
      // and a write: who the Oby trusts
      `cd ~/.obysphere/alice/instruments && printf '{"access":{"default":"trust"}}' > ../settings.json`,
    ])
      if (!denied({ tool_name: 'Bash', tool_input: { command } }, vars, path.join(tmp))) passed.push(command);
    // control: the same files, named from the session's own folder, are refused
    assert.ok(denied({ tool_name: 'Bash', tool_input: { command: 'cat ~/.obysphere/alice/instruments/../profile.json' } }, vars), 'control');
    assert.deepEqual(passed, [], "the guard let these reach the profile's token, keys or settings");
  });

  // S3-R2-REVIEW-CLIENT-03 (round 1: S3-OLDFIXES-09). The fix compares the folders a path is in by
  // what they are (device and inode), starting from the file, or from the folder it's in when the
  // file isn't there yet: a file in a folder of the profile that isn't made yet (held/, where a
  // decision the owner made waits; or a profile of its own) has neither, so by the profiles folder's
  // other macOS path it's written.
  test("a file the session writes in a profile's folder that isn't made yet is refused by the profiles folder's other full path too", { skip: !hasAlias && 'macOS only: the data volume has a second path there' }, () => {
    const profiles = path.join(tmp, 'profiles');
    const dir = path.join(profiles, 'alice');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['profile.json', 'settings.json']) fs.writeFileSync(path.join(dir, f), '{}');
    const vars = { HOME: path.join(tmp, 'home-alias'), OBYSPHERE_HOME: profiles };
    const held = path.join(dir, 'held', 'm_r2forged01.json');
    assert.ok(denied({ tool_name: 'Write', tool_input: { file_path: held, content: '{}' } }, vars), 'control: by its own path, refused');
    const passed = [];
    for (const call of [
      { tool_name: 'Write', tool_input: { file_path: alias(held), content: '{}' } },
      { tool_name: 'Write', tool_input: { file_path: alias(path.join(profiles, 'mallory', 'profile.json')), content: '{}' } },
      { tool_name: 'Bash', tool_input: { command: `ditto ${path.join(tmp, 'x.json')} ${alias(held)}` } },
    ])
      if (!denied(call, vars)) passed.push(JSON.stringify(call.tool_input).slice(0, 160));
    assert.deepEqual(passed, [], 'written in the profiles folder by its other full path');
  });

  // S3-R2-REVIEW-CLIENT-05 (a regression from S3-OLDFIXES-09's fix). To follow every other spelling
  // of a profile's file in a command, the fix looks at each word with a `/` on the disk, at most 256
  // of them, and refuses a command with more as touching the Oby's own files. A command over a long
  // list of the project's own files names no profile at all.
  test("a command over many of the project's own files, none of them a profile's, isn't refused as touching the Oby's files", () => {
    const home = path.join(tmp, 'home-many');
    fs.mkdirSync(path.join(home, '.obysphere', 'alice'), { recursive: true });
    const vars = { HOME: home };
    const files = Array.from({ length: 300 }, (_, i) => `src/part${i}/index.js`);
    for (const command of [`npx prettier --write ${files.join(' ')}`, `git add ${files.join(' ')}`]) assert.ok(!denied({ tool_name: 'Bash', tool_input: { command } }, vars), command.slice(0, 60));
    // control: a profile's file among them is still refused
    assert.ok(denied({ tool_name: 'Bash', tool_input: { command: `git add ${files.slice(0, 10).join(' ')} ~/.obysphere/alice/profile.json` } }, vars), 'control');
  });
});
// a file sealed as rep.mjs seals one (AES-256-GCM, its key in the message): { bytes, key }
function sealFile(text) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const bytes = Buffer.concat([c.update(text), c.final()]);
  return { bytes, key: { key: b64(key), iv: b64(iv), tag: b64(c.getAuthTag()), sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
}


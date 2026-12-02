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
});
// a file sealed as rep.mjs seals one (AES-256-GCM, its key in the message): { bytes, key }
function sealFile(text) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const bytes = Buffer.concat([c.update(text), c.final()]);
  return { bytes, key: { key: b64(key), iv: b64(iv), tag: b64(c.getAuthTag()), sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
}


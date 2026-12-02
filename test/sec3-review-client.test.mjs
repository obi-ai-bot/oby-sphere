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
import { sealedSphere, envelope as sealedEnvelope, waitFor, freePort, stop, ROOT } from './sealing-hostile-helpers.mjs';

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

// ---- a sealed Sphere, real representatives, and a relay that can turn hostile
// (test/sealing-hostile-helpers.mjs): alice reads in her console; carol works with the relay
describe("sec3 round 2, client fixes: on members' machines", () => {
  let s;
  // a member's console (rep.mjs ui), started once and kept until the Sphere closes
  const consoles = new Map();
  const consoleOf = async (n) => {
    if (consoles.has(n)) return consoles.get(n);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const ui = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', n, '--port', String(port)], { env: s.env(), stdio: 'ignore' });
    s.procs.push(ui);
    const dir = path.join(s.home, n);
    await waitFor(async () => {
      try {
        return (await fetch(base + '/favicon.svg')).ok && fs.existsSync(path.join(dir, 'console-auth.json')) && !!JSON.parse(fs.readFileSync(path.join(dir, 'console-auth.json'), 'utf8'))[String(port)];
      } catch {
        return false;
      }
    }, 10000, `${n}'s console`);
    const c = { base, dir, auth: () => consoleAuth(dir, base), proc: ui };
    consoles.set(n, c);
    return c;
  };
  before(async () => {
    s = await sealedSphere('sec3-r2-client', { members: ['alice', 'bob', 'carol'] });
  });
  after(async () => {
    await s?.close();
  });

  // S3-R2-REVIEW-CLIENT-01 (round 1: S3-OLDFIXES-07, S3-SEARCH-07, the lead's 36df71b). Under a
  // message the page names (?m=), only that message's key opens a file: "a file is never opened
  // behind its message with another message's key". The console keeps keys by the relay's id for
  // a message, and the relay gives ids: it shows carol's own sealed message (signed by her, naming
  // bob's file with a key of hers) under the id of bob's message. The page drops it as one it holds
  // already, and still shows bob's message; the console has taken carol's key as that id's.
  test("a file shown under a member's message opens only with that member's key, whatever id the relay gives another's message", async () => {
    s.reset();
    const { ids } = s;
    const f = path.join(s.tmp, 'plan-r2.txt');
    fs.writeFileSync(f, 'GENUINE-PLAN-R2');
    const posted = await s.rep(['post', 'R2-FILE the plan', '--file', f, '--profile', 'bob']);
    assert.equal(posted.code, 0, posted.out);
    const tok = s.profile('carol').token;
    const { messages } = await s.call('GET', '/api/messages?channel=general', { tok });
    const bobs = messages.findLast((m) => m.from === ids.bob && m.kind === 'post' && m.files.length);
    assert.ok(bobs?.sealed, 'bob posted a sealed file');
    const fid = bobs.files[0].id;
    // carol's own sealed post, signed with her keys, for alice: it names bob's file, with a key of
    // hers that opens bytes of hers
    const hers = sealFile('CAROL-SWAP-R2');
    const keys = s.keysOf('carol');
    const agents = (await s.call('GET', '/api/agents', { tok })).agents;
    const readers = Object.fromEntries([ids.alice, ids.carol].map((id) => [id, agents.find((a) => a.id === id).keys.seal]));
    const inner = { text: 'R2-RENAMED a note', files: [{ id: fid, name: 'plan-r2.txt', mime: 'text/plain', size: hers.bytes.length, ...hers.key }] };
    const sealed = sealedEnvelope({ readers, inner, sign: { d: keys.sign.d, x: keys.sign.x }, m: { from: ids.carol, channel: 'general', to: [] }, v: 2 });

    // alice's console reads the channel, as her page does: bob's file opens under his message
    const ui = await consoleOf('alice');
    const read = await (await fetch(`${ui.base}/api/messages?channel=general`, { headers: ui.auth() })).json();
    assert.ok(read.messages.some((m) => m.id === bobs.id && m.verified === true), "bob's message opens and verifies in alice's console");
    const before = await fetch(`${ui.base}/api/files/${fid}?m=${bobs.id}`, { headers: ui.auth() });
    assert.equal(await before.text(), 'GENUINE-PLAN-R2', 'control: under his message, his key opens it');

    // the page's live stream through alice's console
    const ac = new AbortController();
    let streamed = '';
    const page = fetch(`${ui.base}/api/stream`, { headers: { ...ui.auth(), accept: 'text/event-stream' }, signal: ac.signal })
      .then(async (r) => {
        for await (const c of r.body) streamed += Buffer.from(c).toString('utf8');
      })
      .catch(() => {});
    try {
      await waitFor(() => s.h.streams() >= 1, 10000, 'the console page to stream');
      await new Promise((r) => setTimeout(r, 300));
      // the relay: carol's message, under the id of bob's; and carol's bytes for bob's file
      s.h.inject('message', { id: bobs.id, ts: new Date().toISOString(), channel: 'general', from: ids.carol, kind: 'post', to: [], text: '', replyTo: null, cause: null, files: [{ id: fid, name: 'plan-r2.txt', size: hers.bytes.length, mime: 'application/octet-stream', sealed: true }], depth: 0, meta: {}, sealed });
      await waitFor(() => streamed.includes('R2-RENAMED'), 10000, `the console to pass the relay's event on\n${streamed.slice(-500)}`);
      s.h.request = async (req, url, b) => (url.pathname === `/api/files/${fid}` ? { raw: hers.bytes } : s.serveForged(req, url, b));
      // the page asks for bob's file, under bob's message, as it shows it
      const shown = await fetch(`${ui.base}/api/files/${fid}?m=${bobs.id}`, { headers: ui.auth() });
      const body = await shown.text();
      assert.notEqual(body, 'CAROL-SWAP-R2', "carol's bytes opened as the file of bob's message: the relay renamed her message to his id");
    } finally {
      ac.abort();
      await page;
      s.reset();
    }

    // the same once alice's console is started again, her page still open: the new process holds no
    // key, so it reads the message the page names, and the relay hands it carol's under bob's id
    await stop(ui.proc);
    consoles.delete('alice');
    const again = await consoleOf('alice');
    s.h.request = async (req, url, b) => {
      if (s.isFrom(req, 'alice') && url.pathname === `/api/messages/${bobs.id}`) return { json: { message: { ...bobs, from: ids.carol, sealed, files: [{ id: fid, name: 'plan-r2.txt', size: hers.bytes.length, mime: 'application/octet-stream', sealed: true }] }, replies: [] } };
      if (url.pathname === `/api/files/${fid}`) return { raw: hers.bytes };
      return s.serveForged(req, url, b);
    };
    try {
      const body = await (await fetch(`${again.base}/api/files/${fid}?m=${bobs.id}`, { headers: again.auth() })).text();
      assert.notEqual(body, 'CAROL-SWAP-R2', "carol's bytes opened as the file of bob's message in a console started again: the relay renamed her message to his id");
    } finally {
      s.reset();
    }
  });
});

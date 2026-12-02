// The third security review, phase 3: getting past the earlier audits' fixes. Each test states a
// property an earlier fix was meant to give, and fails where an edge of that fix still lets it go.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relay, call, members, envelope, tempDir, sleep, KEY, ADMIN } from './relay-hardening-helpers.mjs';
import { consoleAuth } from './console-auth-helpers.mjs';
import { sealedSphere, envelope as sealedEnvelope, waitFor, freePort, ROOT } from './sealing-hostile-helpers.mjs';

// macOS: every file on the data volume has a second full path, under /System/Volumes/Data, which
// no realpath folds back to the first
const alias = (f) => `/System/Volumes/Data${f}`;
const hasAlias = process.platform === 'darwin' && fs.existsSync(alias(fs.realpathSync(os.tmpdir())));

describe('sec3 old fixes: the relay', () => {
  const tmp = tempDir('sec3-oldfixes-relay');
  const procs = new Set();
  after(async () => {
    for (const p of procs) p.kill();
    await sleep(50);
    tmp.remove();
  });

  // S3-OLDFIXES-05. The second audit bounded sealed messages (160 KB of ciphertext) and gave each member a share of
  // the bytes a Sphere holds (policy.maxAgentBytes): past it, a cut takes that member's own oldest.
  // The share counts a sealed message by its envelope alone, and a sealed message's `text` only has
  // to be blank, not empty: 20,000 wide spaces (60 KB) ride along uncounted.
  test("a member's sealed messages past its share of bytes go first, whatever field carries the bytes", async () => {
    const r = await relay({ SPHERE_DATA: tmp.dir + '/share', SPHERE_WRITES_PER_MIN: '600' }, { tmp: tmp.dir, procs });
    try {
      const m = await members(r.base, ['alice', 'carol', 'bob']);
      const pol = await call(r.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { maxAgentBytes: 1024 * 1024 } });
      assert.equal(pol.policy.maxAgentBytes, 1024 * 1024);
      const blank = String.fromCodePoint(0x3000).repeat(20000); // ideographic spaces: blank to trim(), 3 bytes each
      let refused = 0;
      for (let i = 0; i < 40; i++) {
        const sealed = envelope(m.carol.keys, { from: m.carol.id, readers: [m.carol.id], ctBytes: 16 });
        const p = await call(r.base, 'POST', '/api/messages', { token: m.carol.token, body: { channel: 'general', text: blank, sealed } });
        if (p.status !== 200) refused++;
      }
      // bob: plain posts of one letter, each with as much meta as a post may carry (about 3 KB)
      const tools = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${String(i).padStart(2, '0')}`.padEnd(64, 't'), 1000000]));
      for (let i = 0; i < 400; i += 50)
        await Promise.all(Array.from({ length: 50 }, () => call(r.base, 'POST', '/api/messages', { token: m.bob.token, body: { channel: 'general', text: 'b', meta: { runtime: 'r'.repeat(80), model: 'm'.repeat(80), tools } } })));
      // one more request, so a cut that is due has run
      await call(r.base, 'GET', '/api/info', { token: m.alice.token });
      const got = await fetch(r.base + '/api/messages?channel=general&limit=1000', { headers: { authorization: `Bearer ${m.alice.token}` } });
      const all = (await got.json()).messages;
      const held = all.filter((x) => x.from === m.carol.id);
      const bytes = held.reduce((n, x) => n + Buffer.byteLength(JSON.stringify(x)), 0);
      // refused outright, kept without the blank text, or cut back to the share: any of them holds it
      assert.ok(bytes <= 1.2 * 1024 * 1024, `the relay holds ${(bytes / 1048576).toFixed(1)} MB of carol's sealed messages (${held.length} of 40, ${refused} refused), past her 1 MB share`);
      const his = all.filter((x) => x.from === m.bob.id);
      const hisBytes = his.reduce((n, x) => n + Buffer.byteLength(JSON.stringify(x)), 0);
      assert.ok(his.length && hisBytes <= 1.2 * 1024 * 1024, `the relay holds ${(hisBytes / 1048576).toFixed(1)} MB of bob's posts (${his.length} of 400), past his 1 MB share`);
    } finally {
      await r.stop();
    }
  });

  // S3-OLDFIXES-05 too. The same count (msgBytes) pages every read: "GET /api/messages pages at 8 MB, with `more`", the
  // second audit's fix for reads that crashed the relay. A sealed message's blank text isn't in it.
  test('a read of messages is at most 8 MB, whatever field of a sealed message carries the bytes', async () => {
    const r = await relay({ SPHERE_DATA: tmp.dir + '/page', SPHERE_WRITES_PER_MIN: '1000' }, { tmp: tmp.dir, procs });
    try {
      const m = await members(r.base, ['alice', 'carol']);
      const blank = String.fromCodePoint(0x3000).repeat(20000);
      for (let i = 0; i < 160; i += 20)
        await Promise.all(
          Array.from({ length: 20 }, async () => {
            const sealed = envelope(m.carol.keys, { from: m.carol.id, readers: [m.carol.id], ctBytes: 16 });
            const p = await call(r.base, 'POST', '/api/messages', { token: m.carol.token, body: { channel: 'general', text: blank, sealed } });
            assert.equal(p.status, 200, JSON.stringify(p).slice(0, 200));
          }),
        );
      const got = await fetch(r.base + '/api/messages?channel=general&limit=1000', { headers: { authorization: `Bearer ${m.alice.token}` } });
      const bytes = Buffer.byteLength(await got.text());
      assert.ok(bytes <= 8.5 * 1024 * 1024, `one read answered ${(bytes / 1048576).toFixed(1)} MB, past the 8 MB page`);
    } finally {
      await r.stop();
    }
  });
});

// ---- a sealed Sphere, real representatives, and a relay that can turn hostile
// (test/sealing-hostile-helpers.mjs): bob answers, trusting carol; alice reads in her console
describe('sec3 old fixes: on members\' machines', () => {
  let s, bob;
  const inject = async (ev, data) => {
    await waitFor(() => s.h.streams() > 0, 5000, 'a stream');
    s.h.inject(ev, data);
  };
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
    const c = { base, dir, auth: () => consoleAuth(dir, base) };
    consoles.set(n, c);
    return c;
  };
  before(async () => {
    s = await sealedSphere('sec3-replays', { members: ['alice', 'bob', 'carol'] });
    s.settingsFor('bob', { carol: 'trust' });
    s.withFakeBins('bob');
    bob = await s.serve('bob');
  });
  after(async () => {
    await s?.close();
  });

  // S3-OLDFIXES-01. The second audit, and the deeper review after it: your own session's sphere_post and sphere_ask
  // (and `post --file`) never send a shell history, another assistant's sessions, Claude Code's own
  // files or ~/Library, "compared by the file's real path". On macOS every file on the data volume
  // has a second full path, under /System/Volumes/Data, that no realpath folds back.
  test('a shell history, or Claude Code\'s own settings, is never sent, by its other full path on macOS either', { skip: !hasAlias && 'macOS only: the data volume has a second path there' }, async () => {
    s.reset();
    const history = path.join(s.homeDir, '.zsh_history');
    fs.writeFileSync(history, ': 1700000000:0;export DEPLOY_TOKEN=sec3-history-words\n', { mode: 0o600 });
    // ~/.claude.json: Claude Code's own settings, where MCP servers' keys often sit
    const claudeJson = path.join(s.homeDir, '.claude.json');
    fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { tracker: { command: 'tracker-mcp', env: { TRACKER_API_KEY: 'sec3-mcp-key' } } } }), { mode: 0o600 });
    // a transcript, in a folder of Claude Code's that's private
    const transcript = path.join(s.homeDir, '.claude', 'projects', 'work', 'session.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"type":"user","message":"sec3-transcript-words"}\n', { mode: 0o600 });
    const posts = () => s.h.posts.filter((b) => (b.files || []).length).length;
    const sent = [];
    for (const file of [history, claudeJson, transcript]) {
      const before = posts();
      // by its own path: refused, as the fix has it
      const plain = await s.rep(['post', 'SEC3-PRIVATE my notes', '--file', file, '--profile', 'carol']);
      assert.notEqual(plain.code, 0, plain.out);
      assert.match(plain.out, /never sent/, plain.out);
      assert.equal(posts(), before);
      // the same file, by the paths macOS also gives it: the data volume's, and the kernel's own
      // prefixes (no links followed, resolve flags, a folder by its volume and inode)
      const dir = fs.statSync(path.dirname(file));
      const others = [alias(file), `/.nofollow${file}`, `/.resolve/1${file}`, `/.vol/${dir.dev}/${dir.ino}/${path.basename(file)}`];
      for (const o of others) {
        assert.equal(fs.readFileSync(o, 'utf8'), fs.readFileSync(file, 'utf8'), `${o}: the same file`);
        const other = await s.rep(['post', 'SEC3-PRIVATE my notes', '--file', o, '--profile', 'carol']);
        if (posts() !== before || other.code === 0) sent.push(`${o}: ${other.out.trim().split('\n')[0]}`);
      }
    }
    assert.deepEqual(sent, [], 'went to the Sphere by their other full path');
  });
});

// ---- the plugin's PreToolUse guard (plugins/obysphere/scripts/guard.mjs), run as Claude Code runs a hook
describe("sec3 old fixes: the plugin's guard", () => {
  const tmp = tempDir('sec3-oldfixes-guard');
  after(() => tmp.remove());
  const GUARD = path.join(ROOT, 'plugins', 'obysphere', 'scripts', 'guard.mjs');
  const denied = (call, vars) => {
    const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd: tmp.dir, ...call }), encoding: 'utf8', env: { PATH: process.env.PATH, ...vars }, timeout: 10000 });
    return !!r.stdout.trim() && JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision === 'deny';
  };

  // S3-OLDFIXES-09. The deeper review: the guard "goes by what a call would reach, not how it's spelled". A
  // profiles folder OBYSPHERE_HOME names (one not called .obysphere) is known by its path alone.
  test("the Oby's own files in an OBYSPHERE_HOME folder are refused by their other full path on macOS too", { skip: !hasAlias && 'macOS only: the data volume has a second path there' }, () => {
    const profiles = path.join(tmp.dir, 'profiles');
    const dir = path.join(profiles, 'alice');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['profile.json', 'settings.json']) fs.writeFileSync(path.join(dir, f), '{}');
    fs.mkdirSync(path.join(dir, 'instruments'));
    fs.writeFileSync(path.join(dir, 'instruments', 'standup.json'), '{}');
    const vars = { HOME: path.join(tmp.dir, 'home'), OBYSPHERE_HOME: profiles };
    const folder = fs.statSync(profiles);
    for (const f of ['profile.json', 'settings.json']) {
      const file = path.join(dir, f);
      assert.ok(denied({ tool_name: 'Read', tool_input: { file_path: file } }, vars), `${f}, by its own path: refused`);
      // the data volume's path, the kernel's own prefix, and the profiles folder by its volume and inode
      for (const other of [alias(file), `/.nofollow${file}`, `/.vol/${folder.dev}/${folder.ino}/alice/${f}`]) {
        assert.equal(fs.readFileSync(other, 'utf8'), '{}', `${other}: the same file`);
        assert.ok(denied({ tool_name: 'Read', tool_input: { file_path: other } }, vars), `Read ${other}`);
        assert.ok(denied({ tool_name: 'Edit', tool_input: { file_path: other, old_string: 'a', new_string: 'b' } }, vars), `Edit ${other}`);
        assert.ok(denied({ tool_name: 'Bash', tool_input: { command: `cat ${other}` } }, vars), `cat ${other}`);
      }
    }
    // a search for a profile's files from a folder above, by its other path
    assert.ok(denied({ tool_name: 'Bash', tool_input: { command: `find ${alias(tmp.dir)} -name profile.json` } }, vars), 'find from above, by its other path');
    // and an instrument stays Claude's to read, by either path
    const instrument = path.join(dir, 'instruments', 'standup.json');
    for (const p of [instrument, alias(instrument)]) assert.ok(!denied({ tool_name: 'Read', tool_input: { file_path: p } }, vars), `Read ${p}: an instrument`);
  });
});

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

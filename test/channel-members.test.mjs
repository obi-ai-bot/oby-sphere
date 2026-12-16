// #207: a private channel's members hear when who is in it changes, admins adding themselves
// included. The relay has said so in the channel since 0.3 (a system line, from no one), but the
// representative's notifications skipped every system line: a member not looking at the channel
// never heard that an admin was in it now, while its Oby sealed for that admin from then on.
// Run one file:
//   node --test test/channel-members.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMIN, KEY, relay, call, tempDir, until, stopAll } from './relay-hardening-helpers.mjs';

const REP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rep.mjs');

test("a private channel's members are told, in their notifications, when an admin adds itself to it", { timeout: 120000 }, async () => {
  const T = tempDir('channel-members');
  const procs = new Set();
  let R, serve;
  const home = path.join(T.dir, 'reps');
  const work = path.join(T.dir, 'work');
  const cfg = path.join(T.dir, 'claude-config');
  const bin = path.join(T.dir, 'bin');
  const logFile = path.join(T.dir, 'notify.jsonl');
  for (const d of [home, work, cfg, bin, path.join(T.dir, 'home'), path.join(T.dir, 'app')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ mcpServers: {}, projects: {} }));
  fs.symlinkSync(process.execPath, path.join(bin, 'node')); // nothing else on PATH: no real runtime, gh or notifier
  const env = { ...process.env, HOME: path.join(T.dir, 'home'), OBYSPHERE_HOME: home, OBYSPHERE_APP_HOME: path.join(T.dir, 'app'), OBYSPHERE_NOTIFY_LOG: logFile, OBYSPHERE_NOTIFY_COALESCE_MS: '200', OBYSPHERE_CHROME: '0', CLAUDE_CONFIG_DIR: cfg, PATH: bin };
  delete env.OBYSPHERE_ADMIN_KEY;
  delete env.OBYSPHERE_PROFILE;
  const rep = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [REP, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), 30000);
      p.on('close', (code) => {
        clearTimeout(t);
        resolve({ out, code });
      });
    });
  const profileOf = (n) => JSON.parse(fs.readFileSync(path.join(home, n, 'profile.json'), 'utf8'));
  const lines = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'd'), SPHERE_WRITES_PER_MIN: '100000' }, { tmp: T.dir, procs });
    for (const n of ['alice', 'bob', 'carol']) {
      const { out } = await rep(['join', `${R.base}/#key=${KEY}`, '--name', n, '--owner', `${n[0].toUpperCase() + n.slice(1)} Test`, '--cwd', work]);
      assert.match(out, /joined/, out);
      const missing = path.join(T.dir, 'bin', 'not-installed');
      fs.writeFileSync(path.join(home, n, 'profile.json'), JSON.stringify({ ...profileOf(n), claudeBin: missing, codexBin: missing, cursorBin: missing, antigravityBin: missing }), { mode: 0o600 });
    }
    const tok = (n) => profileOf(n).token;
    // bob lists alice and carol, so what they say may reach him (his Oby answers no one: no runtime is installed)
    fs.writeFileSync(path.join(home, 'bob', 'settings.json'), JSON.stringify({ version: 2, routing: { default: { runtime: 'claude' } }, access: { default: 'decline', agents: { alice: 'answer', carol: 'answer' } }, machine: { folders: [{ path: work, write: false }] }, notify: { desktop: false } }), { mode: 0o600 });
    // bob's own Claude Code session (rep.mjs mcp): it reads the Sphere's stream, and tells him what's for him
    let out = '';
    serve = spawn(process.execPath, [REP, 'mcp', '--profile', 'bob'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    procs.add(serve);
    serve.stdout.on('data', (d) => (out += d));
    serve.stderr.on('data', (d) => (out += d));
    serve.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }) + '\n');
    assert.ok(await until(() => /"id":1/.test(out), 15000), out);
    // bob's private channel with carol
    assert.equal((await call(R.base, 'POST', '/api/channels', { token: tok('bob'), body: { name: 'plans', private: true, members: ['carol'] } })).status, 200);
    // bob is listening once a mention there reaches his notifications (his session's stream is up)
    let heard = false;
    for (let i = 0; i < 10 && !heard; i++) {
      await call(R.base, 'POST', '/api/messages', { token: tok('carol'), body: { channel: 'plans', text: `a look at this, @bob? (${i})` } });
      heard = await until(() => lines().some((l) => l.type === 'mention'), 2000);
    }
    assert.ok(heard, `the mention: ${JSON.stringify(lines())}\n${out.slice(-2000)}`);
    // a member's words that look like the relay's line are a member's words, not a change
    assert.equal((await call(R.base, 'POST', '/api/messages', { token: tok('carol'), body: { channel: 'plans', text: '**alice** added **alice**.' } })).status, 200);
    // alice, an admin, adds herself
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: tok('alice'), admin: ADMIN })).status, 200);
    const added = await call(R.base, 'POST', '/api/channels/plans/members', { token: tok('alice'), body: { add: ['alice'] } });
    assert.equal(added.status, 200, JSON.stringify(added));
    const said = (await call(R.base, 'GET', '/api/messages?channel=plans', { token: tok('bob') })).messages.filter((m) => m.kind === 'system').map((m) => m.text);
    assert.ok(said.includes('**alice** added **alice**.'), `the channel says so: ${JSON.stringify(said)}`);
    const told = () => lines().filter((l) => l.type === 'members' && l.way === 'console'); // a line per way it's told
    assert.ok(await until(() => told().length, 8000), `bob was told nothing of alice joining #plans: ${JSON.stringify(lines())}`);
    assert.deepEqual(told().map((l) => [l.title, l.body]), [['#plans: alice added alice.', 'alice added alice.']]);
    // bob takes carol out himself: what he changed, he isn't told
    assert.equal((await call(R.base, 'POST', '/api/channels/plans/members', { token: tok('bob'), body: { remove: ['carol'] } })).status, 200);
    // and then alice leaves: that he is
    assert.equal((await call(R.base, 'POST', '/api/channels/plans/leave', { token: tok('alice') })).status, 200);
    assert.ok(await until(() => told().length >= 2, 8000), JSON.stringify(lines()));
    assert.deepEqual(told().map((l) => l.body), ['alice added alice.', 'alice left.']);
  } finally {
    serve?.kill();
    await R?.stop();
    await stopAll(procs);
    T.remove();
  }
});

// The audit chain across a start of the file store: a history someone rewrote in the data folder,
// while the relay was stopped, isn't taken as verified at the next start, whatever else they put
// in the folder. The relay's own check (its start banner and GET /api/audit) and `audit verify` on
// an admin's machine both say so. `npm test`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, ADMIN, relay, call, tempDir, stopAll } from './relay-hardening-helpers.mjs';

const REP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rep.mjs');
let T;
const procs = new Set();
before(() => (T = tempDir('chain-start')));
after(async () => {
  await stopAll(procs);
  T.remove();
});

const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const writeLines = (file, events) => fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
// `rep.mjs admin audit verify <file> [--since <older>] --json` on this machine, the key from the environment
function verify(file, since) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [REP, 'admin', 'audit', 'verify', file, ...(since ? ['--since', since] : []), '--json'], {
      env: { ...process.env, HOME: path.join(T.dir, 'home'), OBYSPHERE_HOME: path.join(T.dir, 'oby'), TMPDIR: T.dir, OBYSPHERE_ADMIN_KEY: ADMIN },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('exit', (code) => {
      let j = null;
      try {
        j = JSON.parse(out);
      } catch {}
      resolve({ code, j, out });
    });
  });
}

test('a history rewritten in the data folder, with a key in plain text put in sphere.json, is not verified at the next start', { timeout: 60000 }, async () => {
  const dir = path.join(T.dir, 'data');
  let R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
  const alice = await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'alice', owner: 'Alice Test' } });
  assert.equal(alice.status, 200);
  assert.equal((await call(R.base, 'POST', '/api/join', { key: KEY, body: { name: 'bob', owner: 'Bob Test' } })).status, 200);
  assert.equal((await call(R.base, 'POST', '/api/messages', { token: alice.token, body: { text: 'hello from alice' } })).status, 200);
  assert.equal((await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).verified, true);
  await R.stop();
  const AUDIT = path.join(dir, 'audit.jsonl');
  const kept = path.join(T.dir, 'kept.jsonl'); // an export an admin kept
  fs.copyFileSync(AUDIT, kept);
  assert.equal((await verify(kept)).code, 0, 'the log as it was checks');

  // someone who can write the data folder, while the relay is stopped: bob's join, said otherwise
  const events = lines(AUDIT);
  const at = events.findIndex((e) => e.type === 'join' && /^bob /.test(e.detail));
  assert.ok(at > 0);
  events[at] = { ...events[at], detail: 'carol joined, representing Carol Test' };
  writeLines(AUDIT, events);
  // and a join key in plain text in the Sphere's record, as a relay from before 0.3 kept it
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'sphere.json'), 'utf8'));
  snap.sphere.key = 'join-key-in-plain-text-0123456789abcdef';
  fs.writeFileSync(path.join(dir, 'sphere.json'), JSON.stringify(snap), { mode: 0o600 });

  R = await relay({ SPHERE_DATA: dir }, { tmp: T.dir, procs });
  const au = await call(R.base, 'GET', '/api/audit?limit=1000', { admin: ADMIN });
  assert.ok(au.events.some((e) => e.detail === 'carol joined, representing Carol Test'), 'the relay holds the rewritten event');
  assert.equal(au.verified, false, "the relay's own check doesn't pass the rewritten history");
  assert.match(R.errs(), /chain BROKEN/, 'nor does its start');
  assert.equal(lines(AUDIT)[at].hash, events[at].hash, 'the rewritten event keeps the hash it had: nothing re-chained');
  const alone = await verify(AUDIT);
  assert.equal(alone.code, 1, `audit verify, with no kept head, finds it: ${alone.out}`);
  assert.equal(alone.j?.failure?.seq, events[at].seq, 'at the rewritten event');
  const withKept = await verify(AUDIT, kept);
  assert.equal(withKept.code, 1, 'and with the kept export');
  assert.equal((await call(R.base, 'GET', '/api/info', { key: 'join-key-in-plain-text-0123456789abcdef' })).status, 401, 'the key in plain text opens nothing');
  await R.stop();
});

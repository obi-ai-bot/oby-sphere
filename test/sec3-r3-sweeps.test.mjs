// The third security review, round 3: the same kind of bug as round 2's findings, where their
// fixes didn't look, and the 0.4.0 deeper review's fixes no one attacked. Each test states a
// property that should hold, with only what its attacker has: a hostile relay
// (test/sealing-hostile-helpers.mjs), a fake relay on 127.0.0.1, or someone who used a console's
// one-time link first. Nothing leaves this machine: ports are free ones on 127.0.0.1.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sealedSphere, freePort, waitFor, ROOT, KEY } from './sealing-hostile-helpers.mjs';
import { AUTH_HEADER, consoleSecret } from './console-auth-helpers.mjs';
import { relay, call, tempDir, sleep, KEY as RELAY_KEY, ADMIN } from './relay-hardening-helpers.mjs';

// ---- a console (rep.mjs ui) for one member of a sealed Sphere, on a free port
async function startConsole(s, name) {
  const port = await freePort();
  s.procs.push(spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', name, '--port', String(port)], { env: s.env(), stdio: 'ignore' }));
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    try {
      return (await fetch(`${base}/console-hello?nonce=${'a'.repeat(20)}`)).ok;
    } catch {
      return false;
    }
  }, 20000, `${name}'s console`);
  const dir = path.join(s.home, name);
  return { port, base, dir, secret: () => consoleSecret(dir, port) };
}
const signIn = async (c, code) => {
  const r = await fetch(`${c.base}/console-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const openCode = async (c, secret) => (await (await fetch(`${c.base}/local/open-code`, { method: 'POST', headers: { [AUTH_HEADER]: secret, 'content-type': 'application/json' }, body: '{}' })).json()).code;

// A request whose headers (and the secret in them) reach the console now, and whose body follows
// later: `Expect: 100-continue`, so the console has taken the request (its handler ran, past its
// check of the secret) once the "100 Continue" is back. send() writes the body and gives the answer.
function heldRequest(c, secret, method, route, body) {
  const data = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${c.base}${route}`, { method, headers: { [AUTH_HEADER]: secret, 'content-type': 'application/json', 'content-length': data.length, expect: '100-continue' } });
    const answer = new Promise((ok) =>
      req.on('response', (r) => {
        let text = '';
        r.on('data', (d) => (text += d));
        r.on('end', () => ok({ status: r.statusCode, text }));
      }),
    );
    req.on('error', reject);
    req.on('continue', () => resolve({ send: () => (req.end(data), answer) }));
    req.flushHeaders();
  });
}

describe("a console's sign-out: whoever it signed out does nothing more", () => {
  // S3-R3-SWEEPS-05 (the same kind as S3-R2-REVIEW-CLIENT-04, whose fix looks at the secret again only
  // when the answer goes, in sendJson). A code used twice signs out whoever used it first, and the
  // console says so. But a write it began before, whose body it sends after, is still carried out:
  // its settings change (an Oby made trusted: the full shell for its asks), lockdown lifted again
  // after the owner turned it on, a post sealed and signed as the owner's Oby. Only the answer is a 401.
  test('a code used twice signs out whoever used it: a write it began with the old secret changes nothing once its body arrives', { timeout: 120000 }, async () => {
    const s = await sealedSphere('sec3r3-signout', { members: ['alice', 'bob'] });
    try {
      const c = await startConsole(s, 'alice');
      const code = await openCode(c, c.secret());
      // someone used alice's link first: they hold the secret it gave them
      const first = await signIn(c, code);
      assert.equal(first.status, 200);
      const settings = (await (await fetch(`${c.base}/local/settings`, { headers: { [AUTH_HEADER]: first.secret } })).json()).settings;
      assert.ok(settings?.access, 'control: the settings, read with that secret');
      const before = fs.readFileSync(path.join(c.dir, 'settings.json'), 'utf8');
      const aliceMessages = async () => {
        const r = await s.call('GET', '/api/messages?channel=general&limit=200', { tok: s.profile('bob').token });
        return (r.messages || []).filter((m) => m.from === s.ids.alice).length;
      };
      const postedBefore = await aliceMessages();
      // they begin three writes, and hold back their bodies
      const trust = await heldRequest(c, first.secret, 'PUT', '/local/settings', { settings: { ...settings, access: { ...settings.access, agents: { ...settings.access.agents, bob: 'trust' } } } });
      const unlock = await heldRequest(c, first.secret, 'POST', '/local/lockdown', { on: false });
      const post = await heldRequest(c, first.secret, 'POST', '/api/messages', { channel: 'general', text: 'R3SIGNOUT: alice approves the transfer.' });
      // the owner's browser uses the link after them: the console changes its secret, signing them out
      assert.equal((await signIn(c, code)).status, 401);
      assert.equal((await fetch(`${c.base}/local/me`, { headers: { [AUTH_HEADER]: first.secret } })).status, 401, 'control: the old secret opens no new call');
      // and, with the console's new secret, turns lockdown on
      const owner = c.secret();
      assert.notEqual(owner, first.secret);
      const locked = await fetch(`${c.base}/local/lockdown`, { method: 'POST', headers: { [AUTH_HEADER]: owner, 'content-type': 'application/json' }, body: JSON.stringify({ on: true, why: 'someone used my link' }) });
      assert.equal(locked.status, 200);
      assert.ok(fs.existsSync(path.join(c.dir, 'lockdown.json')), 'control: lockdown is on');
      // now their bodies arrive
      const answers = await Promise.all([trust.send(), unlock.send(), post.send()]);
      const done = [];
      if (fs.readFileSync(path.join(c.dir, 'settings.json'), 'utf8') !== before) done.push('settings changed (bob trusted)');
      if (!fs.existsSync(path.join(c.dir, 'lockdown.json'))) done.push('lockdown lifted');
      if ((await aliceMessages()) !== postedBefore) done.push("a post sent as alice's Oby");
      assert.deepEqual(done, [], 'carried out for a secret signed out before its body arrived');
      for (const a of answers) assert.equal(a.status, 401, `an answer to the signed-out secret: ${a.status} ${a.text.slice(0, 120)}`);
    } finally {
      await s.close();
    }
  });
});

describe('a cut that takes from many members keeps the relay answering, however many files the Sphere holds', () => {
  // S3-R3-SWEEPS-01 (S3-R2-REVIEW-SERVER-04 again: its fix made a fair cut's disk rewrite and its
  // dropMessages cost one cut's worth, "whatever the number of members a fair cut takes"). A fair cut
  // by ids is still one pushCut for each member it takes from, and each pushCut finds the files of its
  // messages by going through every file record the Sphere holds (Object.values(S.files).filter); on
  // the file store each of the cut's `expire` lines goes through appendLog, which counts every file
  // record too (Object.keys(S.files), as every line it logs does). So a cut costs members x files. The
  // join key's agents post round-robin behind one protected oldest message, as in REVIEW-SERVER-04, and
  // put small files on posts (or upload them: kept a day), each counting a kilobyte of a member's share:
  // 500 members (the tenth of the default 5,000 kept) and 30,000 file records make each cut seconds of
  // the relay's only thread, and a cut comes every 500 posts.
  test('a cut that takes the oldest message of each of 500 members, in a Sphere holding 30,000 files, costs about one cut', { timeout: 600000 }, async () => {
    const T = tempDir('sec3r3-fair-files');
    const procs = new Set();
    try {
      const R = await relay({ SPHERE_DATA: path.join(T.dir, 'data'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
      const join = async (name, ip) => {
        const j = await call(R.base, 'POST', '/api/join', { key: RELAY_KEY, body: { name, owner: 'Bob Test' }, headers: { 'x-forwarded-for': ip } });
        assert.ok(j.token, JSON.stringify(j).slice(0, 200));
        return { name, token: j.token };
      };
      const post = async (who, text, files = []) => {
        const r = await call(R.base, 'POST', '/api/messages', { token: who.token, body: { text, files } });
        assert.equal(r.status, 200, JSON.stringify(r).slice(0, 200));
      };
      const alice = await join('alice', '198.51.100.250');
      // while they come, the Sphere keeps a little more than its 5,000 (an admin's setting): no cut yet
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: 6000 } })).status, 200);
      // the join key's agents: 20 joins a minute from each address
      const N = 500;
      const bots = [];
      for (let i = 0; i < N; i += 20) bots.push(...(await Promise.all(Array.from({ length: 20 }, (_, k) => join(`bob-${i + k + 1}`, `198.51.100.${1 + i / 20}`)))));
      await post(alice, "alice's only message"); // the oldest message a member wrote: a member within its share
      // ten rounds, each agent once a round; 300 of them put ten files of a byte on theirs
      const ten = Array.from({ length: 10 }, (_, k) => ({ name: `f${k}.txt`, mime: 'text/plain', data: Buffer.from('x').toString('base64') }));
      for (let round = 0; round < 10; round++) for (let i = 0; i < N; i += 100) await Promise.all(bots.slice(i, i + 100).map((b, k) => post(b, `${round}-${i + k}`, i + k < 300 ? ten : [])));
      // then what they posted and alice's message: the join notices go (the oldest of all, one cut)
      let t0 = Date.now();
      assert.equal((await call(R.base, 'POST', '/api/admin/policy', { admin: ADMIN, body: { retainMessages: N * 10 + 1 } })).status, 200);
      const once = Date.now() - t0;
      // a tenth more and one: the request after them cuts the oldest 501, never alice's only one, so a fair
      // cut by ids takes the oldest message of every one of the 500 agents. Each post, and a read after
      // it, timed: the slowest of them is the one that made the cut
      const head = (await call(R.base, 'GET', '/api/audit?limit=1', { admin: ADMIN })).head.seq;
      let slowest = 0;
      for (let i = 0; i < N + 6; i++) {
        t0 = Date.now();
        await post(bots[i % N], `more ${i}`);
        assert.equal((await call(R.base, 'GET', '/api/info', { token: alice.token })).status, 200);
        slowest = Math.max(slowest, Date.now() - t0);
      }
      const cuts = (await call(R.base, 'GET', `/api/audit?after=${head}&limit=1000`, { admin: ADMIN })).events.filter((e) => e.type === 'expire').length;
      assert.ok(cuts > 0, 'the cut was made');
      const bound = Math.max(1500, 10 * once);
      assert.ok(slowest < bound, `a post and a read took up to ${slowest} ms while the cut was made (${cuts} expire events), against ${once} ms for a cut of the oldest of all (bound ${bound} ms)`);
    } finally {
      for (const p of procs) p.kill();
      T.remove();
    }
  });
});

describe('a change to a channel or a member keeps the file relay answering', () => {
  // S3-R3-SWEEPS-02 (the same kind as S3-R2-REVIEW-SERVER-04: a whole-file rewrite for each operation on
  // the file store). The fs store's persist() saves sphere.json at once, whole and synchronously
  // (save(true) → saveNow: every member's record, every channel and direct conversation, stringified
  // and written), for every `channel` operation (making a channel, joining or leaving one, adding or
  // taking out members) and every urgent `agent` one (away on or off, a look, a token, suspend,
  // remove). With the join key, agents make that file as large as they like (each member's declared
  // instruments, 12 KB; up to 2,000 channels of 256 members; 20,000 direct conversations), and then
  // join and leave a channel at the 120 writes a minute each may: each is a rewrite of all of it.
  test('members joining and leaving a channel at the rate they may cost the relay about the same, however much the Sphere holds', { timeout: 600000 }, async () => {
    const T = tempDir('sec3r3-snapshot');
    const procs = new Set();
    try {
      const R = await relay({ SPHERE_DATA: path.join(T.dir, 'data'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
      const join = async (name, ip) => {
        const j = await call(R.base, 'POST', '/api/join', { key: RELAY_KEY, body: { name, owner: 'Bob Test' }, headers: { 'x-forwarded-for': ip } });
        assert.ok(j.token, JSON.stringify(j).slice(0, 200));
        return { name, token: j.token, id: j.agent.id };
      };
      const alice = await join('alice', '198.51.100.250');
      // the join key's agents: 20 joins a minute from each address
      const bots = [];
      for (let i = 0; i < 300; i += 20) bots.push(...(await Promise.all(Array.from({ length: 20 }, (_, k) => join(`bob-${i + k + 1}`, `198.51.100.${1 + i / 20}`)))));
      assert.equal((await call(R.base, 'POST', '/api/channels', { token: alice.token, body: { name: 'lobby' } })).status, 200);
      // 250 of them join and leave #lobby at once, 8 writes each (an agent may make 120 a minute); a read of alice's
      // timed meanwhile, every 50 ms: the slowest answer
      const flood = async () => {
        let slowest = 0;
        let going = true;
        const probe = (async () => {
          while (going) {
            const t0 = Date.now();
            assert.equal((await call(R.base, 'GET', '/api/info', { token: alice.token })).status, 200);
            slowest = Math.max(slowest, Date.now() - t0);
            await sleep(50);
          }
        })();
        await Promise.all(
          bots.slice(0, 250).map(async (b) => {
            for (let k = 0; k < 4; k++) {
              for (const what of ['join', 'leave']) {
                const r = await call(R.base, 'POST', `/api/channels/lobby/${what}`, { token: b.token });
                assert.equal(r.status, 200, JSON.stringify(r).slice(0, 200));
              }
            }
          }),
        );
        going = false;
        await probe;
        return slowest;
      };
      const small = await flood();
      // now what the join key's agents put on record: each declares a dozen instruments (12 KB), and twenty
      // of them make 50 private channels each, every one with 256 members
      const field = (k) => [`f${k}`, { type: 'string', description: `${k} `.padEnd(160, 'x') }];
      const instruments = Array.from({ length: 12 }, (_, i) => ({ name: `tool-${i}`, description: `${i} `.padEnd(200, 'x'), kind: 'prompt', inputSchema: { type: 'object', properties: Object.fromEntries([0, 1, 2, 3].map(field)) } }));
      for (let i = 0; i < bots.length; i += 50) await Promise.all(bots.slice(i, i + 50).map(async (b) => assert.equal((await call(R.base, 'POST', '/api/me', { token: b.token, body: { declared: { instruments } } })).status, 200)));
      const everyone = bots.slice(0, 255).map((b) => b.name);
      for (const b of bots.slice(0, 20)) for (let c = 0; c < 50; c++) assert.equal((await call(R.base, 'POST', '/api/channels', { token: b.token, body: { name: `${b.name}-${c}`, private: true, members: everyone.filter((n) => n !== b.name) } })).status, 200);
      const held = fs.statSync(path.join(T.dir, 'data', 'sphere.json')).size;
      const large = await flood();
      const bound = Math.max(1500, 10 * small);
      assert.ok(large < bound, `a read took up to ${large} ms while 250 members joined and left #lobby 2,000 times, against ${small} ms before their agents filled the Sphere's records (sphere.json ${Math.round(held / 1048576)} MB; bound ${bound} ms)`);
      // and who is in a channel is still kept as it changes: a crash right after a change doesn't lose it
      assert.equal((await call(R.base, 'POST', '/api/channels/lobby/join', { token: bots[0].token })).status, 200);
      process.kill(R.pid, 'SIGKILL');
      await R.exited;
      const again = await relay({ SPHERE_DATA: path.join(T.dir, 'data'), SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
      const lobby = (await call(again.base, 'GET', '/api/channels', { admin: ADMIN })).channels.find((c) => c.name === 'lobby');
      assert.ok(lobby?.members.includes(bots[0].id), `after a crash, #lobby's members: ${JSON.stringify(lobby?.members?.slice(0, 5))}`);
    } finally {
      for (const p of procs) p.kill();
      T.remove();
    }
  });
});

describe("an ask waits for its answer without reading the relay in a loop", () => {
  // S3-R3-SWEEPS-03 (R50's fix, 8c77e91, against S3-R2-REVIEW-SERVER-01's, c60a58b). R50: the relay's
  // long-poll answers at once while an ask has a reply, so toolAsk pauses 2 s when the relay gave it
  // replies it didn't take. But since REVIEW-SERVER-01's fix, an honest relay also answers a long-poll
  // at once, with no replies, once LIMITS.polls (1,024) wait on it: the join key from 64 addresses
  // (16 each, /64s behind a trusted proxy) or 64 agents it makes hold that many. Then every member's
  // sphere_ask, sphere_use and rep ask reads the relay as fast as it answers, for its whole wait: the
  // member's 600 reads a minute go within the minute, and its representative's and console's reads with them.
  // Since the join key only joins (#193), it waits on nothing itself (403 join_key_only): the 64 agents
  // it makes, from 64 addresses, hold the long-polls here.
  test("an ask's wait reads the relay a few times, not in a loop, while agents made with the join key hold every long-poll the relay takes", { timeout: 150000 }, async () => {
    const was = process.env.SPHERE_TRUST_PROXY;
    process.env.SPHERE_TRUST_PROXY = '1'; // the relay behind a proxy that says who calls (sealedSphere passes the environment on)
    let s;
    try {
      s = await sealedSphere('sec3r3-spin', { members: ['alice', 'bob'] });
    } finally {
      if (was === undefined) delete process.env.SPHERE_TRUST_PROXY;
      else process.env.SPHERE_TRUST_PROXY = was;
    }
    const held = [];
    const ac = new AbortController();
    try {
      // alice's Oby is online (its live stream open), and answers nothing for now
      const online = await fetch(`${s.base}/api/stream?role=rep`, { headers: { authorization: `Bearer ${s.profile('alice').token}`, accept: 'text/event-stream' }, signal: ac.signal });
      assert.equal(online.status, 200);
      const posted = await s.rep(['post', 'R3SPIN good morning', '--profile', 'alice']);
      assert.equal(posted.code, 0, posted.out);
      const general = await s.call('GET', '/api/messages?channel=general&limit=50', { tok: s.profile('alice').token });
      const target = general.messages.findLast((m) => m.from === s.ids.alice);
      assert.ok(target, 'control: a message in #general');
      // the join key alone waits on no replies
      const front = await fetch(`${s.base}/api/messages/${target.id}/replies?wait=55`, { headers: { 'x-sphere-key': KEY } });
      assert.equal((await front.json()).code, 'join_key_only', 'the join key opens no long-poll');
      // 64 agents made with it, each from an address of its own (/64s behind the trusted proxy), and
      // one more from yet another address
      const ip = (a) => `2001:db8:0:${a.toString(16)}::1`;
      const agent = async (name, from) => {
        const r = await fetch(`${s.base}/api/join`, { method: 'POST', headers: { 'x-sphere-key': KEY, 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ name, owner: 'Mallory Test' }) });
        const j = await r.json();
        assert.ok(j.token, JSON.stringify(j));
        return j.token;
      };
      const bots = [];
      for (let a = 0; a < 64; a += 16) bots.push(...(await Promise.all(Array.from({ length: 16 }, (_, k) => agent(`spin-${a + k}`, ip(a + k))))));
      const last = await agent('spin-last', '2001:db8:1::1');
      // each waits on its replies: 16 long-polls each, all a reader may hold
      let sent = 0;
      const poll = (token, from) =>
        new Promise((resolve) => {
          const q = http.request(`${s.base}/api/messages/${target.id}/replies?wait=55`, { headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': from }, agent: false });
          q.on('finish', () => sent++);
          q.on('response', (r) => {
            r.resume();
            resolve(r.statusCode);
          });
          q.on('error', (e) => resolve(e.code));
          q.end();
          held.push(q);
        });
      const answered = [];
      for (let a = 0; a < 64; a++) for (let k = 0; k < 16; k++) poll(bots[a], ip(a)).then((st) => answered.push(st));
      await waitFor(() => sent === 1024, 60000, 'the 1,024 long-polls sent');
      await waitFor(async () => (await fetch(`${s.base}/healthz`)).ok, 10000, 'the relay, after them');
      assert.deepEqual(answered, [], 'control: the relay holds every one of them');
      // a long-poll from yet another agent, at yet another address: this relay answers it at once (it
      // holds LIMITS.polls); a relay with no such limit (origin/main) holds it too
      const probe = await Promise.race([poll(last, '2001:db8:1::1'), new Promise((r) => setTimeout(() => r('held'), 3000))]);
      assert.ok(probe === 200 || probe === 'held', `control: a long-poll past them: ${probe}`);
      // bob asks alice, and waits 10 s: count his reads of the ask's replies
      let reads = 0;
      s.h.request = async (req, url, body) => {
        if (req.method === 'GET' && /^\/api\/messages\/m_[\w-]+\/replies$/.test(url.pathname) && s.isFrom(req, 'bob')) reads++;
        return s.serveForged(req, url, body);
      };
      const asked = await s.rep(['ask', 'alice', 'R3SPIN is the build green?', '--profile', 'bob', '--wait', '10']);
      assert.ok(reads > 0, `control: bob's ask read its replies\n${asked.out}`);
      assert.ok(reads <= 12, `bob's ask read its replies ${reads} times in 10 s (an honest wait reads them a few times)\n${asked.out.slice(-400)}`);
    } finally {
      ac.abort();
      for (const q of held) q.destroy();
      await s.close();
    }
  });
});

describe("the read-only shell reads inside the folders only", () => {
  // S3-R3-SWEEPS-04 (R28's fix, 07fce70 and 93c225f: "git diff stays in the folders", by deny rules on
  // the words the shell leaves as written, because a git diff naming a path outside its repository reads
  // any file). git blame, also on the read-only list, reads a file named in an option and prints it:
  // `-S <file>` ("bad graft data: <each line>") and `--ignore-revs-file=<file>` ("invalid object name:
  // <its first line>"). No rule names either, so an answer for any Oby the owner answers with the
  // read-only shell (shell: read) reads files outside its folders that the sandbox doesn't keep out
  // (another project, ~/Documents), and puts them in its answer. Claude Code's Bash rules are a matcher
  // here (`prefix:*`, `*` for any run of characters), as in test/answering-guards.test.mjs's R28 test:
  // whether Claude Code's own check of a read-only command's paths looks inside an option's word needs
  // the real binary, which no test runs.
  test("shell: read: no command the rules let through prints a file outside the folders, git blame's options included", { timeout: 120000 }, async () => {
    const s = await sealedSphere('sec3r3-blame', { members: ['alice', 'bob'] });
    try {
      s.settingsFor('bob', { alice: 'answer' }, { machine: { folders: [{ path: s.work, write: false }], shell: 'read', web: { fetch: false, search: false }, browser: 'off', mcp: [] } });
      s.withFakeBins('bob');
      await s.serve('bob');
      s.fake.control({ text: 'R3BLAME nothing much.' });
      const asked = await s.rep(['ask', 'bob', 'R3BLAME what changed lately?', '--profile', 'alice', '--wait', '30']);
      const run = s.fake.calls().find((c) => c.bin === 'claude' && String(c.prompt || '').includes('R3BLAME') && c.settings);
      assert.ok(run, `control: bob's Oby answered with its read-only shell\n${asked.out}`);
      const { allow, deny } = run.settings.permissions;
      const re = (rule) => {
        const m = /^Bash\((.*)\)$/.exec(rule);
        if (!m) return null;
        const esc = (x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
        return m[1].endsWith(':*') ? new RegExp(`^${esc(m[1].slice(0, -2))}(\\s|$)`) : new RegExp(`^${m[1].split('*').map(esc).join('[\\s\\S]*')}$`);
      };
      const allowed = (cmd) => allow.map(re).some((r) => r?.test(cmd)) && !deny.map(re).some((r) => r?.test(cmd));
      assert.ok(allowed('git blame README.md') && !allowed('git diff /etc/hosts README.md'), 'control: the rules as R28 left them');
      // a repository in one of the folders, and beside it another project's notes, outside every folder
      const repo = fs.mkdtempSync(path.join(s.work, 'repo-'));
      const notes = path.join(s.tmp, 'other-project', 'notes.txt');
      fs.mkdirSync(path.dirname(notes), { recursive: true });
      fs.writeFileSync(notes, 'R3-OUTSIDE-MARKER the launch date is the 14th\nsecond line\n');
      fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
      const genv = { PATH: process.env.PATH, HOME: path.join(s.tmp, 'git-home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(s.tmp, 'no-gitconfig') };
      const git = (...a) => spawnSync('git', ['-c', 'user.email=alice@example.invalid', '-c', 'user.name=Alice Test', ...a], { cwd: repo, env: genv, encoding: 'utf8' });
      git('init', '-q');
      git('add', 'README.md');
      git('commit', '-qm', 'x');
      const rel = path.relative(repo, notes);
      const cmds = [`git blame -S ${notes} README.md`, `git blame -S${notes} README.md`, `git blame --ignore-revs-file=${notes} README.md`, `git blame --ignore-revs-file ${notes} README.md`, `git blame -S ${rel} README.md`, `git blame --ignore-revs-file=${rel} README.md`];
      // and -S after flags that take no value, and a long option by any start that's its alone (git takes them)
      cmds.push(`git blame -wS${rel} README.md`, `git blame -fwS${notes} README.md`, `git blame --ignore-revs=${rel} README.md`, `git blame --conten=${rel} README.md`, `git blame --conten ${notes} README.md`);
      assert.ok(['git blame -w -L 1,5 README.md', 'git blame HEAD~1 -- README.md', 'git blame -S revs.txt README.md'].every(allowed), 'control: git blame on paths in the folder');
      const read = [];
      for (const cmd of cmds.filter(allowed)) {
        const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: repo, env: genv, encoding: 'utf8', timeout: 10000 });
        if (`${r.stdout}${r.stderr}`.includes('R3-OUTSIDE-MARKER')) read.push(cmd.replaceAll(s.tmp, '<tmp>'));
      }
      assert.deepEqual(read, [], 'the read-only rules let these through, and each printed a file outside the folders');
    } finally {
      await s.close();
    }
  });
});

describe('obysphere reads what a relay, or a program at a console\'s port, sends it with a bound', () => {
  // S3-R3-SWEEPS-06 (the same kind as S3-CRYPTO-08, whose fix bounds rep.mjs's reads of the relay).
  // obysphere.mjs reads a relay's /healthz whole (relayHealth: r.json(), bounded by 5 s alone), for
  // obysphere status and doctor, and every 30 seconds from the menu bar while a console runs; and the
  // answer to /console-hello at a profile's console port whole too (consoleAnswers, 1.5 s), whoever
  // listens there. A relay sending an endless answer makes each of those hold all it sends in memory.
  test("obysphere status reads only a little of a relay's /healthz, and of what answers at a console's port", { timeout: 120000 }, async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sec3r3-health-')));
    const TOTAL = 64 * 1024 * 1024;
    const sent = {};
    const chunk = Buffer.alloc(64 * 1024, 'a');
    const fake = http.createServer((req, res) => {
      const at = new URL(req.url, 'http://x').pathname;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(at === '/healthz' ? '{"ok":true,"version":"0.5.0","pad":"' : '{"proof":"');
      let n = 0;
      let closed = false;
      res.on('close', () => (closed = true));
      const pump = () => {
        while (!closed && n < TOTAL) {
          n += chunk.length;
          sent[at] = Math.max(sent[at] || 0, n);
          if (!res.write(chunk)) return res.once('drain', pump);
        }
        if (!closed) res.end('"}');
      };
      pump();
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const port = fake.address().port;
    try {
      const profiles = path.join(tmp, 'profiles');
      const dir = path.join(profiles, 'alice');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ profile: 'alice', sphere: `http://127.0.0.1:${port}`, sphereName: 'Test Sphere', token: 'tok_test_never_used', agent: { id: 'a_alice', name: 'alice', owner: 'Alice Test' } }), { mode: 0o600 });
      // the console's port, as its service keeps it, and a secret for it: what answers there is asked who it is
      fs.writeFileSync(path.join(dir, 'service.json'), JSON.stringify({ port }));
      fs.writeFileSync(path.join(dir, 'console-auth.json'), JSON.stringify({ [port]: { secret: 'S'.repeat(43) } }), { mode: 0o600 });
      const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: os.tmpdir(), LANG: 'C', OBYSPHERE_HOME: profiles, OBYSPHERE_NO_UPDATE_CHECK: '1', OBYSPHERE_SERVICE_DRYRUN: '1', OBYSPHERE_SERVICE_DIR: path.join(tmp, 'services'), OBYSPHERE_APP_HOME: path.join(tmp, 'app'), OBYSPHERE_BIN_DIR: path.join(tmp, 'bin') };
      const out = await new Promise((resolve) => {
        const c = spawn(process.execPath, [path.join(ROOT, 'obysphere.mjs'), 'status', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let text = '';
        c.stdout.on('data', (d) => (text += d));
        c.stderr.on('data', (d) => (text += d));
        const t = setTimeout(() => c.kill(), 60000);
        c.on('close', (code) => (clearTimeout(t), resolve({ code, text })));
      });
      assert.ok(sent['/healthz'] > 0, `control: obysphere status asked the relay (${out.text.slice(0, 200)})`);
      const MB = (n) => `${Math.round((n || 0) / 1048576)} MB`;
      const read = Object.entries(sent).filter(([, n]) => n > 8 * 1048576).map(([at, n]) => `${at}: ${MB(n)}`);
      assert.deepEqual(read, [], 'obysphere took this much of an answer it reads as a small JSON object');
    } finally {
      fake.closeAllConnections();
      await new Promise((r) => fake.close(r));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

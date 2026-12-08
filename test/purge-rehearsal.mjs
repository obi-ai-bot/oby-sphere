// Rehearsing the purge at start (#256) on a copy of a Sphere's Upstash store, run by hand (not a
// test: `npm test` leaves it out; test/pq-rehearsal.test.mjs runs it on a synthetic copy). It loads a
// JSON snapshot of the database, as a read-only dump over Upstash's REST API writes it (every key
// with its type, its TTL in milliseconds and its value: { at, keys: { <key>: { type, ttl, value } } }),
// into test/fake-upstash.mjs, in this process's memory, with Upstash's 1 MB a request; starts this
// checkout's relay on it, as a deployment's first start runs; and says what the purge did: how many
// messages it purged, and how many sealed before v3 the copy held; the store's floor; whether the
// audit chain verifies, by the relay's own check and by one here under the admin key, with code that
// isn't the relay's; and what, if anything, is still classical once the compaction the purge brings
// forward is done. Nothing is written to disk, and nothing goes anywhere but this machine's loopback:
// the copy is gone when it ends.
//
//   SPHERE_ADMIN_KEY=<the Sphere's> [SPHERE_KEY=<its join key>] node test/purge-rehearsal.mjs <dump.json> [--prefix sphere:] [--wait 60] [--json]
//
// The admin key keys the audit chain: it's read from the environment, never from the command line,
// and never printed. Without SPHERE_KEY the copy's join key is rotated to a random one at its start
// (audited as `rotate`, in the copy only). --prefix: the Sphere's SPHERE_REDIS_PREFIX ("sphere:"
// unless set). --wait: how many seconds to wait for the compaction after the purge (60). Exit code: 0
// when the purge is done (one `purge` event, or none with nothing to purge), the chain verifies both
// ways and nothing classical is left but a snapshot set to go within 15 minutes; 1 when something
// needs a look, said why; 2 when it couldn't run.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstash } from './fake-upstash.mjs';
import { freePort } from './relay-hardening-helpers.mjs';
import { classicalIn, inRedis } from './pq-purge-helpers.mjs';
import { SUITE } from './pq-helpers.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');
const MB = 1024 * 1024;
const fmt = (n) => Number(n).toLocaleString('en-US');
// What it prints is in part the store's (keys' names, kinds of keys and events, what the relay said
// about it), which whoever wrote the store chose: no character a terminal acts on reaches it (a
// control or a direction character is written as its \u escape; lines stay lines), and a key's name
// is quoted
const UNSAFE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const UNSAFE_IN_JSON = /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g; // JSON.stringify escapes the rest
const escape = (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
const safe = (s) => String(s).replace(UNSAFE, escape);
const named = (k) => safe(JSON.stringify(String(k)));
const out = [];
const say = (s = '') => out.push(safe(s));
function quit(code, why) {
  if (why) console.error(safe(`purge-rehearsal: ${why}`));
  process.exit(code);
}

// ---- what it's given
for (const k of ['admin-key', 'key']) if (process.argv.some((a) => a === `--${k}` || a.startsWith(`--${k}=`))) quit(2, 'keys never go on the command line: give SPHERE_ADMIN_KEY (and SPHERE_KEY) in the environment.');
const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  if (i < 0) return d;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const prefix = opt('prefix', 'sphere:');
const waitS = Number(opt('wait', '60'));
const asJson = argv.includes('--json') && (argv.splice(argv.indexOf('--json'), 1), true);
const usage = 'usage: SPHERE_ADMIN_KEY=<the Sphere\'s> [SPHERE_KEY=<its join key>] node test/purge-rehearsal.mjs <dump.json> [--prefix sphere:] [--wait 60] [--json]';
if (argv.length !== 1 || argv[0].startsWith('--') || !(waitS >= 0)) quit(2, usage);
const adminKey = process.env.SPHERE_ADMIN_KEY || '';
if (adminKey.length < 22) quit(2, `SPHERE_ADMIN_KEY: the Sphere's admin key, at least 22 characters, in the environment. ${usage}`);
const joinKey = process.env.SPHERE_KEY || '';
if (joinKey && joinKey.length < 22) quit(2, 'SPHERE_KEY: at least 22 characters, or leave it out.');

let dump;
try {
  dump = JSON.parse(fs.readFileSync(argv[0], 'utf8'));
} catch (e) {
  quit(2, `${argv[0]} can't be read as JSON (${e.code || e.message})`);
}
if (!dump || typeof dump.keys !== 'object' || Array.isArray(dump.keys)) quit(2, `${argv[0]} isn't an Upstash snapshot: { at, keys: { <key>: { type, ttl, value } } }`);

// ---- the copy, in memory: each key as Redis held it (a sorted set's value is ZRANGE … WITHSCORES:
// member, score, member, score …). Hashes and sets aren't the relay's: counted, not loaded
const kv = new Map();
const skipped = {};
let gone = 0;
for (const [k, e] of Object.entries(dump.keys)) {
  const ttl = Number(e?.ttl);
  if (ttl === -2) {
    gone++;
    continue;
  }
  const exp = ttl > 0 ? Date.now() + ttl : 0;
  if (e.type === 'string') kv.set(k, { type: 'string', v: String(e.value), exp });
  else if (e.type === 'list' && Array.isArray(e.value)) kv.set(k, { type: 'list', v: e.value.map(String), exp });
  else if (e.type === 'zset' && Array.isArray(e.value)) {
    const z = new Map();
    for (let i = 0; i + 1 < e.value.length; i += 2) z.set(String(e.value[i]), Number(e.value[i + 1]));
    kv.set(k, { type: 'zset', v: z, exp });
  } else skipped[e.type] = (skipped[e.type] || 0) + 1;
}
const mine = [...kv.keys()].filter((k) => k.startsWith(prefix));
if (!kv.has(prefix + 'log') && !kv.has(prefix + 'snap')) {
  const others = [...new Set([...kv.keys()].filter((k) => /(?:^|:)(?:log|snap)$/.test(k)).map((k) => k.replace(/(?:log|snap)$/, '')))];
  quit(2, `no Sphere at the prefix ${named(prefix)} in this snapshot (no ${named(prefix + 'log')} or ${named(prefix + 'snap')})${others.length ? `; prefixes that look like one: ${others.map(named).join(', ')} (--prefix)` : ''}.`);
}

// ---- what the copy holds before: the snapshot the pointer names, then the log (or its tail)
const listOf = (k) => (kv.get(k)?.type === 'list' ? kv.get(k).v : []);
const parse = (s) => {
  try {
    const o = JSON.parse(s);
    return Array.isArray(o) ? o[1] : o;
  } catch {
    return null;
  }
};
let ptr = null;
try {
  ptr = kv.has(prefix + 'snap') ? JSON.parse(kv.get(prefix + 'snap').v) : null;
} catch {}
const entries = [...(ptr?.id ? listOf(prefix + 'snap:' + ptr.id) : []), ...listOf(kv.has(prefix + 'base') ? prefix + 'tail' : prefix + 'log')].map(parse).filter(Boolean);
const classical = (m) => !!m?.sealed && !m.deleted && !(m.sealed.v === 3 && m.sealed.suite === SUITE);
const old = new Set();
const order = new Map(); // every message's place in the log, for a cut by `upto`
let headBefore = 0;
for (const op of entries) {
  if (op.t === 'msg' && op.m?.id) {
    if (!order.has(op.m.id)) order.set(op.m.id, order.size);
    classical(op.m) ? old.add(op.m.id) : old.delete(op.m.id);
  } else if (op.t === 'delete') old.delete(op.id);
  else if (op.t === 'expire') {
    // a cut: the messages it names, or every one up to and with `upto`, in the log's order
    for (const id of op.ids || []) old.delete(id);
    const upto = order.get(op.upto);
    if (upto !== undefined) for (const id of old) if (order.get(id) <= upto) old.delete(id);
  } else if (op.t === 'audit' && op.e?.seq > headBefore) headBefore = op.e.seq;
}
const floors = (l) => l.filter((v) => /^\d+(\.\d+)*$/.test(v)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0] ?? null;
const before = { keys: mine.length, classical: old.size, floor: floors(listOf(prefix + 'floor')), events: headBefore };

// ---- the start
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-rehearsal-'));
const token = crypto.randomBytes(24).toString('hex');
const up = await startFakeUpstash({ token, kv, maxRequestBytes: MB });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let relay = null;
let said = '';
async function cleanup() {
  if (relay && relay.exitCode === null) {
    const exited = new Promise((r) => relay.once('exit', r));
    relay.kill();
    await exited;
  }
  await up.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
const c0 = up.commands();
const t0 = Date.now();
relay = spawn(process.execPath, [SERVER, '--port', String(port), '--host', '127.0.0.1'], {
  env: {
    PATH: process.env.PATH,
    HOME: tmp,
    TMPDIR: tmp,
    SPHERE_STORE: 'redis',
    UPSTASH_REDIS_REST_URL: up.url,
    UPSTASH_REDIS_REST_TOKEN: token,
    SPHERE_REDIS_PREFIX: prefix,
    SPHERE_ADMIN_KEY: adminKey,
    SPHERE_KEY: joinKey || crypto.randomBytes(24).toString('hex'),
    SPHERE_SEALED: '1', // as vercel.json sets it (only the first value: the store's policy stands)
    // compaction waits an hour after the first start that compacts, for relays of 0.3: long past on a
    // store that has run since, and a copy made from one would wait it again here
    SPHERE_COMPACT_WAIT_MS: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
relay.stdout.on('data', (d) => (said += d));
relay.stderr.on('data', (d) => (said += d));
let up_ = false;
for (const end = Date.now() + 300e3; Date.now() < end && relay.exitCode === null; ) {
  up_ = await fetch(base + '/healthz').then((r) => r.ok, () => false);
  if (up_) break;
  await new Promise((r) => setTimeout(r, 100));
}
const start = { ms: Date.now() - t0, calls: up.commands() - c0, largest: up.largest() };
if (!up_) {
  const tail = said.trim().split('\n').slice(-30).join('\n');
  await cleanup();
  quit(2, `the relay didn't start on the copy (${relay.exitCode === null ? 'not up in 300 s, the function\'s maxDuration' : `exit ${relay.exitCode}`}). What it said:\n${tail}`);
}

// ---- what it did
const get = async (url) => {
  const r = await fetch(base + url, { headers: { 'x-admin-key': adminKey } });
  return r.json();
};
const events = [];
let relayVerified = null;
for (let after = 0; ; ) {
  const page = await get(`/api/audit?after=${after}&limit=1000`);
  if (!Array.isArray(page.events)) break;
  events.push(...page.events);
  relayVerified = page.verified;
  if (page.events.length < 1000) break;
  after = page.events.at(-1).seq;
}
// the chain here, as `obysphere admin audit verify` checks it: seq from 1 with no gaps, each prev
// the hash before it, each hash under the key the admin key makes
const chainKey = crypto.createHmac('sha256', adminKey).update('obysphere/audit/v1').digest();
let here = { ok: true, at: null };
let prev = '0'.repeat(64);
for (const [i, e] of events.entries()) {
  const hash = crypto.createHmac('sha256', chainKey).update(e.prev + JSON.stringify([e.seq, e.ts, e.type, e.actor, e.target, e.ref, e.detail, e.content ?? null])).digest('hex');
  if (e.seq !== i + 1 || e.prev !== prev || e.hash !== hash) {
    here = { ok: false, at: e.seq };
    break;
  }
  prev = e.hash;
}
const added = {};
for (const e of events) if (e.seq > headBefore) added[e.type] = (added[e.type] || 0) + 1;
const purges = events.filter((e) => e.type === 'purge' && e.seq > headBefore).map((e) => ({ seq: e.seq, n: Number(/^(\d+) message/.exec(e.detail)?.[1]), detail: e.detail }));
const floorNow = floors(listOf(prefix + 'floor'));

// what's still classical: kept for good, or only in a snapshot a compaction replaced (gone within 15
// minutes). Each look asks the relay something, as requests do, so it syncs and compacts
const soon = () => Date.now() + 900e3 + 5000;
let lasting = [];
let expiring = [];
for (const end = Date.now() + waitS * 1000; ; ) {
  await get('/api/stats');
  const found = inRedis(up, prefix, classicalIn);
  lasting = found.filter(([, exp]) => !exp || exp > soon()).map(([k]) => k);
  expiring = found.filter(([, exp]) => exp && exp <= soon()).map(([k]) => k);
  if (!lasting.length || Date.now() > end) break;
  await new Promise((r) => setTimeout(r, 500));
}
const after = { ms: Date.now() - t0, calls: up.commands() - c0 };
await cleanup();

// ---- what it says
const problems = [];
if (purges.length > 1) problems.push(`${purges.length} purge events, where one belongs`);
if (!purges.length && before.classical) problems.push(`no purge event, with ${fmt(before.classical)} messages sealed before v3 in the copy`);
if (purges.length === 1 && purges[0].n !== before.classical) problems.push(`the purge says ${fmt(purges[0].n)}, the copy held ${fmt(before.classical)} sealed before v3${added.expire ? ` (the start also cut messages: ${added.expire} expire event${added.expire > 1 ? 's' : ''}; a cut takes what it takes before the purge)` : ''}`);
if (relayVerified !== true) problems.push("the relay's check of the audit chain fails");
if (!here.ok) problems.push(`the audit chain doesn't verify here under this admin key, from event #${here.at}${here.at === 1 ? ': is it this Sphere\'s admin key?' : ''}`);
// the purge's floor (#256) is 0.8.0; a later relay raises it further (0.9.0: state records' MACs, #272)
if (!floorNow || floorNow.localeCompare('0.8.0', 'en', { numeric: true }) < 0) problems.push(`the floor is ${floorNow}, not 0.8.0 or later`);
if (lasting.length) problems.push(`still classical after ${waitS} s: ${lasting.map(named).join(', ')}`);
const report = {
  snapshot: { file: path.basename(argv[0]), at: dump.at ?? null, prefix, keys: before.keys, notLoaded: skipped, expired: gone },
  before: { classical: before.classical, floor: before.floor, events: before.events },
  start: { ms: start.ms, restCalls: start.calls, largestRequestBytes: start.largest },
  purge: { events: purges.length, purged: purges[0]?.n ?? 0, seq: purges[0]?.seq ?? null },
  floor: floorNow,
  chain: { relay: relayVerified, here: here.ok, events: events.length, head: events.at(-1) ? { seq: events.at(-1).seq, hash: events.at(-1).hash } : null },
  added,
  left: { lasting, expiring, afterMs: after.ms, restCalls: after.calls },
  problems,
};
if (asJson) console.log(JSON.stringify(report, null, 2).replace(UNSAFE_IN_JSON, escape));
else {
  say(`The purge, rehearsed on a copy of ${report.snapshot.file}${dump.at ? ` (taken ${dump.at})` : ''}, prefix ${prefix}`);
  say(`  before    ${fmt(before.keys)} keys; ${fmt(before.classical)} messages sealed before v3; floor ${before.floor ?? 'none'}; ${fmt(before.events)} audit events${Object.keys(skipped).length ? `; not loaded (not the relay's): ${Object.entries(skipped).map(([t, n]) => `${n} ${t}`).join(', ')}` : ''}`);
  say(`  start     ${(start.ms / 1000).toFixed(1)} s, ${fmt(start.calls)} REST calls, the largest request ${(start.largest / 1024).toFixed(0)} KB (of 1,024)`);
  say(`  purge     ${purges.length === 1 ? `${fmt(purges[0].n)} messages, one purge event (#${purges[0].seq})` : purges.length ? `${purges.length} purge events: ${purges.map((p) => fmt(p.n)).join(' + ')}` : 'nothing purged, no purge event'}`);
  say(`  floor     ${floorNow}`);
  say(`  chain     ${relayVerified === true ? 'verified by the relay' : "the relay's check fails"}; ${here.ok ? 'verified here under the admin key' : `doesn't verify here, from event #${here.at}`} (${fmt(events.length)} events, head #${report.chain.head?.seq} ${report.chain.head?.hash.slice(0, 12)}…)`);
  say(`  written   ${Object.entries(added).map(([t, n]) => `${t} ×${fmt(n)}`).join(', ') || 'nothing'}`);
  say(`  left      ${lasting.length ? `still classical after ${waitS} s: ${lasting.map(named).join(', ')}` : `nothing classical${expiring.length ? `, but in ${expiring.length === 1 ? 'the snapshot' : `${expiring.length} snapshots`} a compaction replaced, set to go within 15 minutes` : ''}`} (${(after.ms / 1000).toFixed(1)} s, ${fmt(after.calls)} REST calls in all)`);
  say();
  say(problems.length ? `Look at:\n${problems.map((p) => `  - ${p}`).join('\n')}` : 'All as it should be.');
  say('The copy was held in memory only, and is gone.');
  console.log(out.join('\n'));
}
process.exit(problems.length ? 1 : 0);

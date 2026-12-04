// What the purge's tests (#256) share: a store holding messages sealed before v3, made from one a
// relay of this version wrote. Messages are posted plain, then relabelled where the store keeps them
// (each store's own form, the Redis log, its tail and its snapshot alike) as a relay from before the
// cut kept them, with their audit events chained again under the admin key, as that relay recorded
// them. Random bytes stand in for each envelope: the purge never opens one. And a look through a
// whole store for what only a classical envelope has.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ADMIN, contentOf } from './relay-hardening-helpers.mjs';

const b64 = (b) => Buffer.from(b).toString('base64url');
const rand = (n) => b64(crypto.randomBytes(n));

// a v2 envelope for `readers` (agent ids): X25519's `epk`, Ed25519's `sig` and `sig2`. `mark` is its
// body, so a test can find every copy of it; `ctBytes` pads the body to a realistic size
export function v2Envelope(readers, mark = '', ctBytes = 0) {
  const to = {};
  for (const id of readers) to[id] = { iv: rand(12), ct: rand(32), tag: rand(16) };
  return { v: 2, epk: rand(32), iv: rand(12), ct: mark + rand(ctBytes), tag: rand(16), to, sig: rand(64), nonce: rand(16), sent: new Date().toISOString(), commit: rand(32), sig2: rand(64) };
}

// what only a classical (v1, v2) envelope holds, as stored JSON: its X25519 key, its second Ed25519
// signature, or a sealed object of version 1 or 2
export const CLASSICAL = [/"epk"/, /"sig2"/, /"sealed":\{"v":[12]\b/];
export const classicalIn = (s) => CLASSICAL.some((re) => re.test(s));

// the audit chain again under the admin key, each message event of a ref in `contents` (ref ->
// content) carrying that content: what a relay from before the cut recorded for those messages
export function rechainAll(events, contents, admin = ADMIN) {
  const k = crypto.createHmac('sha256', admin).update('obysphere/audit/v1').digest();
  let prev = '0'.repeat(64);
  return events.map((e) => {
    const x = { ...e, prev };
    if (contents.has(x.ref) && ['ask', 'reply', 'post'].includes(x.type)) x.content = contents.get(x.ref);
    x.hash = crypto.createHmac('sha256', k).update(x.prev + JSON.stringify([x.seq, x.ts, x.type, x.actor, x.target, x.ref, x.detail, x.content ?? null])).digest('hex');
    prev = x.hash;
    return x;
  });
}

// each message in `o` (an operation, a snapshot entry, a log line) whose id `seal` gives an envelope
// for is relabelled as sealed with it (text gone, as a sealed message's): returns the relabelled ones
function relabelIn(o, seal, out) {
  if (!o || typeof o !== 'object') return;
  if (typeof o.id === 'string' && 'text' in o && !o.deleted) {
    const s = seal(o);
    if (s) {
      Object.assign(o, { text: '', sealed: s });
      out.set(o.id, contentOf(o));
      return;
    }
  }
  for (const v of Object.values(o)) relabelIn(v, seal, out);
}

// Redis (the fake Upstash): every list of the Sphere at `prefix`, its log or tail and its snapshots.
// seal(m) -> an envelope, or null to leave m as it is. Returns the relabelled ids
export function relabelRedis(fake, prefix, seal, admin = ADMIN) {
  const contents = new Map();
  const lists = [...fake.kv.entries()].filter(([k, e]) => k.startsWith(prefix) && e.type === 'list');
  // the envelope each message gets, once (a message may be in the tail and in a snapshot)
  const chosen = new Map();
  const once = (m) => (chosen.has(m.id) ? chosen.get(m.id) : (chosen.set(m.id, seal(m)), chosen.get(m.id)));
  for (const [, e] of lists)
    e.v = e.v.map((s) => {
      let o;
      try {
        o = JSON.parse(s);
      } catch {
        return s;
      }
      const before = contents.size;
      relabelIn(o, once, contents);
      return contents.size > before || JSON.stringify(o) !== s ? JSON.stringify(o) : s;
    });
  // its events, wherever they are (the log, and a snapshot's [position, operation]), chained again
  const opOf = (str) => {
    try {
      const o = JSON.parse(str);
      const op = Array.isArray(o) ? o[1] : o;
      return op?.t === 'audit' ? { o, op } : null;
    } catch {
      return null;
    }
  };
  const bySeq = new Map();
  for (const [, e] of lists) for (const str of e.v) {
    const a = opOf(str);
    if (a) bySeq.set(a.op.e.seq, a.op.e);
  }
  const fixed = new Map(rechainAll([...bySeq.values()].sort((x, y) => x.seq - y.seq), contents, admin).map((e) => [e.seq, e]));
  for (const [, e] of lists)
    e.v = e.v.map((str) => {
      const a = opOf(str);
      if (!a) return str;
      a.op.e = fixed.get(a.op.e.seq);
      return JSON.stringify(a.o);
    });
  return [...contents.keys()];
}

// the fs store: messages.jsonl relabelled, audit.jsonl chained again. Returns the relabelled ids
export function relabelFs(dir, seal, admin = ADMIN) {
  const contents = new Map();
  const file = path.join(dir, 'messages.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n').map((l) => {
    if (!l.trim()) return l;
    const o = JSON.parse(l);
    const before = contents.size;
    relabelIn(o, seal, contents);
    return contents.size > before ? JSON.stringify(o) : l;
  });
  fs.writeFileSync(file, lines.join('\n'));
  const auditFile = path.join(dir, 'audit.jsonl');
  const events = fs.readFileSync(auditFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  fs.writeFileSync(auditFile, rechainAll(events, contents, admin).map((e) => JSON.stringify(e)).join('\n') + '\n');
  return [...contents.keys()];
}

// Every place a store holds what `test(text)` finds: [where, when it goes (ms; 0: kept)]. Redis: each
// key of the Sphere's prefix, its name and its value (a list's items, a sorted set's members); fs:
// every file under the data folder, its path and its bytes
export function inRedis(fake, prefix, test) {
  const out = [];
  for (const [k, e] of fake.kv) {
    if (!k.startsWith(prefix)) continue;
    if (e.exp && e.exp <= Date.now()) continue;
    const v = e.type === 'zset' ? JSON.stringify([...e.v]) : e.type === 'list' ? e.v.join('\n') : String(e.v);
    if (test(k) || test(v)) out.push([k, e.exp || 0]);
  }
  return out;
}
export function inFolder(dir, test) {
  const out = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (test(p) || test(fs.readFileSync(p, 'latin1'))) out.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

// A Sphere's Redis log grown by `n` messages and their events, made from one message the relay
// wrote and its own event (`template`: their two entries), as a busy Sphere's: each a copy with an
// id, a time and words of its own, chained on from the log's head. `classical(i)`: whether message i
// is sealed before v3 (then its words are a v2 envelope of about `ctBytes`, its readers `readers`).
// `from(i)`: its sender's id (the template's by default), as a busy Sphere's are many: each member's
// messages count against its share. Appended to `list` (the log, or the tail after a compaction).
// Returns the ids, and the classical ones
export function growLog(fake, prefix, list, { n, template, classical = () => true, readers = [], ctBytes = 1200, mark = '', from = () => template.m.from, admin = ADMIN }) {
  const k = crypto.createHmac('sha256', admin).update('obysphere/audit/v1').digest();
  // the head: the newest event the Sphere holds, wherever it is
  let head = { seq: 0, hash: '0'.repeat(64), ts: '' };
  for (const [key, e] of fake.kv) {
    if (!key.startsWith(prefix) || e.type !== 'list') continue;
    for (const s of e.v) {
      let o;
      try {
        o = JSON.parse(s);
      } catch {
        continue;
      }
      const op = Array.isArray(o) ? o[1] : o;
      if (op?.t === 'audit' && op.e.seq > head.seq) head = op.e;
    }
  }
  // a tail a compaction folded whole is gone (Redis drops an empty list): it starts again
  if (!fake.kv.has(prefix + list) && list === 'tail' && fake.kv.has(prefix + 'base')) fake.kv.set(prefix + list, { type: 'list', v: [], exp: 0 });
  const entry = fake.kv.get(prefix + list);
  if (!entry || entry.type !== 'list') throw new Error(`no list ${prefix}${list}`);
  const t0 = Date.now();
  const ids = [];
  const old = [];
  let prev = head.hash;
  for (let i = 0; i < n; i++) {
    const id = 'm_' + crypto.randomBytes(9).toString('base64url');
    const ts = new Date(t0 + i).toISOString();
    const m = { ...structuredClone(template.m), id, ts, from: from(i), text: `${template.m.text} ${i}`, salt: rand(16) };
    if (classical(i)) {
      Object.assign(m, { text: '', sealed: v2Envelope(readers, mark, ctBytes) });
      old.push(id);
    }
    const e = { ...template.e, seq: head.seq + 1 + i, ts, actor: m.from, ref: id, content: contentOf(m), prev };
    e.hash = crypto.createHmac('sha256', k).update(e.prev + JSON.stringify([e.seq, e.ts, e.type, e.actor, e.target, e.ref, e.detail, e.content ?? null])).digest('hex');
    prev = e.hash;
    entry.v.push(JSON.stringify({ t: 'audit', e }), JSON.stringify({ t: 'msg', m }));
    ids.push(id);
  }
  return { ids, old };
}

// a message the relay wrote and its own event, from its Redis log: { m, e }
export function templateOf(fake, prefix, id) {
  let m = null;
  let e = null;
  for (const [key, x] of fake.kv) {
    if (!key.startsWith(prefix) || x.type !== 'list') continue;
    for (const s of x.v) {
      let o;
      try {
        o = JSON.parse(s);
      } catch {
        continue; // the floor's versions
      }
      const op = Array.isArray(o) ? o[1] : o;
      if (op?.t === 'msg' && op.m.id === id) m = op.m;
      if (op?.t === 'audit' && op.e.ref === id && ['ask', 'reply', 'post'].includes(op.e.type)) e = op.e;
    }
  }
  if (!m || !e) throw new Error(`no message ${id} with its event in ${prefix}`);
  return { m, e };
}

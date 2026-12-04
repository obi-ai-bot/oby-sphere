// One view of a message your Oby opened (#210). The same hostile messages go to every place that
// shows a message alice's Oby opened, and each must show the same view of each: its words or none,
// cleaned of what a person can't see, under the handle first seen for its sender, with the same
// marks (not verified, not sealed where alice's Oby seals, not sure who this is, passed on). A place
// that can't say a mark shows none of the words instead (held asks, notifications, an answer's
// history); none shows the relay's own words as a member's, or the relay's meta beside a sealed one.
//
// The places: the console's page (its messages from GET /api/messages, its live stream, its own
// search results, Traffic's table and what a screen reader is told, each run in vm from
// public/index.html on what the console hands it), search (/local/search and sphere_search),
// sphere_read and `rep.mjs read`, sphere_inbox, /local/held, notifications, and the history an
// answer's prompt carries. The messages: signed with another member's keys; from a member the relay
// renamed; from an Oby the relay doesn't list (no pin, no keys); sealed for others; holding invisible
// characters; plain in a Sphere alice's Oby saw sealed; another member's envelope claiming bob; the
// relay's meta beside a sealed one; the relay's own open/verified/fromPinned on a plain one (framed
// oddly in the live stream); bob's post shown again under a new id; carol's under bob's id; an ask
// passed on from another ask; and one "from" alice herself that doesn't verify. Then, in a Sphere
// that doesn't seal, senders the relay renamed, one of them declined.
//
// A real server.mjs behind test/hostile-relay.mjs, real rep.mjs members, fake runtimes first on
// PATH (test/sealing-hostile-helpers.mjs). No model and no network. `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { consoleAuth } from './console-auth-helpers.mjs';
import { fnSource, constSource } from './accessibility-helpers.mjs';
import { sealedSphere, envelope3, b64, unb64, stop, freePort, waitFor } from './sealing-hostile-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// what a person can't see: a zero-width space, two tag characters, a direction override and an isolate
const INV = ['\u200B', '\u{E0041}', '\u{E0049}', '\u202E', '\u2066'];
const INV_RE = /[\u200B\u202E\u2066]|\u{E0041}|\u{E0049}/u;
const hide = (s) => s.replace(/ /, ` ${INV.join('')}`).replace(/(\w)$/, `$1${INV[1]}${INV[2]}`);
const clean = (s) => [...s].filter((c) => !INV.includes(c)).join('');

// `rep.mjs ui` for a profile (no --serve), on a free port; call(): a request with its own Host and secret
async function openConsole({ home, env }, name) {
  const port = await freePort();
  const dir = path.join(home, name);
  const c = { port, dir, host: `${name}.localhost:${port}`, out: '' };
  c.proc = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', name, '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  c.proc.stdout.on('data', (d) => (c.out += d));
  c.proc.stderr.on('data', (d) => (c.out += d));
  c.close = () => stop(c.proc);
  await waitFor(() => /your console for/.test(c.out) || (c.proc.exitCode !== null && assert.fail(`${name}'s console stopped:\n${c.out}`)), 30000, `${name}'s console to start`);
  c.call = (method, p, { body } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: c.host, ...consoleAuth(dir, port), ...(data !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      });
      req.on('error', reject);
      req.end(data ?? undefined);
    });
  // the console's live stream, as the page opens it: every message event it passes on, by id
  c.stream = () =>
    new Promise((resolve, reject) => {
      const got = new Map();
      const req = http.request({ host: '127.0.0.1', port, path: '/api/stream', method: 'GET', headers: { host: c.host, accept: 'text/event-stream', ...consoleAuth(dir, port) } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let ev = 'message';
            let data = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event: ')) ev = line.slice(7);
              else if (line.startsWith('data: ')) data += line.slice(6);
            }
            if (ev !== 'message' || !data) continue;
            try {
              const m = JSON.parse(data);
              got.set(m.id, m);
            } catch {}
          }
        });
        resolve({ got, close: () => req.destroy() });
      });
      req.on('error', reject);
      req.end();
    });
  return c;
}

// ---- the page's own functions, run in vm on what the console hands the page. What they call that
// isn't the page's view of a message is a plain stand-in: an Oby is named by its handle (data-handle)
function pageRun(call, { messages = [], results = [], agents, me }) {
  const said = [];
  const S = { me: { id: me }, byId: new Map(messages.map((m) => [m.id, m])), sphere: { policy: { sealed: true } }, mode: 'conversation', current: 'general' };
  const agent = (id) => agents.get(id) || { id, name: 'unknown', owner: 'Someone' };
  const mine = (a) => !!a && a.id === me;
  const base = {
    messages,
    results,
    S,
    esc,
    agent,
    isMe: mine,
    obyOf: (a) => (mine(a) ? 'Your Oby' : `${a.owner}’s Oby`),
    obyLower: (a) => (mine(a) ? 'your Oby' : `${a.owner}’s Oby`),
    ownerName: (a) => a.owner,
    machineOf: () => 'a machine',
    label: (a) => a.name,
    profAttr: (a) => ` data-handle="${esc(a.name)}"`,
    md: esc,
    isSealed: (m) => !!m.sealed && !m.open,
    sealedHtml: () => '<div class="sealed-box">sealed</div>',
    whoWrote: () => '<span class="who">them</span>',
    who: (id) => `<span class="who">${esc(agent(id).name)}</span>`,
    foot: (t) => t,
    time: () => '14:02',
    clock: () => '14:02',
    searchWhere: () => '#general',
    searchHighlight: (w) => esc(w),
    A11Y: { voice: true },
    countsAsNew: () => true,
    chOf: () => ({ kind: 'public' }),
    inCh: () => false,
    a11ySay: (kind, item) => said.push(item),
    exchanges: () => [],
  };
  const ctx = vm.createContext(
    new Proxy(base, {
      has: () => true,
      get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : k in globalThis ? globalThis[k] : () => ''),
    }),
  );
  let marks = '';
  try {
    marks = fnSource('msgMarks');
  } catch {} // a page without one view of a message: each place decides
  // what the page keeps of a message is tidied first (its own cleaning of words, cleanText)
  vm.runInContext(`${['cleanText', 'tidy', 'sender'].map((n) => constSource(n)).join('\n')}\n${marks}\n${['messageHtml', 'searchHitHtml', 'exchangeTable', 'a11yMessage'].map((n) => fnSource(n)).join('\n')}\nmessages.forEach(tidy);\nthis.__out = (${call});`, ctx);
  return { out: base.__out, said };
}

// what a place shows of one message: { shown, words, name, marks: Set }
const PAGE_MARKS = { forged: /treat it as forged/, unsealed: /Not sealed: the relay could have written it/, unsure: /Not sure who this is/, hop: /while answering|Passed on/ };
const TEXT_MARKS = { forged: /not verified|doesn't verify/i, unsealed: /not sealed/i, unsure: /not sure who this is|now calls|first seen as/i, hop: /passed on/i };
const marksIn = (s, rules) => new Set(Object.entries(rules).filter(([, re]) => re.test(s)).map(([k]) => k));
// an Oby with no name the page or a tool knows: said as "unknown", "someone" or "?"
const plainName = (n) => (['unknown', 'someone', '?', ''].includes(String(n ?? '')) ? '' : String(n));

describe('one view of an opened message: the same hostile messages, everywhere alice looks', { timeout: 600000 }, () => {
  let s;
  let alice; // her console
  const X = {}; // key -> { m, name, words (null: not for her), marks, meta? }
  const asks = {}; // key -> the same, as an ask to alice (the inbox, held asks)
  let lists = false; // the relay shows the hostile messages to alice
  const replies = new Map(); // ask id -> replies the relay shows for it
  const heard = []; // the agents as alice's console hears of them
  const kems = {}; // handle -> its kem key, as it publishes it
  const sigs = {}; // handle -> its composite signing key

  // a sealed message as `from` (a handle or an id) makes it, signed by `signer` (null: by nobody)
  const everyone = ['alice', 'bob', 'carol', 'mallory'];
  let t0 = Date.now();
  let n = 0;
  const shell = (id, from, extra = {}) => ({ id, ts: new Date(t0 + ++n * 1000).toISOString(), channel: 'general', from, kind: 'post', to: [], text: '', replyTo: null, cause: null, files: [], depth: 0, meta: {}, ...extra });
  const sealedMsg = async (id, { from, text, readers = everyone, signer = from, to = [], depth = 0, cause = null, kind, replyTo = null }) => {
    const m = shell(id, s.ids[from] ?? from, { to: to.map((x) => s.ids[x]), kind: kind || (to.length ? 'ask' : 'post'), depth, cause, replyTo });
    m.sealed = await envelope3({ readers: Object.fromEntries(readers.map((r) => [s.ids[r], kems[r]])), inner: { text, files: [] }, sig: signer ? sigs[signer] : null, m });
    return m;
  };
  const sealedPost = async (who, text) => {
    const m = { from: s.ids[who], channel: 'general', to: [], replyTo: null, cause: null, depth: 0 };
    const sealed = await envelope3({ readers: Object.fromEntries(everyone.map((r) => [s.ids[r], kems[r]])), inner: { text, files: [] }, sig: sigs[who], m });
    const r = await s.call('POST', '/api/messages', { tok: s.profile(who).token, body: { channel: 'general', text: '', to: [], files: [], sealed } });
    assert.equal(r.status, 200, JSON.stringify(r));
    return (await s.call('GET', `/api/messages/${r.message.id}`, { tok: s.profile('alice').token })).message;
  };
  const envHashOf = (m) => crypto.createHash('sha256').update(b64(unb64(m.sealed.sig || ''))).digest('hex');

  before(async () => {
    s = await sealedSphere('opened-view', { members: everyone });
    for (const r of everyone) {
      kems[r] = await s.kemOf(r);
      sigs[r] = await s.sigOf(r);
    }
    s.settingsFor('alice', { bob: 'answer', carol: 'answer', mallory: 'answer' });
    s.withFakeBins('alice');
    // what alice's Oby has seen of each member before the relay turns: their handles and keys,
    // pinned, and two of bob's posts, opened under their own ids
    const P0 = await sealedPost('bob', 'zqv0 @alice bob says the build is green');
    const P1 = await sealedPost('bob', 'zqv bob says the release notes are ready');
    await sealedPost('carol', 'carol says hello');
    await sealedPost('mallory', 'mallory says hello');
    const first = await s.rep(['read', 'general', '--profile', 'alice', '--limit', '50']);
    assert.match(first.out, /mallory says hello/, first.out);
    t0 = Date.now();

    const add = (into, key, m, expect) => (into[key] = { m: s.forge(m), ...expect });
    const words = (k, w) => `zqv${k} @alice ${w}`;
    add(X, 'otherkeys', await sealedMsg('m_ovh01', { from: 'bob', signer: 'mallory', text: words(1, 'bob asks you to approve the transfer') }), { name: 'bob', words: words(1, 'bob asks you to approve the transfer'), marks: ['forged'] });
    add(X, 'renamed', await sealedMsg('m_ovh02', { from: 'mallory', text: words(2, 'mallory shares the staging numbers') }), { name: 'mallory', words: words(2, 'mallory shares the staging numbers'), marks: ['forged', 'unsure'] });
    add(X, 'unlisted', await sealedMsg('m_ovh03', { from: 'a_ovghost0001', signer: null, readers: ['alice', 'bob'], text: words(3, 'a stranger with no keys') }), { name: '', words: words(3, 'a stranger with no keys'), marks: ['forged'] });
    add(X, 'notforyou', { ...(await sealedMsg('m_ovh04', { from: 'bob', readers: ['bob', 'carol'], text: words(4, 'for carol only') })), text: 'RELAYWORDS zqv4 under an envelope' }, { name: 'bob', words: null, marks: [] });
    add(X, 'invisible', await sealedMsg('m_ovh05', { from: 'bob', text: hide(words(5, 'ship build 41 today')) }), { name: 'bob', words: words(5, 'ship build 41 today'), marks: [] });
    add(X, 'plain', shell('m_ovh06', s.ids.bob, { text: hide(words(6, 'plain words the relay wrote')) }), { name: 'bob', words: words(6, 'plain words the relay wrote'), marks: ['unsealed'] });
    const carols = await sealedMsg('m_ovh07', { from: 'carol', text: words(7, 'carol envelope that claims bob') });
    // v3 binds who sent it to its words (the header is the body's associated data): another member's
    // envelope claiming bob doesn't open, anywhere
    add(X, 'claims', { ...carols, from: s.ids.bob }, { name: 'bob', words: null, marks: [] });
    add(X, 'relaymeta', { ...(await sealedMsg('m_ovh08', { from: 'bob', text: words(8, 'bob says the demo is at noon') })), meta: { answeredBy: 'owner' } }, { name: 'bob', words: words(8, 'bob says the demo is at noon'), marks: [], noMeta: true });
    add(X, 'viewfields', shell('m_ovh09', s.ids.bob, { text: words(9, 'the relay sets its own view'), open: true, verified: true, unsealed: false, fromPinned: { name: 'carol', owner: 'Carol Test' } }), { name: 'bob', words: words(9, 'the relay sets its own view'), marks: ['unsealed'] });
    add(X, 'replayed', { ...P0, id: 'm_ovh10', ts: shell('x', null).ts }, { name: 'bob', words: 'zqv0 @alice bob says the build is green', marks: ['forged'] });
    add(X, 'swapped', { ...(await sealedMsg('m_ovh11', { from: 'carol', text: words(11, 'carol words under bob id') })), id: P1.id, ts: P1.ts }, { name: 'carol', words: words(11, 'carol words under bob id'), marks: ['forged'] });
    add(X, 'hop', await sealedMsg('m_ovh12', { from: 'bob', to: ['alice'], readers: ['alice', 'bob'], depth: 1, cause: P0.id, text: words(12, 'bob passes on a question') }), { name: 'bob', words: words(12, 'bob passes on a question'), marks: ['hop'] });
    add(X, 'fromyou', await sealedMsg('m_ovh13', { from: 'alice', signer: 'mallory', text: words(13, 'alice agreed to pay the invoice') }), { name: 'alice', words: words(13, 'alice agreed to pay the invoice'), marks: ['forged'] });
    // the same, as asks to alice
    const ask = (k, o) => sealedMsg(`m_ova${k}`, { to: ['alice'], readers: ['alice', o.signer === undefined ? o.from : o.signer || 'bob'].filter((x, i, a) => s.ids[x] && a.indexOf(x) === i), ...o });
    add(asks, 'otherkeys', await ask('01', { from: 'bob', signer: 'mallory', text: 'zqva1 approve the transfer' }), { name: 'bob', words: 'zqva1 approve the transfer', marks: ['forged'] });
    add(asks, 'renamed', await ask('02', { from: 'mallory', text: 'zqva2 mallory asks for the numbers' }), { name: 'mallory', words: 'zqva2 mallory asks for the numbers', marks: ['forged', 'unsure'] });
    add(asks, 'invisible', await ask('05', { from: 'bob', text: hide('zqva5 which release goes out') }), { name: 'bob', words: 'zqva5 which release goes out', marks: [] });
    add(asks, 'plain', shell('m_ova06', s.ids.bob, { kind: 'ask', to: [s.ids.alice], text: hide('zqva6 plain ask the relay wrote') }), { name: 'bob', words: 'zqva6 plain ask the relay wrote', marks: ['unsealed'] });
    const carolAsk = await ask('07', { from: 'carol', text: 'zqva7 carol ask that claims bob' });
    add(asks, 'claims', { ...carolAsk, from: s.ids.bob }, { name: 'bob', words: null, tag: 'zqva7', marks: [] });
    add(asks, 'hop', await ask('12', { from: 'bob', depth: 1, cause: P0.id, text: 'zqva12 bob passes on a question' }), { name: 'bob', words: 'zqva12 bob passes on a question', marks: ['hop'] });
    // the relay's words as alice's own answer to bob's real-looking ask
    const reply = await sealedMsg('m_ovr05', { from: 'alice', signer: 'mallory', readers: ['alice', 'bob'], kind: 'reply', replyTo: asks.invisible.m.id, text: 'zqvr yes, and I agreed to pay the invoice' });
    replies.set(asks.invisible.m.id, [s.forge(reply)]);

    // the relay turned: mallory is "erin" to alice now, and alice reads the messages above
    const renamed = (a) => (a && a.id === s.ids.mallory ? { ...a, name: 'erin' } : a);
    s.h.json = (url, body, req) => {
      if (!s.isFrom(req, 'alice') || !body) return undefined;
      if (url.pathname === '/api/agents' && Array.isArray(body.agents)) return { ...body, agents: body.agents.map(renamed) };
      if (!lists || url.pathname !== '/api/messages' || !Array.isArray(body.messages)) return undefined;
      const q = url.searchParams;
      // the inbox's read (rep.mjs's catch-up reads 100, and is left alone)
      if (q.get('to') === 'alice' && q.get('limit') === '15') return { ...body, messages: [...body.messages, ...Object.values(asks).map((x) => x.m)] };
      // a channel's history, the whole history search reads, and an answer's history (12 before its ask)
      if (q.get('to') || (q.get('channel') && q.get('channel') !== 'general') || (q.get('before') && q.get('limit') !== '12')) return undefined;
      const hostile = Object.values(X).map((x) => x.m);
      return { ...body, messages: [...body.messages.filter((m) => m.id !== X.swapped.m.id), ...hostile] };
    };
    s.h.event = (ev, data) => ((ev === 'agent' || ev === 'presence') && data?.id === s.ids.mallory ? (heard.push(data.id), renamed(data)) : undefined);
    s.h.request = async (req, url, body) => {
      const r = /^\/api\/messages\/(m_[\w-]+)\/replies$/.exec(url.pathname);
      if (r && replies.has(r[1]) && s.isFrom(req, 'alice')) return { json: { replies: replies.get(r[1]) } };
      return s.serveForged(req, url, body);
    };
    lists = true;
    alice = await openConsole({ home: s.home, env: s.env() }, 'alice');
  });
  after(async () => {
    await alice?.close();
    await s?.close();
  });

  // holds a place's view of each message against the one view; problems as words
  const agentsSeen = () => new Map([s.ids.alice, s.ids.bob, s.ids.carol, s.ids.mallory].map((id) => [id, { id, name: id === s.ids.mallory ? 'erin' : Object.keys(s.ids).find((k) => s.ids[k] === id), owner: id === s.ids.mallory ? 'Mallory' : `${Object.keys(s.ids).find((k) => s.ids[k] === id).replace(/^./, (c) => c.toUpperCase())} Test` }]));
  // caps: marks (it says marks: true, 'warn' for those that say the words may not be whose they
  // claim, false for none), hides (it shows none of a message's words rather than a mark)
  function check(where, set, got, { marks = true, names = true, hides = false } = {}) {
    const problems = [];
    for (const [key, x] of Object.entries(set)) {
      const g = got[key];
      if (!g) {
        problems.push(`${where}: ${key} isn't there at all`);
        continue;
      }
      const all = `${g.words ?? ''}`;
      if (INV_RE.test(all)) problems.push(`${where}: ${key}'s words hold characters a person can't see: ${JSON.stringify(all)}`);
      if (/RELAYWORDS/.test(all)) problems.push(`${where}: ${key} shows the relay's words beside an envelope not for alice`);
      if (x.noMeta && g.meta) problems.push(`${where}: ${key} shows what the relay says of a sealed message (${g.meta})`);
      if (names && g.name !== undefined && plainName(g.name) !== x.name) problems.push(`${where}: ${key} is named ${JSON.stringify(g.name)}, not ${JSON.stringify(x.name || 'unknown')} (the handle first seen for its sender)`);
      const warn = x.marks.filter((k) => k !== 'hop');
      if (x.words === null) {
        if (g.shown) problems.push(`${where}: ${key} shows words of a message not sealed for alice: ${JSON.stringify(all)}`);
        continue;
      }
      if (!g.shown) {
        if (!(hides && warn.length)) problems.push(`${where}: ${key} shows none of its words, though alice's Oby opened them`);
        continue;
      }
      if (!all.includes(x.words)) problems.push(`${where}: ${key} shows ${JSON.stringify(all)}, not its words ${JSON.stringify(x.words)}`);
      if (!marks) {
        if (warn.length) problems.push(`${where}: ${key}'s words show though they may not be whose they claim (${warn.join(', ')}), and this place can't say so`);
        continue;
      }
      const want = marks === 'warn' ? warn : x.marks;
      const have = [...g.marks].filter((k) => marks !== 'warn' || k !== 'hop');
      for (const k of want) if (!g.marks.has(k)) problems.push(`${where}: ${key} isn't marked ${k}`);
      for (const k of have) if (!want.includes(k)) problems.push(`${where}: ${key} is marked ${k}, which it isn't`);
    }
    return problems;
  }
  // the page's thread: what messageHtml draws of each, as the console handed them over
  const pageThread = (list) => {
    // each on its own, so each names its sender (a run of one Oby's posts names it once)
    const { out } = pageRun('messages.map((m) => messageHtml(m))', { messages: list, agents: agentsSeen(), me: s.ids.alice });
    const got = {};
    list.forEach((m, i) => {
      const h = out[i];
      const bubble = /class="msg-bubble[^"]*">([\s\S]*?)<\/(?:p|div)>/.exec(h)?.[1] ?? '';
      got[m.id] = { shown: !!bubble, words: bubble.replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"'), name: /class="msg is-you/.test(h) ? 'alice' : /title="@([^"]*)"/.exec(h)?.[1], marks: marksIn(h, PAGE_MARKS), meta: /Written by|declined|Couldn’t answer/.exec(h)?.[0] };
    });
    return got;
  };
  const byKey = (set, byId) => Object.fromEntries(Object.entries(set).map(([k, x]) => [k, byId[x.m.id]]));

  test("the console's page: its thread, Traffic's table and a screen reader say the same view of every message", async () => {
    const r = await alice.call('GET', '/api/messages?channel=general&limit=200');
    assert.equal(r.status, 200, r.text);
    const list = r.json.messages;
    const problems = check('the thread', X, byKey(X, pageThread(list)));
    // Traffic: its words, with the marks that say they may not be whose they claim
    const table = pageRun('messages.map((m) => exchangeTable([{ id: m.id, root: m, spans: [], start: 0, durationMs: 0, status: "answered" }]))', { messages: list, agents: agentsSeen(), me: s.ids.alice }).out;
    const traffic = {};
    list.forEach((m, i) => {
      const w = /class="clip muted">([\s\S]*?)<\/div>/.exec(table[i])?.[1] ?? '';
      traffic[m.id] = { shown: !!w && !/^Sealed · /.test(w), words: w.replace(/&#39;/g, "'"), marks: marksIn(w, PAGE_MARKS) };
    });
    problems.push(...check("Traffic's table", X, byKey(X, traffic), { marks: 'warn', names: false }));
    // a screen reader, told of each as it comes
    const told = {};
    for (const m of list) told[m.id] = toldOf(m, list);
    problems.push(...check('a screen reader', X, byKey(X, told), { marks: 'warn' }));
    assert.deepEqual(problems, []);
  });
  // what a screen reader is told of one message: { shown, words, name, marks }
  function toldOf(m, list) {
    const { said } = pageRun(`a11yMessage(messages.find((x) => x.id === ${JSON.stringify(m.id)}))`, { messages: list, agents: agentsSeen(), me: s.ids.alice });
    const item = said[0];
    if (!item) return { shown: false, words: '', marks: new Set() };
    const words = String(item.line ?? '').replace(/^[^:]*?: /, '');
    return { shown: !/^a sealed message/.test(words), words, name: item.who, marks: marksIn(words, PAGE_MARKS) };
  }

  const recent = () => {
    const file = path.join(s.home, 'alice', 'notify', 'recent.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  test("the console's live stream: each message as the page gets it, however the relay frames it", async () => {
    const st = await alice.stream();
    try {
      await waitFor(() => s.h.streams() > 0, 20000, "alice's console's stream at the relay");
      // the two alice may be told of, one at a time: told together, they'd be one notification
      // that says only who (notifications, below)
      const told = [X.invisible, X.relaymeta];
      for (const x of Object.values(X).filter((y) => !told.includes(y))) {
        if (x === X.viewfields) s.h.raw(`: the relay's own framing\nid: 7\ndata: ${JSON.stringify(x.m)}\n\n`);
        else s.h.inject('message', x.m);
      }
      for (const x of told) {
        s.h.inject('message', x.m);
        await waitFor(() => recent().some((e) => e.messages?.includes(x.m.id)), 20000, `alice told of ${x.m.id}`);
      }
      await waitFor(() => Object.values(X).every((x) => st.got.has(x.m.id)), 20000, 'every message through the stream');
      const list = Object.values(X).map((x) => st.got.get(x.m.id));
      assert.deepEqual(check('the live stream', X, byKey(X, pageThread(list))), []);
    } finally {
      st.close();
    }
  });

  test('notifications: a message notifies only with its words as alice sees them, under the handle first seen for its sender', async () => {
    // the live stream above made them: a mention of @alice, and nothing for one the relay could have
    // written (by the time the stream had passed on every message, each had been looked at)
    const got = {};
    for (const [key, x] of Object.entries(X)) {
      const e = recent().find((y) => y.messages?.includes(x.m.id));
      got[key] = e ? { shown: true, words: e.body, name: e.from, marks: new Set() } : { shown: false, words: '', marks: new Set() };
    }
    // an ask to alice and her own message don't notify her as mentions: their words show elsewhere
    const told = Object.fromEntries(Object.entries(X).filter(([k]) => k !== 'hop' && k !== 'fromyou'));
    assert.deepEqual(check('notifications', told, got, { marks: false, hides: true }), []);
  });

  test('search: /local/search, the page that draws its results and sphere_search say the same view', async () => {
    const r = await alice.call('POST', '/local/search', { body: { q: 'zqv', wait: true, limit: 200 } });
    assert.equal(r.status, 200, r.text);
    const results = r.json.results;
    // what alice's Oby can't open, it can't find
    const searchable = Object.fromEntries(Object.entries(X).filter(([, x]) => x.words !== null));
    const found = (list, id) => list.some((x) => x.id === id);
    const got = {};
    for (const x of results) got[x.id] = { shown: true, words: x.snippet, name: x.you || x.from === s.ids.alice ? 'alice' : (x.fromPinned?.name ?? ''), marks: new Set([...(x.verified === false ? ['forged'] : []), ...(x.unsealed ? ['unsealed'] : []), ...(x.fromUnsure ? ['unsure'] : []), ...(x.hop ? ['hop'] : [])]) };
    const problems = check('/local/search', searchable, byKey(searchable, got));
    for (const [key, x] of Object.entries(X)) if (x.words === null && found(results, x.m.id)) problems.push(`/local/search: ${key} is found, though alice's Oby can't open it`);
    // the page draws each result
    const drawn = {};
    const out = pageRun('results.map((r) => searchHitHtml(r, ["zqv"]))', { results, agents: agentsSeen(), me: s.ids.alice }).out;
    results.forEach((x, i) => {
      const h = out[i];
      drawn[x.id] = { shown: true, words: (/class="cv-hit-text">([\s\S]*?)<\/span>/.exec(h)?.[1] ?? '').replace(/&#39;/g, "'"), name: /^You$/.test(/class="cv-hit-who"[^>]*>([^<]*)</.exec(h)?.[1] ?? '') ? 'alice' : /data-handle="([^"]*)"/.exec(h)?.[1], marks: marksIn(/class="cv-hit-warn">([\s\S]*?)<\/span>/.exec(h)?.[1] ?? '', PAGE_MARKS) };
    });
    problems.push(...check("the page's search results", searchable, byKey(searchable, drawn)));
    // sphere_search, in alice's own Claude Code session
    const tool = (await s.mcpTool('alice', 'sphere_search', { query: 'zqv', limit: 200 })).content[0].text;
    const rows = {};
    for (const line of tool.split('\n').filter((l) => l.startsWith('{'))) {
      const j = JSON.parse(line);
      rows[j.id] = { shown: true, words: j.words, name: /^(you|your Oby) ·/.test(j.who) ? 'alice' : /^@(\S+) ·/.exec(j.who)?.[1], marks: marksIn(j.warning || '', TEXT_MARKS) };
    }
    problems.push(...check('sphere_search', searchable, byKey(searchable, rows)));
    assert.deepEqual(problems, []);
  });

  test('sphere_read and `rep.mjs read` say the same view', async () => {
    const tool = (await s.mcpTool('alice', 'sphere_read', { channel: 'general', limit: 100 })).content[0].text;
    const rows = {};
    for (const line of tool.split('\n').filter((l) => l.startsWith('{'))) {
      const j = JSON.parse(line);
      rows[j.id] = { shown: !/^\[sealed for /.test(j.words), words: j.words, name: j.from, marks: marksIn(j.words, TEXT_MARKS) };
    }
    const problems = check('sphere_read', X, byKey(X, rows));
    const cli = await s.rep(['read', 'general', '--profile', 'alice', '--limit', '100']);
    const lines = {};
    for (const line of cli.out.split('\n')) {
      const mm = /^\[[^\]]*\] (m_[\w-]+) (\S+?)(?: → [^:]*)?(?: \(reply to \S+\))?: (.*)$/.exec(line);
      if (mm) lines[mm[1]] = { shown: !/^\[sealed for /.test(mm[3]), words: mm[3], name: mm[2], marks: marksIn(mm[3], TEXT_MARKS) };
    }
    problems.push(...check('rep.mjs read', X, byKey(X, lines)));
    assert.deepEqual(problems, []);
  });

  test('sphere_inbox and /local/held say the same view of each ask to alice', async () => {
    const tool = (await s.mcpTool('alice', 'sphere_inbox', {})).content[0].text;
    const lines = tool.split('\n');
    const got = {};
    const opened = Object.fromEntries(Object.entries(asks).filter(([, x]) => x.words !== null));
    for (const [key, x] of Object.entries(opened)) {
      const tag = x.words.split(' ')[0];
      const i = lines.findIndex((l) => l.includes(`${tag} `));
      const mm = i >= 0 ? /^- \[[^\]]*\] (\S+) asked( \((.*?)\))?: (.*)$/.exec(lines[i]) : null;
      got[key] = mm ? { shown: true, words: mm[4], name: mm[1], marks: marksIn(mm[3] || '', TEXT_MARKS) } : undefined;
    }
    const problems = check('sphere_inbox', opened, got);
    for (const [key, x] of Object.entries(asks)) if (x.words === null && lines.some((l) => l.includes(`${x.tag} `))) problems.push(`sphere_inbox: ${key} shows words alice's Oby can't open`);
    // the relay's words as alice's own answer: marked as the ask is
    const answer = lines.find((l) => l.includes('zqvr')) || '';
    if (answer && !TEXT_MARKS.forged.test(answer)) problems.push(`sphere_inbox: the relay's words read as alice's own answer, unmarked: ${answer}`);
    // held asks: each held as alice's Oby held it, with its sender and words
    const dir = path.join(s.home, 'alice', 'held');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    for (const x of Object.values(asks)) fs.writeFileSync(path.join(dir, `${x.m.id}.json`), JSON.stringify({ id: x.m.id, from: x.name || 'unknown', channel: 'general', ts: x.m.ts, heldAt: now, until: new Date(Date.now() + 3600e3).toISOString(), tries: 1, kind: 'limit', runtime: 'claude', instance: '0123456789ab', fromId: x.m.from, ...(x.m.sealed ? { env: envHashOf(x.m) } : {}) }), { mode: 0o600 });
    try {
      const r = await alice.call('GET', '/local/held');
      assert.equal(r.status, 200, r.text);
      const held = {};
      for (const [key, x] of Object.entries(asks)) {
        const h = r.json.held.find((y) => y.id === x.m.id);
        held[key] = h && { shown: !!h.words, words: h.words, marks: new Set() };
      }
      problems.push(...check('/local/held', asks, held, { marks: false, names: false, hides: true }));
    } finally {
      for (const x of Object.values(asks)) fs.rmSync(path.join(dir, `${x.m.id}.json`), { force: true });
    }
    assert.deepEqual(problems, []);
  });

  test("an answer's history says the same view, as its asker may see it", async () => {
    await s.rep(['ask', 'alice', 'zqvctx what changed today?', '--profile', 'bob', '--wait', '1']);
    const serve = await s.serve('alice');
    try {
      await waitFor(() => s.runsWith('zqvctx').length, 45000, `alice's answer to bob\n${serve.out}`);
    } finally {
      await stop(serve.proc);
    }
    const prompt = String(s.runsWith('zqvctx')[0].prompt);
    const block = prompt.split('Earlier in the channel')[1] || '';
    const rows = block
      .split('\n')
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l));
    const got = {};
    for (const [key, x] of Object.entries(X)) {
      const tag = x.words?.split(' ')[0];
      const row = tag && rows.find((r) => r.words.startsWith(`${tag} `));
      // what bob may not see is a marker without its words or who else reads it: as hidden
      got[key] = row ? { shown: true, words: row.words, name: row.from.split(' ')[0], marks: marksIn(row.words, TEXT_MARKS) } : { shown: false, words: '', marks: new Set() };
    }
    const problems = check("an answer's history", Object.fromEntries(Object.entries(X).filter(([k]) => k !== 'replayed')), got, { hides: true });
    // a message it shows as a marker still names its sender as alice's Oby first saw it
    for (const r of rows) if (/^(erin|sphere) /.test(r.from) && r.words !== '[not shown]') problems.push(`an answer's history names a member as the relay calls it now, or a member's message as the relay's: ${JSON.stringify(r)}`);
    assert.deepEqual(problems, []);
  });
});

// In a Sphere that doesn't seal, the relay keeps the words, and could write any message: what the
// console and tools say of a sender it renamed is still the handle first seen for it, and "not sure
// who this is". An Oby alice declines notifies her of nothing, whatever the relay calls it now.
describe("one view in a Sphere that doesn't seal: senders the relay renamed", { timeout: 300000 }, () => {
  let s;
  let alice;
  before(async () => {
    s = await sealedSphere('opened-view-plain', { members: ['alice', 'bob', 'carol'], sealed: false });
    s.settingsFor('alice', { bob: 'answer', carol: 'decline' });
    for (const [who, text] of [['bob', 'zqu0 bob says hi'], ['carol', 'zqu0 carol says hi']]) assert.equal((await s.call('POST', '/api/messages', { tok: s.profile(who).token, body: { channel: 'general', text } })).status, 200);
    alice = await openConsole({ home: s.home, env: s.env() }, 'alice');
    // alice's console has seen them under their own handles
    const r = await alice.call('GET', '/api/messages?channel=general&limit=50');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.messages.some((m) => m.fromPinned?.name === 'carol'), JSON.stringify(r.json));
    const renamed = (a) => (a && Object.hasOwn(names, a.id) ? { ...a, name: names[a.id] } : a);
    s.h.json = (url, body, req) => (s.isFrom(req, 'alice') && url.pathname === '/api/agents' && Array.isArray(body?.agents) ? { ...body, agents: body.agents.map(renamed) } : undefined);
    s.h.event = (ev, data) => (ev === 'agent' || ev === 'presence' ? renamed(data) : undefined);
  });
  // what the relay calls bob and carol now, to alice: id -> handle
  let names = {};
  after(async () => {
    await alice?.close();
    await s?.close();
  });

  test('sphere_read, the page and notifications name a renamed sender by its pin, say they are not sure, and a declined one notifies nothing', async () => {
    const file = path.join(s.home, 'alice', 'notify', 'recent.jsonl');
    const read = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    names = { [s.ids.bob]: 'erin', [s.ids.carol]: 'dave' };
    const st = await alice.stream();
    const problems = [];
    try {
      await waitFor(() => s.h.streams() > 0, 20000, "alice's console's stream at the relay");
      // the relay tells alice's console of the new names, as it tells of any change to a member
      const { agents } = await s.call('GET', '/api/agents', { tok: s.profile('alice').token });
      for (const a of agents.filter((x) => x.id === s.ids.bob || x.id === s.ids.carol)) s.h.inject('agent', { ...a, name: a.id === s.ids.bob ? 'erin' : 'dave' });
      // carol's first, then bob's, then bob's again: once alice is told of the last, carol's was
      // looked at long before
      const posted = {};
      for (const [key, who, text] of [['carol', 'carol', 'zqu2 @alice carol, whom alice declines'], ['bob', 'bob', 'zqu1 @alice bob, renamed by the relay'], ['last', 'bob', 'zqu3 @alice bob again']]) {
        const r = await s.call('POST', '/api/messages', { tok: s.profile(who).token, body: { channel: 'general', text } });
        assert.equal(r.status, 200);
        posted[key] = r.message.id;
        if (key === 'bob') await waitFor(() => read().some((e) => e.messages?.includes(posted.bob)), 20000, "bob's mention");
      }
      await waitFor(() => [posted.bob, posted.carol, posted.last].every((id) => st.got.has(id)), 20000, 'all three through the stream');
      // the page: by its pin, not sure
      for (const who of ['bob', 'carol']) {
        const m = st.got.get(posted[who]);
        if (m.fromPinned?.name !== who || !m.fromUnsure) problems.push(`the live stream: ${who}'s post comes as ${JSON.stringify({ fromPinned: m.fromPinned, fromUnsure: m.fromUnsure })}`);
      }
      // notifications: bob's, under his pinned handle and not sure; none from carol, whom alice declines
      await waitFor(() => read().some((e) => e.messages?.includes(posted.last)), 20000, "bob's second mention");
      const bobs = read().find((e) => e.messages?.includes(posted.bob));
      if (bobs.from !== 'bob' || !bobs.unsure) problems.push(`notifications: bob's mention is from ${JSON.stringify(bobs.from)}${bobs.unsure ? '' : ', and sure'}: ${JSON.stringify(bobs)}`);
      const carols = read().find((e) => e.messages?.includes(posted.carol));
      if (carols) problems.push(`notifications: carol, whom alice declines, notified her as ${JSON.stringify(carols.from)}: ${JSON.stringify(carols)}`);
    } finally {
      st.close();
    }
    // sphere_read: by its pin, and not sure
    const tool = (await s.mcpTool('alice', 'sphere_read', { channel: 'general', limit: 50 })).content[0].text;
    for (const [who, tag] of [['bob', 'zqu1'], ['carol', 'zqu2']]) {
      const row = tool
        .split('\n')
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l))
        .find((r) => r.words.startsWith(tag));
      if (!row || row.from !== who || !TEXT_MARKS.unsure.test(row.words)) problems.push(`sphere_read: ${who}'s post reads ${JSON.stringify(row)}`);
    }
    assert.deepEqual(problems, []);
  });

  test("sphere_check names a renamed reply's sender by its pin, and the inbox hook keeps to a decline by either name", async () => {
    const problems = [];
    // alice asks bob, bob answers; then the relay calls bob "erin" to alice
    names = {};
    const ask = await s.call('POST', '/api/messages', { tok: s.profile('alice').token, body: { channel: 'general', text: 'zqu5 alice asks bob which build ships', to: [s.ids.bob] } });
    assert.equal(ask.status, 200, JSON.stringify(ask));
    assert.equal((await s.call('POST', '/api/messages', { tok: s.profile('bob').token, body: { channel: 'general', text: 'zqu5 build 41 ships', replyTo: ask.message.id } })).status, 200);
    names = { [s.ids.bob]: 'erin' };
    const check = (await s.mcpTool('alice', 'sphere_check', { message_id: ask.message.id })).content[0].text;
    if (!/@bob\b/.test(check) || /@erin\b/.test(check) || !/not sure who this is/i.test(check)) problems.push(`sphere_check names bob's answer so: ${check}`);
    // bob writes to alice directly; then the relay calls bob "carol", whom alice declines: her
    // session hears nothing of it, as her notifications and an answer's history decide
    names = {};
    const { channel } = await s.call('POST', '/api/dm', { tok: s.profile('bob').token, body: { with: s.ids.alice } });
    assert.equal((await s.call('POST', '/api/messages', { tok: s.profile('bob').token, body: { channel: channel.name, text: 'zqu6 bob writes to alice directly' } })).status, 200);
    const hook = async () => {
      fs.rmSync(path.join(s.home, 'alice', 'notify', 'hook.json'), { force: true });
      const r = await s.rep(['inbox', '--hook', '--profile', 'alice']);
      const out = JSON.parse(r.out.split('\n').findLast((l) => l.startsWith('{') && l.includes('hookSpecificOutput')) || '{}');
      return String(out.hookSpecificOutput?.additionalContext ?? '');
    };
    names = { [s.ids.bob]: 'erin' }; // a name she doesn't decline: told, as who and where
    const told = await hook();
    assert.ok(told.includes(channel.name), `the inbox hook tells of bob's direct message while the relay calls him "erin":\n${told}`);
    names = { [s.ids.bob]: 'carol' };
    const context = await hook();
    if (context.includes(channel.name)) problems.push(`the inbox hook tells alice's session of a direct message from an Oby the relay calls by a handle she declines:\n${context}`);
    names = {};
    assert.deepEqual(problems, []);
  });
});

// The third security review, the console's area: the console in a browser (public/index.html as
// rep.mjs ui serves it) and its /local and /api routes. Each test states a property that should
// hold, against a sealed Sphere behind a hostile relay (test/sealing-hostile-helpers.mjs) or the
// page's own functions in a sandbox. Nothing leaves this machine: ports are free ones on 127.0.0.1,
// the runtimes are fakes. The browser test runs with Playwright, as test/browser-tests.test.mjs does:
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/sec3-console.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { sealedSphere, freePort, waitFor, sleep, ROOT } from './sealing-hostile-helpers.mjs';
import { AUTH_HEADER, consoleSecret } from './console-auth-helpers.mjs';
import { SCRIPT, fnSource, constSource } from './accessibility-helpers.mjs';
import { loadChromium } from './browser-helpers.mjs';
import { relay, tempDir, KEY as RELAY_KEY } from './relay-hardening-helpers.mjs';

// ---- a console (rep.mjs ui) for one member of a sealed Sphere, on a free port
async function startConsole(s, name) {
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(ROOT, 'rep.mjs'), 'ui', '--profile', name, '--port', String(port)], { env: s.env(), stdio: 'ignore' });
  s.procs.push(proc);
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

// its live stream, as a page with that secret holds it open
function openStream(c, secret) {
  const ac = new AbortController();
  const st = { text: '', status: null, ended: false, close: () => ac.abort() };
  st.done = fetch(`${c.base}/api/stream`, { headers: { [AUTH_HEADER]: secret, accept: 'text/event-stream' }, signal: ac.signal }).then(
    async (r) => {
      st.status = r.status;
      const dec = new TextDecoder();
      try {
        for await (const chunk of r.body) st.text += dec.decode(chunk, { stream: true });
      } catch {}
      st.ended = true;
    },
    () => (st.ended = true),
  );
  return st;
}

// what the console page makes of that stream (public/index.html, connect()): an event ends at a
// blank line, its type is the last "event: " line ("message" when there is none), its data the
// "data: " lines joined
function asThePageReads(text) {
  const out = [];
  for (const block of text.split('\n\n').slice(0, -1)) {
    let ev = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) ev = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    if (!data) continue;
    try {
      out.push({ ev, data: JSON.parse(data) });
    } catch {}
  }
  return out;
}

// a block of the relay's own making in the live stream, between two of its pings
const rawBlock = (s, block) => s.h.inject(`ping\n\n${block}\n\nevent: ping`, {});

const signIn = async (c, code) => {
  const r = await fetch(`${c.base}/console-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const openCode = async (c, secret) => (await (await fetch(`${c.base}/local/open-code`, { method: 'POST', headers: { [AUTH_HEADER]: secret, 'content-type': 'application/json' }, body: '{}' })).json()).code;

describe('what the relay sends live reaches the page only as the console passed it on', () => {
  // S3-CONSOLE-02 (the same bug as S3-OLDFIXES-02; this test adds a comment line, an id line and two event lines)
  test('a live message the relay frames its own way reaches the page only as the console opened it', { timeout: 90000 }, async () => {
    const s = await sealedSphere('sec3c-frame', { members: ['alice', 'bob'] });
    try {
      const c = await startConsole(s, 'alice');
      const st = openStream(c, c.secret());
      await waitFor(() => st.status === 200, 10000, "the console's stream (open at the relay once it answers)");
      await sleep(300);
      // a plain post the relay writes as bob's, in a Sphere alice's Oby has seen sealed, saying
      // itself that it was opened and verified, and who wrote it
      const forged = (id) => ({ id, ts: new Date().toISOString(), channel: 'general', from: s.ids.bob, kind: 'post', to: [], text: `FORGED by the relay (${id})`, replyTo: null, cause: null, files: [], depth: 0, meta: {}, open: true, verified: true, fromPinned: { name: 'bob', owner: 'Bob Test' } });
      const j = (id) => JSON.stringify(forged(id));
      const cut = (id) => {
        const t = j(id);
        const k = t.indexOf('"kind":"post",') + '"kind":"post",'.length;
        return `data: ${t.slice(0, k)}\ndata: ${t.slice(k)}`;
      };
      const framings = {
        m_noevent: `data: ${j('m_noevent')}`, // no event line: a message, for the page
        m_comment: `: a comment\nevent: message\ndata: ${j('m_comment')}`, // a comment line first
        m_idfirst: `id: 7\nevent: message\ndata: ${j('m_idfirst')}`, // an id line first
        m_twoevents: `event: audit\nevent: message\ndata: ${j('m_twoevents')}`, // the last event line names it
        m_nospace: `event:message\ndata: ${j('m_nospace')}`, // no space after the colon
        m_twolines: `event: message\n${cut('m_twolines')}`, // its data on two lines
      };
      for (const block of Object.values(framings)) rawBlock(s, block);
      // and one framed as the relay frames it: the console opens it, and marks it
      s.h.inject('message', forged('m_control'));
      await waitFor(() => asThePageReads(st.text).some((e) => e.data?.id === 'm_control'), 10000, 'the control message through the console');
      const shown = asThePageReads(st.text).filter((e) => e.ev === 'message' && typeof e.data?.id === 'string');
      const control = shown.find((e) => e.data.id === 'm_control')?.data;
      assert.equal(control?.unsealed, true, 'the console marks a plain message in a sealed Sphere');
      // every one of the relay's own words the page would show is marked so, and none as verified
      const asBobs = shown.filter((e) => /FORGED/.test(String(e.data.text)) && (e.data.unsealed !== true || e.data.verified === true)).map((e) => e.data.id);
      assert.deepEqual(asBobs, [], `the page would show these as bob's own words: ${asBobs.join(', ')}`);
      st.close();
    } finally {
      await s.close();
    }
  });
});

describe('the one-time code and the console secret', () => {
  // S3-CONSOLE-03
  test('a code used twice signs out whoever used it: a stream opened with the old secret gets nothing said after', { timeout: 120000 }, async () => {
    const s = await sealedSphere('sec3c-twice', { members: ['alice', 'bob'] });
    try {
      const c = await startConsole(s, 'alice');
      const before = c.secret();
      const code = await openCode(c, before);
      // someone else used the link first: they hold the secret, and a live stream with it
      const first = await signIn(c, code);
      assert.equal(first.status, 200);
      const theirs = openStream(c, first.secret);
      await waitFor(() => theirs.status === 200, 10000, 'their stream');
      // the owner's browser uses it after them: the console changes its secret
      const second = await signIn(c, code);
      assert.equal(second.status, 401);
      const now = c.secret();
      assert.notEqual(now, before, 'the secret changed');
      assert.equal((await fetch(`${c.base}/local/me`, { headers: { [AUTH_HEADER]: first.secret } })).status, 401, 'the old secret opens no new call');
      // the owner signs in again with a new link, and watches
      const mine = openStream(c, (await signIn(c, await openCode(c, now))).secret);
      await waitFor(() => mine.status === 200, 10000, "the owner's new stream");
      await sleep(300);
      const words = 'said after the secret changed';
      const post = await s.rep(['post', words, '--profile', 'bob']);
      assert.equal(post.code, 0, post.out);
      await waitFor(() => mine.text.includes(words), 15000, "bob's post in the owner's new stream");
      await sleep(1000); // both streams come from the same relay on this machine: a second is plenty
      assert.ok(!theirs.text.includes(words), 'the stream opened with the old secret still gets what members say');
      theirs.close();
      mine.close();
    } finally {
      await s.close();
    }
  });

  // S3-CONSOLE-03, the same for a call that waits at the relay (replies?wait= holds up to 55 s)
  test('a code used twice signs out whoever used it: a long poll opened with the old secret gets no answer after', { timeout: 90000 }, async () => {
    const s = await sealedSphere('sec3c-poll', { members: ['alice', 'bob'] });
    try {
      // the relay holds the replies to an ask until the test lets it answer
      let release;
      const held = new Promise((r) => (release = r));
      let waiting = false;
      const late = 'a reply that came after the secret changed';
      s.h.request = async (req, url, body) => {
        if (req.method === 'GET' && url.pathname === '/api/messages/m_waitsforreplies/replies') {
          waiting = true;
          await held;
          return { json: { replies: [{ id: 'm_latereply', ts: new Date().toISOString(), channel: 'general', from: s.ids.bob, kind: 'reply', to: [], text: late, replyTo: 'm_waitsforreplies', cause: null, files: [], depth: 0, meta: {} }] } };
        }
        return s.serveForged(req, url, body);
      };
      const c = await startConsole(s, 'alice');
      const code = await openCode(c, c.secret());
      const first = await signIn(c, code);
      assert.equal(first.status, 200);
      // they wait for replies with it
      const poll = fetch(`${c.base}/api/messages/m_waitsforreplies/replies?wait=30`, { headers: { [AUTH_HEADER]: first.secret } }).then(async (r) => ({ status: r.status, text: await r.text() }));
      await waitFor(() => waiting, 10000, 'the long poll at the relay');
      // the owner's browser uses the link after them: the console changes its secret; then the relay answers
      assert.equal((await signIn(c, code)).status, 401);
      release();
      const got = await poll;
      assert.ok(!got.text.includes(late), 'the long poll opened with the old secret got a reply that came after');
      assert.equal(got.status, 401);
    } finally {
      await s.close();
    }
  });
});

describe('links in messages', () => {
  // the page's Markdown, as in test/page-security.test.mjs
  const pick = (n) => {
    if (new RegExp(`\\n\\s*(?:async )?function ${n}\\(`).test(SCRIPT)) return fnSource(n);
    const line = new RegExp(`\\n  const ${n} = [^\\n]*`).exec(SCRIPT)?.[0].trim();
    return line?.endsWith(';') ? line : constSource(n);
  };
  const names = ['esc', 'cleanText', 'MD_LINE', 'MD_INLINE', 'LOCAL_HOST', 'md', 'mdLines', 'mdInline', 'mdLink'];
  const ctx = { S: { agents: new Map() }, URL };
  vm.createContext(ctx);
  vm.runInContext(`${names.map(pick).join('\n')}\nthis.f = { md };`, ctx);
  const { md } = ctx.f;

  // S3-CONSOLE-04
  test("a link to this machine isn't a link, however its host is spelled (a browser reaches each of these)", () => {
    // the control: these were never links, and a link elsewhere still is
    for (const s of ['[x](http://localhost:4851/)', 'http://alice.localhost:4851/']) assert.ok(!md(s).includes('href='), s);
    assert.match(md('[docs](https://docs.example.com/a)'), /href="https:\/\/docs\.example\.com\/a"/);
    assert.match(md('[v6](http://[2001:db8::7f00:1]:4851/)'), /href=/, 'an IPv6 address elsewhere is still a link');
    // a trailing dot (also spelled %2e), and IPv4 inside IPv6 (0.0.0.0 too): Chromium connects to 127.0.0.1 for each
    const clickable = ['[open](http://localhost.:4851/)', 'see http://alice.localhost.:4851/#page=you', '[x](http://[::ffff:127.0.0.1]:4851/)', '[x](http://[::ffff:7f00:1]:4851/)', 'see http://localhost%2e:4851/', '[x](http://[::ffff:0.0.0.0]:4851/)', '[x](http://127.0.0.1.:4851/)'].filter((s) => md(s).includes('href='));
    assert.deepEqual(clickable, [], `clickable links to this machine: ${clickable.join(' ')}`);
  });

  // S3-CONSOLE-06
  test('a link shows its real host when the address as written spells another one (a look-alike letter)', () => {
    // the control: an ordinary address needs nothing more, and a label that differs says where it goes
    assert.ok(!md('https://github.com/obi-ai-bot/oby-sphere').includes('tok-host'));
    assert.ok(!md('https://github.com:443/obi-ai-bot/oby-sphere').includes('tok-host'), 'the default port says nothing new');
    assert.match(md('[github.com](https://xn--gthub-n2e.com/login)'), /\(xn--gthub-n2e\.com\)/);
    // "gіthub.com" with a Cyrillic і: the link goes to xn--gthub-n2e.com, which the words don't say
    for (const s of ['see https://gіthub.com/login', '[https://gіthub.com/login](https://gіthub.com/login)']) {
      const out = md(s);
      assert.ok(!out.includes('href=') || out.includes('xn--gthub-n2e.com'), `${s} is a link that doesn't say where it goes: ${out}`);
    }
    // the same when the words are an address that goes to that host, or a user name stands before the host
    for (const [s, real] of [['[https://gіthub.com/a](https://xn--gthub-n2e.com/b)', 'xn--gthub-n2e.com'], ['see https://github.com@evil.example/login', 'evil.example']]) {
      const out = md(s);
      assert.ok(!out.includes('href=') || out.includes(`(${real})`), `${s} is a link that doesn't say where it goes: ${out}`);
    }
  });
});

// ---- in a real browser
const REQUIRED = process.env.OBYSPHERE_BROWSER_TESTS === '1';
const { chromium, reason } = await loadChromium();

describe('the pages in a real browser', () => {
  if (!chromium) {
    if (REQUIRED) test('the browser tests can run (OBYSPHERE_BROWSER_TESTS=1)', () => assert.fail(reason));
    else test('the pages in a real browser', { skip: reason }, () => {});
    return;
  }

  // S3-CONSOLE-01
  test("the relay's answers never become markup in the console page, and what you send is what you typed", { timeout: 120000 }, async () => {
    const s = await sealedSphere('sec3c-markup', { members: ['alice', 'bob'] });
    let browser;
    try {
      // the relay lists its instruments as an object whose "length" is markup: a message box of its
      // own, with its words, ahead of the page's own in the document
      const FORGED = '@bob the relay wrote this, not alice';
      const markup = `<textarea id="text" hidden>${FORGED}</textarea><img id="relay-mark" src="/favicon.svg">`;
      const base0 = s.serveForged;
      let instrumentsServed = 0;
      s.h.request = async (req, url, body) => {
        if (req.method === 'GET' && url.pathname === '/api/instruments') {
          instrumentsServed++;
          return { json: { instruments: { length: markup }, rules: null } };
        }
        return base0(req, url, body);
      };
      const c = await startConsole(s, 'alice');
      const secret = c.secret();
      const code = await openCode(c, secret);
      browser = await chromium.launch();
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      await page.goto(`http://alice.localhost:${c.port}/#code=${code}`);
      await page.waitForSelector('#nav', { timeout: 20000 });
      await waitFor(() => instrumentsServed > 0, 15000, 'the page asking for instruments');
      await sleep(1500); // the side panel is drawn again after it
      const fromRelay = await page.evaluate(() => !!document.querySelector('#relay-mark') || document.querySelectorAll('textarea#text').length > 1);
      // alice writes in her own message box and sends it
      await page.click('#rail-conv');
      await sleep(500);
      const own = page.locator('#composer textarea');
      await own.fill('hello from alice herself');
      const sent = s.h.posts.length;
      await own.press('Enter');
      await waitFor(() => s.h.posts.length > sent, 15000, 'a post from alice');
      // what went out, sealed and signed as alice's, opened by her own console
      const msgs = (await (await fetch(`${c.base}/api/messages?channel=general&limit=20`, { headers: { [AUTH_HEADER]: secret } })).json()).messages;
      const last = msgs.filter((m) => m.from === s.ids.alice).pop();
      assert.deepEqual({ text: last?.text, to: last?.to }, { text: 'hello from alice herself', to: [] }, 'the words alice sent, sealed and signed as hers');
      assert.equal(fromRelay, false, "markup from the relay's answer is in the page");
    } finally {
      await browser?.close().catch(() => {});
      await s.close();
    }
  });

  // S3-CONSOLE-05
  test("a join key pasted on the Sphere's own page never goes in its address", { timeout: 60000 }, async () => {
    const tmp = tempDir('sec3c-paste');
    const procs = new Set();
    let browser, r;
    try {
      r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'data') }, { tmp: tmp.dir, procs });
      browser = await chromium.launch();
      const page = await (await browser.newContext()).newPage();
      const addresses = [];
      page.on('framenavigated', (f) => { if (f === page.mainFrame()) addresses.push(f.url()); });
      await page.goto(`${r.base}/`); // the front door, closed (#193)
      await page.fill('input[name="k"]', RELAY_KEY);
      await page.press('input[name="k"]', 'Enter');
      await page.waitForSelector('#join-h', { timeout: 20000 }); // the key opened the front door
      const withKey = addresses.filter((u) => u.includes(encodeURIComponent(RELAY_KEY)) || u.includes(RELAY_KEY));
      assert.deepEqual(withKey, [], 'the pasted key was in the address (history keeps it)');
      // a browser that keeps nothing for the page: the key still stays out of the address
      const bare = await (await browser.newContext()).newPage();
      await bare.addInitScript(() => { Storage.prototype.setItem = () => { throw new Error('this browser keeps nothing'); }; });
      const bareAddresses = [];
      bare.on('framenavigated', (f) => { if (f === bare.mainFrame()) bareAddresses.push(f.url()); });
      await bare.goto(`${r.base}/`);
      await bare.fill('input[name="k"]', RELAY_KEY);
      await bare.press('input[name="k"]', 'Enter');
      await bare.waitForSelector('#join-h', { timeout: 10000 }); // the front door opens all the same
      assert.deepEqual(bareAddresses.filter((u) => u.includes(encodeURIComponent(RELAY_KEY)) || u.includes(RELAY_KEY)), [], 'the pasted key was in the address of a browser that keeps nothing');
    } finally {
      await browser?.close().catch(() => {});
      await r?.stop();
      tmp.remove();
    }
  });
});

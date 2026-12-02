// Third security review — the relay: authorization, parsers and protocol, privacy and metadata.
// Each test states a property that should hold and fails on the current code because of the issue
// it names, using only what the stated attacker has. Run one file:
//   node --test test/sec3-relay.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, ADMIN, relay, call, tempDir, members, sleep } from './relay-hardening-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let T;
before(() => (T = tempDir('sec3-relay')));
after(() => T.remove());

// one raw HTTP exchange on its own connection (Connection: close): `first` now, the rest when
// asked; the answer once the relay closes it, its JSON body read whole or chunked
function rawCall(port, first) {
  const s = net.connect(port, '127.0.0.1');
  let got = Buffer.alloc(0);
  let closed = false;
  s.on('data', (d) => (got = Buffer.concat([got, d])));
  s.on('close', () => (closed = true));
  s.on('error', () => (closed = true));
  s.write(first);
  return {
    send: (x) => s.write(x),
    answer: async (ms = 5000) => {
      const t = Date.now();
      while (!closed && Date.now() - t < ms) await sleep(20);
      s.destroy();
      const text = got.toString('latin1');
      const at = text.indexOf('\r\n\r\n');
      const head = text.slice(0, at);
      let rest = got.subarray(at + 4);
      if (/^transfer-encoding: *chunked/im.test(head)) {
        const parts = [];
        for (let i = 0; ; ) {
          const eol = rest.indexOf('\r\n', i);
          const n = parseInt(rest.subarray(i, eol).toString('latin1'), 16);
          if (!n) break;
          parts.push(rest.subarray(eol + 2, eol + 2 + n));
          i = eol + 2 + n + 2;
        }
        rest = Buffer.concat(parts);
      }
      let body = {};
      try {
        body = JSON.parse(rest.toString('utf8'));
      } catch {}
      return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] || 0), ...body };
    },
  };
}
// a request whose body arrives in two parts, `during()` running between them: what a member that
// started a request before it was revoked gets done after
async function inFlight(port, token, url, body, during) {
  const head = `POST ${url} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`;
  const c = rawCall(port, head + body.slice(0, 1));
  await sleep(300); // the relay holds the request, waiting for the rest of its body
  await during();
  await sleep(100);
  c.send(body.slice(1));
  return c.answer();
}

// ---- S3-RELAY-01: a malformed request target crashes the relay process (no credential needed)
//
// handle() does `new URL(req.url, 'http://x')` before its try/catch. A request target the HTTP
// parser takes but the URL parser refuses (`/\[`, `//[`, a port past 65535) throws there; handle
// is async and the server never awaits it, so the throw is an unhandled rejection, and Node ends
// the whole `node server.mjs` process. One unauthenticated line takes the relay down, again after
// every restart. `/\[` starts with a single slash, so proxies that only merge slashes pass it on.
describe('a malformed request line does not take the relay down', () => {
  const procs = new Set();
  let R;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'crash') }, { tmp: T.dir, procs });
  });
  after(() => [...procs].forEach((p) => p.kill()));

  // S3-RELAY-01
  test('request targets that are no URL leave the relay serving, with no credential sent', async () => {
    for (const target of ['/\\[', '//[', 'http://x:99999/api/info', '//x:99999/']) {
      const sock = net.connect(R.port, '127.0.0.1');
      sock.on('error', () => {}); // refused: the relay is gone already
      sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
      await sleep(300);
      sock.destroy();
    }
    const up = await fetch(R.base + '/healthz').then((r) => r.ok).catch(() => false);
    assert.ok(up, 'a malformed request line must not stop the relay: /healthz still answers');
    // and it's told what was wrong, as any refused request is
    const bad = await rawCall(R.port, 'GET /\\[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n').answer();
    assert.equal(bad.status, 400);
    assert.equal(bad.code, 'bad_request');
  });
});

// ---- S3-RELAY-03: cleaning a run of combining marks takes time in the square of its length
//
// ZWJ_OUT's first branch starts with a negative lookbehind, `(?<!…|[scripts]\p{M}*)\u200D`, and
// V8 runs that lookbehind at every position of the text, each time walking back over the whole
// run of combining marks before it: 40,000 marks (the most a post's text is cut to before it's
// cleaned) take about 27 seconds of the relay's one thread, a join key and a post away. rep.mjs's
// printable has the same pattern, and runs on sealed words the relay never sees.
const ruleOf = (file, start, end, fn) => {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `${fn} is in ${file}`);
  return new Function(`${src.slice(a, b)}; return ${fn};`)();
};
describe('cleaning what members write takes time in line with its length', () => {
  const procs = new Set();
  let R, m;
  before(async () => {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'marks') }, { tmp: T.dir, procs });
    m = await members(R.base, ['alice']);
  });
  after(() => [...procs].forEach((p) => p.kill()));

  for (const [side, fn] of [
    ['the relay (clean)', () => ruleOf('server.mjs', 'const NON_JOINING', '// one line: names', 'clean')],
    ["a representative (printable)", () => ruleOf('rep.mjs', 'const NON_JOINING', 'function cleanLine(s, max)', 'printable')],
  ]) {
    // S3-RELAY-03
    test(`${side}: 12,000 combining marks are cleaned in well under a second`, () => {
      const f = fn();
      // marks of any script, with or without a letter that keeps a joiner, before either joiner
      for (const s of ['\u0301'.repeat(12000) + '\u200D', '\u0301'.repeat(12000), '\u0301'.repeat(12000) + '\u200C', '\u05B0'.repeat(12000) + '\u200C\u200D', '\u0915' + '\u093F'.repeat(12000) + '\u200D', '\u0301'.repeat(6000) + '\u200D'.repeat(6000)]) {
        const t = Date.now();
        f(s);
        assert.ok(Date.now() - t < 500, `${Date.now() - t} ms`);
      }
    });
  }

  // S3-RELAY-03
  test('a post of 16,000 combining marks does not hold up the relay for others', async () => {
    let posted = false;
    const post = call(R.base, 'POST', '/api/messages', { token: m.alice.token, body: { text: 'a' + '\u0301'.repeat(16000) } }).finally(() => (posted = true));
    // while the relay takes the post in and cleans it, someone else asks it something, again and again
    let worst = 0;
    while (!posted) {
      const t = Date.now();
      assert.ok((await fetch(R.base + '/healthz')).ok);
      worst = Math.max(worst, Date.now() - t);
      await sleep(20);
    }
    await post; // taken or refused: either way, it may not hold up anyone else
    assert.ok(worst < 1000, `/healthz waited ${worst} ms behind one post`);
  });
});

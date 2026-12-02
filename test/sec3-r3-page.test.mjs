// The third security review, round 3: the Sphere's own page (public/index.html as server.mjs serves
// it at its own address, with no console), for join-key viewers and admins who sign in with the
// admin key. Each test states a property that should hold, using only what the stated attacker has:
// a relay on 127.0.0.1 (a free port) and members made with the join key, the page's own functions
// in a sandbox, or Chromium through Playwright, as test/browser-tests.test.mjs runs it:
//   OBYSPHERE_BROWSER_TESTS=1 node --test test/sec3-r3-page.test.mjs
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { KEY, ADMIN, relay, call, tempDir, members, until } from './relay-hardening-helpers.mjs';
import { SCRIPT, fnSource, constSource } from './accessibility-helpers.mjs';
import { loadChromium } from './browser-helpers.mjs';

// a relay of its own for one test, in a temp folder of its own: both gone when the test ends
async function sphere(t, env = {}) {
  const tmp = tempDir('sec3-r3-page');
  let r;
  t.after(async () => {
    await r?.stop();
    tmp.remove();
  });
  r = await relay({ SPHERE_DATA: path.join(tmp.dir, 'data'), ...env }, { tmp: tmp.dir });
  return r;
}

describe('what the Sphere shows everyone with the join key', () => {
  // S3-R3-PAGE-01
  test("the audit log a join-key holder reads never holds another client's network address", async (t) => {
    // behind the one proxy the relay trusts (as on Vercel), each client by the address it connects from
    const r = await sphere(t, { SPHERE_TRUST_PROXY: '1' });
    const m = await members(r.base, ['alice', 'bob']);
    const from = (ip) => ({ 'x-forwarded-for': ip });
    // a viewer whose page still has the join key from before an admin rotated it
    assert.equal((await call(r.base, 'GET', '/api/info', { key: 'join-key-from-before-it-was-rotated-0000', headers: from('203.0.113.7') })).status, 401);
    // a member's Oby still running with the token its owner replaced on another machine
    const rot = await call(r.base, 'POST', '/api/me/token', { token: m.bob.token, body: {} });
    assert.ok(rot.token, JSON.stringify(rot));
    assert.equal((await call(r.base, 'GET', '/api/agents', { token: m.bob.token, headers: from('198.51.100.23') })).status, 401);
    // the operator, mistyping the admin key in Admin sign-in on the Sphere's own page
    assert.equal((await call(r.base, 'GET', '/api/admin/check', { key: KEY, admin: 'admin-key-with-one-letter-wrong-00000', headers: from('2001:db8:77:5::1') })).status, 401);
    // what any join-key holder reads (the page's Audit log and Live log show every detail)
    const seen = await call(r.base, 'GET', '/api/audit?limit=1000', { key: KEY, headers: from('192.0.2.200') });
    assert.equal(seen.status, 200);
    const denied = seen.events.filter((e) => e.type === 'deny');
    assert.ok(denied.length >= 3, `the failed credentials are audited: ${JSON.stringify(denied.map((e) => e.detail))}`);
    for (const addr of ['203.0.113.7', '198.51.100.23', '2001:db8:77:5']) {
      const shown = seen.events.filter((e) => JSON.stringify(e).includes(addr));
      assert.deepEqual(shown.map((e) => e.detail), [], `${addr} is in what everyone with the join key reads`);
    }
  });
});

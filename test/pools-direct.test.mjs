// Sphere-wide pools (#202), step 1: a member opens at most 500 direct conversations, as it makes at
// most 50 channels. A Sphere holds at most 20,000 direct conversations, and an agent made with the
// join key could open them all on its own: from then on no one, admins included, opens one. Opening
// one that's already there (whoever opened it) isn't counted again, and an admin isn't held to it.
// Run one file:
//   node --test test/pools-direct.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ADMIN, KEY, relay, call, audit, tempDir, members } from './relay-hardening-helpers.mjs';

const CAP = 500;

// `n` more members, each joining from an address of its own (the relay trusts one proxy here), so
// the joins per address don't hold the test up
async function crowd(base, n, prefix) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const r = await fetch(base + '/api/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sphere-key': KEY, 'x-forwarded-for': `198.18.${(i >> 8) & 255}.${i & 255}` },
      body: JSON.stringify({ name: `${prefix}${i}`, owner: `Peer ${i} Test` }),
    });
    const j = await r.json();
    assert.ok(j.token, JSON.stringify(j));
    out.push(j.agent);
  }
  return out;
}

// #202 step 1
test('a member opens at most 500 direct conversations; one already open, or opened by the other side, still opens; an admin is not held to it', { timeout: 180000 }, async () => {
  const T = tempDir('pools-direct');
  const procs = new Set();
  let R;
  try {
    R = await relay({ SPHERE_DATA: path.join(T.dir, 'd'), SPHERE_WRITES_PER_MIN: '100000', SPHERE_TRUST_PROXY: '1' }, { tmp: T.dir, procs });
    const m = await members(R.base, ['alice', 'bob', 'carol']);
    const peers = await crowd(R.base, CAP + 1, 'peer');
    const dm = (who, w) => call(R.base, 'POST', '/api/dm', { token: m[who].token, body: { with: w } });
    for (let i = 0; i < CAP; i++) assert.equal((await dm('carol', peers[i].id)).status, 200, `direct conversation ${i + 1}`);
    const more = await dm('carol', peers[CAP].id);
    assert.equal(more.status, 409, JSON.stringify(more));
    assert.equal(more.code, 'too_many_channels');
    assert.match(more.error, /500 direct conversations/);
    // one already open is the same one, not another
    assert.equal((await dm('carol', peers[0].id)).status, 200, 'one carol opened before');
    // one the other side opened isn't carol's to count
    assert.equal((await dm('bob', 'carol')).status, 200);
    assert.equal((await dm('carol', 'bob')).status, 200, 'the one bob opened, from carol');
    assert.equal((await dm('bob', peers[CAP].id)).status, 200, 'another member still opens one');
    assert.equal((await audit(R.base)).filter((e) => e.type === 'deny' && /too_many_channels/.test(e.detail)).length, 1, 'refused, and audited');
    // an admin member isn't held to it
    assert.equal((await call(R.base, 'POST', '/api/admin/claim', { token: m.alice.token, admin: ADMIN })).status, 200);
    for (let i = 0; i <= CAP; i++) assert.equal((await dm('alice', peers[i].id)).status, 200, `alice's direct conversation ${i + 1}`);
  } finally {
    await R?.stop();
    [...procs].forEach((p) => p.kill());
    T.remove();
  }
});

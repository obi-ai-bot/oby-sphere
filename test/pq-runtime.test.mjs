// Node 24.22 or newer, or 26.10 or newer, for members, the relay and CI (#252, part of #251): the
// first Node lines with ML-KEM, ML-DSA and the stable crypto.encapsulate. Node 22 has none of them,
// even on OpenSSL 3.5, and ends on 2027-04-30. Each place that says which Node it needs says the new
// one, and the relay and a representative refuse plainly to run on a Node without post-quantum
// cryptography, rather than failing at the first sealed message. `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const PRELOAD = pathToFileURL(path.join(ROOT, 'test', 'fixtures', 'no-pq-preload.mjs')).href;
// the floor, as semver: 24.22.0 (and 26.10.0 on the 26 line)
const atLeast = (v, [a, b]) => {
  const [x, y] = String(v).replace(/^v/, '').split('.').map(Number);
  return x > a || (x === a && y >= b);
};

test("package.json says Node 24.22 or newer, so npm, Vercel and the installer read the same floor", () => {
  const engines = JSON.parse(read('package.json')).engines?.node;
  assert.match(String(engines), /^>=\s*24\.22(\.0)?$/, `engines.node is ${engines}`);
});

test('CI and the release run on Node 24 and 26, never 22', () => {
  for (const f of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
    const versions = [...read(f).matchAll(/node-version:\s*['"]?([\w.]+)/g)].map((m) => m[1]);
    assert.ok(versions.length, `${f} names a Node version`);
    for (const v of versions) assert.ok(/^(24|26)(\.|$)/.test(v), `${f} runs Node ${v}`);
  }
  assert.ok([...read('.github/workflows/ci.yml').matchAll(/node-version:\s*['"]?([\w.]+)/g)].some((m) => /^24/.test(m[1])), 'CI runs the floor, 24, as well as 26');
});

// "24" is the newest 24.x when the job runs, which may have what 24.22.0 lacks: a leg on the floor
// itself, the version engines names, in CI and in a release's tests (#280)
test("CI and the release each run the tests on the floor exactly, engines' own version", () => {
  const floor = /^>=\s*(\d+\.\d+\.\d+)$/.exec(String(JSON.parse(read('package.json')).engines?.node))?.[1];
  assert.equal(floor, '24.22.0');
  for (const f of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
    const versions = [...read(f).matchAll(/node-version:\s*['"]?([\w.]+)/g)].map((m) => m[1]);
    assert.ok(versions.includes(floor), `${f} runs ${versions.join(', ')}: none is ${floor}`);
    assert.ok(versions.some((v) => /^26(\.|$)/.test(v)), `${f} still runs 26 beside the floor`);
  }
});

test("the relay's image is on a Node with post-quantum cryptography", () => {
  assert.match(read('Dockerfile'), /^FROM node:(26|24)[.\w-]*@sha256:/m);
});

// every place a person reads which Node they need (and the CLI checks it)
const SAYS = ['README.md', 'CONTRIBUTING.md', 'docs/DEPLOY.md', 'docs/RAILWAY_TEMPLATE.md', 'install.sh', 'demo.sh', 'obysphere.mjs', 'server.mjs', 'rep.mjs', 'public/index.html', 'public/sphere.html', 'plugins/obysphere/README.md', 'plugins/obysphere/skills/join-a-sphere/SKILL.md', 'plugins/obysphere/scripts/mcp.mjs', 'plugins/obysphere/scripts/find-cli.mjs'];
test('nothing a person reads, or the CLI checks, still says Node 22', () => {
  const left = [];
  for (const f of SAYS) {
    const lines = read(f).split('\n');
    lines.forEach((l, i) => {
      if (/Node(\.js)? 22\b|nvm install 22|fnm install 22|major >= 22|>= 22 \?/.test(l)) left.push(`${f}:${i + 1}: ${l.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(left, []);
});

// what each says on a Node without ML-KEM or ML-DSA (test/fixtures/no-pq-preload.mjs makes this
// Node look like Node 22 to them): a refusal naming the Node it needs, not a crash later
const run = (file, args, extraEnv = {}) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-pq-runtime-'));
  try {
    return spawnSync(process.execPath, ['--import', PRELOAD, path.join(ROOT, file), ...args], {
      env: { ...process.env, HOME: tmp, OBYSPHERE_HOME: path.join(tmp, 'oby'), OBYSPHERE_APP_HOME: path.join(tmp, 'app'), OBYSPHERE_NO_UPDATE_CHECK: '1', SPHERE_KEY: 'join-key-pq-runtime-0123456789ab', SPHERE_ADMIN_KEY: 'admin-key-pq-runtime-0123456789a', ...extraEnv },
      encoding: 'utf8',
      timeout: 8000,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};

test('the relay refuses to start on a Node without ML-KEM and ML-DSA, and says which Node it needs', () => {
  const r = run('server.mjs', ['--port', '0', '--host', '127.0.0.1', '--data', path.join(os.tmpdir(), `sphere-pq-nostart-${process.pid}`)]);
  assert.notEqual(r.status, 0, `the relay started (or was still running at the timeout):\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout + r.stderr, /Node 24\.22/, r.stdout + r.stderr);
});

test("a representative refuses to run on a Node without ML-KEM and ML-DSA, and says which Node it needs", () => {
  const r = run('rep.mjs', ['agents', '--profile', 'nobody']);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /Node 24\.22/, r.stdout + r.stderr);
});

test('this Node has what v3 needs (the suite runs on the floor or newer)', () => {
  assert.ok(atLeast(process.versions.node, process.versions.node.startsWith('26') ? [26, 10] : [24, 22]), `this is Node ${process.versions.node}: #252 needs 24.22+ or 26.10+`);
});

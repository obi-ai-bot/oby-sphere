// Where the plugin, the image and the release come from (#218): the Claude Code plugin's
// marketplace entry takes the plugin from a release's tag, not from whatever main holds, and the
// release can't be tagged with the entry pinned to another release; CI scans each pull request's
// commits for secrets with gitleaks, at a version Go's checksum database pins; the image installs
// nothing past its pinned base, and Node drops root itself; and Dependabot waits a week before it
// proposes a new release. No network: the files are read, the release's check and the
// entrypoint's program run against temp folders, and the workflows are read, never run.
// `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './docker-image-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const readJson = (f) => JSON.parse(read(f));
const VERSION = readJson('package.json').version;

// ================================================================ the plugin's marketplace entry

// #218: the entry was "./plugins/obysphere", the folder in the marketplace's own clone, which is
// main: whoever added the marketplace got main's plugin at each update, released or not
test('the marketplace takes the plugin from the release tag package.json names, never from main', () => {
  const [entry] = readJson('.claude-plugin/marketplace.json').plugins;
  assert.equal(typeof entry.source, 'object', `a source with a ref, not a folder of the marketplace's clone: ${JSON.stringify(entry.source)}`);
  assert.deepEqual(Object.keys(entry.source).sort(), ['path', 'ref', 'source', 'url']);
  assert.equal(entry.source.source, 'git-subdir');
  assert.equal(entry.source.url, 'https://github.com/obi-ai-bot/oby-sphere.git');
  assert.equal(entry.source.path, 'plugins/obysphere');
  assert.ok(fs.existsSync(path.join(ROOT, entry.source.path, '.claude-plugin', 'plugin.json')), 'the plugin is in that folder');
  // a release's tag: this version's, or for a pre-release, the release before it
  if (VERSION.includes('-')) assert.match(entry.source.ref, /^v\d+\.\d+\.\d+$/, 'a pre-release leaves the plugin on the last release');
  else assert.equal(entry.source.ref, `v${VERSION}`);
});

// #218: the release checks the entry as it checks package.json, before anything is published
test("a release isn't made when the marketplace entry names another tag", { skip: process.platform === 'win32' && 'needs bash' }, async () => {
  const wf = parseYaml(read('.github/workflows/release.yml'));
  const step = wf.jobs.test.steps.find((s) => /package\.json/.test(s.name || ''));
  assert.ok(step, 'the step that checks the tag');
  assert.match(step.name, /marketplace/);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'obysphere-ci-release-'));
  try {
    // the release's checkout: the whole history with its tags (fetch-depth: 0), v0.6.1 the last
    // release and v0.7.0-rc.1 a pre-release after it
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: path.dirname(dir) };
    const git = (...args) => {
      const r = spawnSync('git', ['-c', 'user.name=Alice Test', '-c', 'user.email=alice@example.test', ...args], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    };
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'the last release');
    git('tag', 'v0.6.1');
    git('commit', '-q', '--allow-empty', '-m', 'the pre-release');
    git('tag', 'v0.7.0-rc.1');
    const run = (tag, version, ref) => {
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'obysphere', source: { source: 'git-subdir', url: 'https://github.com/obi-ai-bot/oby-sphere.git', path: 'plugins/obysphere', ref } }] }));
      // as GitHub runs a step's script
      return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], { cwd: dir, env: { ...env, GITHUB_REF_NAME: tag }, encoding: 'utf8' });
    };
    assert.equal(run('v0.7.0', '0.7.0', 'v0.7.0').status, 0, 'the tag, package.json and the entry agree');
    const stale = run('v0.7.0', '0.7.0', 'v0.6.1');
    assert.notEqual(stale.status, 0, 'the entry still on the last release');
    assert.match(stale.stderr, /marketplace/);
    assert.notEqual(run('v0.7.0', '0.6.1', 'v0.7.0').status, 0, 'package.json not bumped');
    assert.equal(run('v0.7.0-rc.1', '0.7.0-rc.1', 'v0.6.1').status, 0, 'a pre-release leaves the plugin on the last release');
    assert.notEqual(run('v0.7.0-rc.1', '0.7.0-rc.1', 'v0.7.0-rc.1').status, 0, 'and never takes it there');
    assert.notEqual(run('v0.7.0-rc.1', '0.7.0-rc.1', 'main').status, 0, 'nor to a branch');
    // Claude Code reads the entry from main: until 0.7.0 ships, its tag isn't there to fetch
    assert.notEqual(run('v0.7.0-rc.1', '0.7.0-rc.1', 'v0.7.0').status, 0, 'nor to the release it leads up to, which has no tag yet');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ================================================================ secrets in pull requests

// #218: .gitleaks.toml was in the repository, but nothing ran gitleaks
test('CI runs gitleaks with the repository\'s config on every pull request, at a version that can\'t be swapped', () => {
  const ci = parseYaml(read('.github/workflows/ci.yml'));
  const jobs = Object.entries(ci.jobs).filter(([, j]) => j.steps.some((s) => /gitleaks/.test(s.run || '')));
  assert.equal(jobs.length, 1, 'one job runs gitleaks');
  const [[, job]] = jobs;
  assert.equal(job.if, "github.event_name == 'pull_request'", 'on pull requests only');
  assert.ok('pull_request' in ci.on);
  // every action pinned to a commit, as everywhere else; the checkout keeps no credentials
  for (const s of job.steps.filter((x) => x.uses)) assert.match(s.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${s.uses} is pinned to a commit`);
  const checkout = job.steps.find((s) => /^actions\/checkout@/.test(s.uses || ''));
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with['fetch-depth'], 0, "the pull request's commits, from its base");
  const step = job.steps.find((s) => /gitleaks/.test(s.run || ''));
  // gitleaks itself: its Go module at an exact version, which Go checks against sum.golang.org
  assert.match(step.env.GITLEAKS_VERSION, /^v\d+\.\d+\.\d+$/);
  assert.match(step.run, /go" install "github\.com\/zricethezav\/gitleaks\/v8@\$GITLEAKS_VERSION"/);
  assert.doesNotMatch(step.run, /GONOSUMDB|GONOSUMCHECK|GOFLAGS=-insecure|GOSUMDB=off|GOPROXY=direct/);
  // the repository's config, every commit of the pull request, nothing printed of what it finds
  assert.match(step.run, /gitleaks" git --config \.gitleaks\.toml --redact /);
  assert.match(step.run, /--log-opts="\$BASE_SHA\.\.\$HEAD_SHA"/);
  assert.equal(step.env.BASE_SHA, '${{ github.event.pull_request.base.sha }}');
  assert.equal(step.env.HEAD_SHA, '${{ github.event.pull_request.head.sha }}');
  assert.doesNotMatch(step.run, /\$\{\{/, 'what the event says reaches the script as variables, never as its text');
  assert.ok(fs.existsSync(path.join(ROOT, '.gitleaks.toml')));
});

// ================================================================ the image

// #218: the image installed su-exec with `apk add`, at whatever version Alpine's index had the day
// it was built, though its base is pinned to a digest
test('the image installs nothing past its pinned base: the entrypoint drops root with Node itself', { skip: process.platform === 'win32' && 'a POSIX entrypoint' }, async () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /^FROM node:\d+-alpine@sha256:[0-9a-f]{64}$/m, 'the base, by digest');
  assert.doesNotMatch(dockerfile, /^\s*RUN\b.*\b(apk|apt-get|apt|curl|wget|npm|pip)\b/m, 'no package fetched while the image is built');
  const entry = read('docker-entrypoint.sh');
  assert.doesNotMatch(entry.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'), /su-exec|gosu|\bsu\b/, 'no program from a package to change user');
  // the root branch: Node takes the user's groups, its group, then the user, before the relay loads
  const m = /exec node -e '([^']+)' -- "\$@"/.exec(entry);
  assert.ok(m, entry);
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'obysphere-ci-entry-')));
  const calls = path.join(dir, 'calls.jsonl');
  // as root would see it, here as anyone: each call recorded instead of made, and the relay, once
  // it loads, records that too
  const stub = `import fs from 'node:fs';
const log = (c) => fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(c) + '\\n');
for (const k of ['initgroups', 'setgid', 'setuid']) process[k] = (...a) => log([k, ...a]);
const listen = (await import('node:net')).Server.prototype.listen;
(await import('node:net')).Server.prototype.listen = function (...a) { log(['listen', process.argv[1]]); return listen.apply(this, a); };
`;
  fs.writeFileSync(path.join(dir, 'stub.mjs'), stub);
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const program = m[1].replaceAll('/app/server.mjs', path.join(ROOT, 'server.mjs'));
  const relay = spawn(process.execPath, ['--import', path.join(dir, 'stub.mjs'), '-e', program, '--', '--port', String(port), '--host', '127.0.0.1', '--data', path.join(dir, 'data')], {
    env: { PATH: process.env.PATH, HOME: dir, SPHERE_KEY: 'join-key-ci-entry-0123456789', SPHERE_ADMIN_KEY: 'admin-key-ci-entry-0123456789', SPHERE_STORE: 'fs' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  relay.stderr.on('data', (d) => (err += d));
  try {
    const end = Date.now() + 15000;
    let ok = false;
    while (!ok && Date.now() < end && relay.exitCode === null) {
      ok = (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok === true;
      if (!ok) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ok, `the relay answers, with the arguments it was given:\n${err}`);
    const seen = fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(seen.slice(0, 3), [['initgroups', 'node', 'node'], ['setgid', 'node'], ['setuid', 'node']]);
    assert.deepEqual(seen.find((c) => c[0] === 'listen'), ['listen', path.join(ROOT, 'server.mjs')], 'the relay, as the main module, after the user changed');
  } finally {
    // the relay stops before its folder goes (it writes there until it does)
    if (relay.exitCode === null && relay.signalCode === null) await new Promise((r) => { relay.once('exit', r); relay.kill(); });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ================================================================ Dependabot

// #218: Dependabot proposed an action's or the base image's new release the week it came out, before
// anyone could notice a release that had been tampered with
test('Dependabot waits a week before it proposes a new release, for every ecosystem', () => {
  const cfg = parseYaml(read('.github/dependabot.yml'));
  assert.deepEqual(cfg.updates.map((u) => u['package-ecosystem']).sort(), ['docker', 'github-actions']);
  for (const u of cfg.updates) {
    assert.ok(u.cooldown, `${u['package-ecosystem']} has a cooldown`);
    assert.ok(Number.isInteger(u.cooldown['default-days']) && u.cooldown['default-days'] >= 7, `${u['package-ecosystem']}: ${JSON.stringify(u.cooldown)}`);
  }
});

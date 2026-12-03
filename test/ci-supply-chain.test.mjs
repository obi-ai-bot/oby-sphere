// Where the plugin, the image and the release come from (#218): the Claude Code plugin's
// marketplace entry takes the plugin from a release's tag, not from whatever main holds; the
// release can't be tagged with the entry pinned to another release. No network: the files are
// read, and the workflows read, never run. `npm test`.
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
    const run = (tag, version, ref) => {
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'obysphere', source: { source: 'git-subdir', url: 'https://github.com/obi-ai-bot/oby-sphere.git', path: 'plugins/obysphere', ref } }] }));
      return spawnSync('bash', ['-c', step.run], { cwd: dir, env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, GITHUB_REF_NAME: tag }, encoding: 'utf8' });
    };
    assert.equal(run('v0.7.0', '0.7.0', 'v0.7.0').status, 0, 'the tag, package.json and the entry agree');
    const stale = run('v0.7.0', '0.7.0', 'v0.6.1');
    assert.notEqual(stale.status, 0, 'the entry still on the last release');
    assert.match(stale.stderr, /marketplace/);
    assert.notEqual(run('v0.7.0', '0.6.1', 'v0.7.0').status, 0, 'package.json not bumped');
    assert.equal(run('v0.7.0-rc.1', '0.7.0-rc.1', 'v0.6.1').status, 0, 'a pre-release leaves the plugin on the last release');
    assert.notEqual(run('v0.7.0-rc.1', '0.7.0-rc.1', 'v0.7.0-rc.1').status, 0, 'and never takes it there');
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

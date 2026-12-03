// What an answer's environment keeps of the owner's (#217): the locale's and XDG's variables by
// their exact names, never whatever else starts LC_ or XDG_. rep.mjs's answeringEnv and ghEnv (gh
// runs for answers too), with what they use, run here as if on this system with an environment of
// the test's. `npm test`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'rep.mjs'), 'utf8');
// answeringEnv and ghEnv as written, with `process` the test's { platform, env }
function envs(env) {
  const fn = (name) => {
    const at = SRC.indexOf(`\nfunction ${name}(`);
    assert.ok(at >= 0, `rep.mjs has function ${name}`);
    return SRC.slice(at, SRC.indexOf('\n}\n', at) + 2);
  };
  const constant = (name) => SRC.split('\n').find((l) => l.startsWith(`const ${name} =`)) || '';
  const code = [constant('API_KEY_VARS'), constant('WINDOWS_ENV'), ...['truthyEnv', 'fullPath', 'childEnv', 'answeringEnv', 'ghEnv'].map(fn)].join('\n');
  return new Function('process', `${code}\nreturn { answeringEnv, ghEnv };`)({ platform: 'linux', env });
}

describe("an answer's environment", () => {
  // #217: LC_[A-Z_]+ and XDG_[A-Z_]+ let through any variable named so: ssh passes LC_* on by
  // default on many systems, so people send tokens that way (LC_GITHUB_TOKEN), and a desktop
  // session sets XDG_ variables of its own
  test('keeps the locale and XDG base directories by their exact names, and nothing else named LC_ or XDG_', () => {
    const owner = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/alice',
      LANG: 'en_GB.UTF-8',
      LC_ALL: 'en_GB.UTF-8',
      LC_TIME: 'en_GB.UTF-8',
      LC_MESSAGES: 'C',
      XDG_CONFIG_HOME: '/home/alice/.config',
      XDG_CACHE_HOME: '/home/alice/.cache',
      XDG_RUNTIME_DIR: '/run/user/1000',
      LC_GITHUB_TOKEN: 'ghp_from-the-owners-ssh-session',
      LC_SECRET: 'carried over ssh',
      XDG_SESSION_COOKIE: 'a desktop session cookie',
      XDG_VAULT_TOKEN: 'hvs.not-a-base-directory',
    };
    const { answeringEnv, ghEnv } = envs(owner);
    for (const [who, env] of [['claude', answeringEnv('claude')], ['codex', answeringEnv('codex')], ['cursor', answeringEnv('cursor')], ['a command instrument', answeringEnv('command')], ['gh', ghEnv()]]) {
      for (const k of ['LANG', 'LC_ALL', 'LC_TIME', 'LC_MESSAGES', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']) assert.equal(env[k], owner[k], `${who} keeps ${k}`);
      for (const k of ['LC_GITHUB_TOKEN', 'LC_SECRET', 'XDG_SESSION_COOKIE', 'XDG_VAULT_TOKEN']) assert.ok(!(k in env), `${who} never gets ${k}`);
    }
  });
});

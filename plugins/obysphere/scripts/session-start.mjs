#!/usr/bin/env node
// The plugin's SessionStart hook: what waits for you in your Sphere.
//
// It runs `obysphere inbox --hook`, which prints one JSON object
// (hookSpecificOutput.additionalContext for Claude, systemMessage for you, such as
// "2 asks wait for you"), and passes it on as it is. When the CLI or a profile is
// missing (there are several and OBYSPHERE_PROFILE doesn't pick one, or it names one
// this computer doesn't have), the command fails, prints anything but one JSON
// object, or hasn't finished within 5 seconds, it prints nothing and exits 0: a
// session never waits on the Sphere, and an error never lands in Claude's context.
//
// No dependencies.

import { spawn } from 'node:child_process';
import { findCli, hasProfile, profileUnclear, profileMissing, nodeOk, cliCommand } from './find-cli.mjs';

// 5 seconds at most (tests may make it shorter, never longer)
const LIMIT_MS = Math.min(5000, Math.max(50, Number(process.env.OBYSPHERE_HOOK_TIMEOUT_MS) || 5000));
const MAX_OUT = 256 * 1024;

const AGY = process.argv.slice(2).includes('--antigravity');
let done = false;
const quiet = () => {
  if (done) return;
  done = true;
  if (AGY) process.stdout.write('{}\n', () => process.exit(0));
  else process.exit(0);
};

function main() {
  try {
    const cli = findCli();
    if (!cli || (cli.rep && !nodeOk()) || !hasProfile() || profileUnclear() || profileMissing()) return quiet();
    const { cmd, args, shell } = cliCommand(cli, ['inbox', '--hook']);
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], shell, windowsHide: true });
    const stop = () => {
      try {
        child.kill('SIGKILL');
      } catch {}
      quiet();
    };
    const timer = setTimeout(stop, LIMIT_MS);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      if (out.length > MAX_OUT) stop();
    });
    child.on('error', quiet);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (done) return;
      if (code !== 0) return quiet();
      const text = out.trim();
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        return quiet();
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return quiet();
      if (AGY) {
        const msg = typeof value.hookSpecificOutput?.additionalContext === 'string' && value.hookSpecificOutput.additionalContext.trim()
          ? value.hookSpecificOutput.additionalContext.trim()
          : typeof value.systemMessage === 'string' && value.systemMessage.trim()
            ? value.systemMessage.trim()
            : '';
        if (!msg) return quiet();
        done = true;
        process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: msg } }] }) + '\n', () => process.exit(0));
        return;
      }
      done = true;
      process.stdout.write(text + '\n', () => process.exit(0));
    });
  } catch {
    quiet();
  }
}

main();

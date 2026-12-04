// What the docs say of the post-quantum cut stays true (#257, #281). No doc says the Sphere is FIPS
// 140-validated, which nothing here is; docs/POST-QUANTUM.md names the second suite, with the same
// signatures as the code's suite, what it waits for and what switches to it, and keeps a dated watch
// list; the runbook for the cut, docs/CUT-0.8.0.md, names only commands the CLI has, no deployment's
// address, and says the admin key can't be rotated while the relay refuses any other key. `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const exists = (f) => fs.existsSync(path.join(ROOT, f));
const docs = () => [
  ...['README.md', 'SECURITY.md', 'API.md', 'SETTINGS.md', 'INSTRUMENTS.md', 'CONTRIBUTING.md', 'CHANGELOG.md'].filter(exists),
  ...['docs', 'changes'].filter(exists).flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.md')).map((f) => `${d}/${f}`)),
];
// a section of a Markdown file: from its heading to the next heading of the same level or higher
function section(md, heading) {
  const level = /^#+/.exec(heading)[0].length;
  const at = md.indexOf(`\n${heading}\n`);
  if (at < 0) return null;
  const rest = md.slice(at + heading.length + 2);
  const end = rest.search(new RegExp(`^#{1,${level}} `, 'm'));
  return end < 0 ? rest : rest.slice(0, end);
}
const tableRows = (s) => s.split('\n').filter((l) => /^\|/.test(l)).slice(2).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()));

test('no doc says the Sphere is, or can be, FIPS 140-validated', () => {
  // a sentence, outside quotes, that says FIPS 140 and validated, certified or compliant, unnegated
  const claim = (s) => {
    const own = s.replace(/"[^"]*"|“[^”]*”/g, '');
    return /FIPS[ -]?140/i.test(own) && /validat|certif|complian/i.test(own) && !/\b(?:isn't|is not|doesn't|does not|not in|hasn't|whether|no|never|nothing)\b/i.test(own);
  };
  const claims = [];
  for (const f of docs())
    read(f).split('\n').forEach((line, i) => {
      for (const sentence of line.split(/(?<=[.:;])\s+/)) if (claim(sentence)) claims.push(`${f}:${i + 1}: ${sentence.trim()}`);
    });
  assert.deepEqual(claims, []);
  // as the note said it before
  assert.ok(claim('Every part is NIST-approved, so the whole can be FIPS 140-validated.'));
  assert.ok(!claim('The Sphere isn\'t a FIPS 140-validated module.'));
  assert.ok(!claim('No doc says the Sphere is FIPS 140-validated;'));
});

test('docs/POST-QUANTUM.md names the second suite: the same signatures, HQC, what it waits for and what switches to it (#281)', () => {
  const s = section(read('docs/POST-QUANTUM.md'), '### The second suite (#281)');
  assert.ok(s, 'no "The second suite (#281)" section');
  const name = /```\n([A-Z0-9+-]+)\n```/.exec(s)?.[1];
  assert.ok(name, 'the suite is named in a block of its own');
  assert.match(name, /^HQC\d+-P384\+/);
  const suite = /^const SUITE = '([^']+)';$/m.exec(read('rep.mjs'))?.[1];
  assert.ok(suite);
  assert.equal(name.split('+')[1], suite.split('+')[1], 'the same signatures as the suite in use');
  for (const w of ['FIPS 207', 'OpenSSL', 'Node', 'P-384', 'ML-KEM-1024', 'ML-DSA-87', 'SLH-DSA']) assert.ok(s.includes(w), `it says nothing of ${w}`);
});

test('docs/POST-QUANTUM.md keeps a dated watch list', () => {
  const s = section(read('docs/POST-QUANTUM.md'), '### Watch list');
  assert.ok(s, 'no "Watch list" section');
  const rows = tableRows(s);
  assert.ok(rows.length >= 6, `${rows.length} rows`);
  const today = new Date().toISOString().slice(0, 10);
  for (const r of rows) {
    assert.equal(r.length, 4, r.join(' | '));
    assert.match(r[2], /^\d{4}-\d{2}-\d{2}$/, `"${r[0]}": last checked ${r[2]}`);
    assert.ok(r[2] <= today, `"${r[0]}": checked in the future, ${r[2]}`);
    assert.ok(r[3].length > 0, `"${r[0]}": where it stood`);
  }
  const all = rows.map((r) => r[0]).join('\n');
  for (const w of ['P-384', 'ML-KEM-1024', 'FIPS 207', 'GitHub']) assert.ok(all.includes(w), `nothing watches ${w}`);
});

// the CLI's commands, from obysphere.mjs's usage: each as its literal words ("admin audit verify")
function cliCommands() {
  const usage = read('obysphere.mjs');
  const out = new Set();
  for (const m of usage.matchAll(/^ {2}obysphere (.+)$/gm)) {
    const line = m[1].replace(/\s{3,}.*$/, '').replace(/\[[^\]]*\]/g, ' ').replace(/"[^"]*"/g, ' ');
    const alts = line.split('|').map((a) => a.trim().split(/\s+/).filter((w) => w && !/^[<[-]/.test(w)));
    const prefix = alts[0].length > 1 ? alts[0].slice(0, 1) : [];
    alts.forEach((words, i) => words.length && out.add((i && prefix.length && words[0] !== prefix[0] ? [...prefix, ...words] : words).join(' ')));
  }
  return out;
}

test('the runbook for the cut names only commands the CLI has', () => {
  assert.ok(exists('docs/CUT-0.8.0.md'), 'no docs/CUT-0.8.0.md');
  const md = read('docs/CUT-0.8.0.md').replace(/<!--[\s\S]*?-->/g, '');
  const cli = cliCommands();
  assert.ok(cli.has('token rotate') && cli.has('admin rotate-key') && cli.has('admin audit verify'), [...cli].join(', '));
  const named = [...md.matchAll(/`obysphere ([^`]+)`/g)].map((m) => m[1].split(/\s+/).filter((w, i, a) => !a.slice(0, i + 1).some((x) => /^[<[-]/.test(x))).join(' '));
  assert.ok(named.length >= 6, named.join(', '));
  for (const c of named) assert.ok(cli.has(c), `obysphere ${c} isn't a command (obysphere.mjs's usage)`);
  for (const c of ['token rotate', 'admin rotate-key', 'admin audit verify', 'admin audit export', 'doctor', 'update']) assert.ok(named.includes(c), `the runbook doesn't say obysphere ${c}`);
});

test("the runbook names no deployment's address, and says the admin key can't be rotated while the relay refuses another", () => {
  const md = read('docs/CUT-0.8.0.md');
  assert.deepEqual(md.match(/https?:\/\/\S+|[\w-]+\.(?:vercel\.app|up\.railway\.app|upstash\.io)\b/gi) || [], []);
  assert.match(md, /admin key[^.]*can't be rotated/i);
  assert.match(read('server.mjs'), /That admin key isn't this Sphere's: it doesn't match the stored hash/);
  for (const step of ['## Before', '## The cut', '## After, the same day']) assert.ok(md.includes(`\n${step}\n`), step);
});

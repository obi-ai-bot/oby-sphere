// The inventory of cryptography stays true (part of #257). SECURITY.md's table, "Cryptography: what
// this Sphere uses, and where", names every algorithm the code uses and the files that use it. This
// reads rep.mjs, server.mjs, obysphere.mjs, the plugin's scripts, api/ and scripts/ (the release's
// signing, #275) for what they hand
// node:crypto (createHash, createHmac, hkdf, createCipheriv, createECDH, sign and verify, key types,
// WebCrypto) and for every string that is an algorithm's name, and fails on an algorithm the table
// doesn't list, on a row no code uses, and on a file the row's "where" leaves out or names wrongly.
// An algorithm named by a variable can't be read here, so it fails too. `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const HEADING = '## Cryptography: what this Sphere uses, and where';

function sources() {
  const dir = (d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.mjs')).sort().map((f) => `${d}/${f}`);
  return ['rep.mjs', 'server.mjs', 'obysphere.mjs', ...dir('plugins/obysphere/scripts'), ...dir('api'), ...dir('scripts')];
}

// a string that is, whole, an algorithm's name (Node's, OpenSSL's, WebCrypto's or a label's)
const ALG = /^(?:sha-?(?:1|224|256|384|512)(?:[-/](?:224|256))?|sha3-\d+|shake\d+|md[245]|ripemd-?\d+|blake2[bs]\d*|sm[34]|aes(?:-\d+)?-(?:gcm|cbc|ctr|ecb|ofb|cfb|kw|ocb|ccm|xts)\w*|chacha20(?:-poly1305)?|des(?:-ede3?)?(?:-cbc|-ecb)?|rc[245]|bf|x25519|x448|ed25519|ed448|secp\d+[rk]1|prime\d+v1|brainpoolp\d+[rt]1|p-(?:192|224|256|384|521)|ml-?kem-?\d+[\w+-]*|ml-?dsa-?\d+[\w+-]*|slh-?dsa[\w-]*|compsig-[\w-]+|x25519mlkem768|secp\d+r1mlkem\d+|rsa(?:-pss|-oaep|ssa-pkcs1-v1_5)?|dsa|dh|ecdh|ecdsa|hkdf|pbkdf2|scrypt|hmac|hqc-?\d*|argon2\w*|ec|okp)$/i;
const CURVES = new Map(Object.entries({ 'p-256': 'P-256', prime256v1: 'P-256', secp256r1: 'P-256', 'p-384': 'P-384', secp384r1: 'P-384', 'p-521': 'P-521', secp521r1: 'P-521', secp256k1: 'secp256k1' }));
const curve = (s) => CURVES.get(String(s).toLowerCase());
const hashName = (h) => {
  const s = String(h).toLowerCase();
  let m;
  if ((m = /^sha-?(\d+)$/.exec(s))) return `SHA-${m[1]}`;
  if ((m = /^sha3-(\d+)$/.exec(s))) return `SHA3-${m[1]}`;
  if ((m = /^shake(\d+)$/.exec(s))) return `SHAKE${m[1]}`;
  return s.toUpperCase();
};
// what a name stands for: `all` must each be in the table; `any` needs one of them (a curve alone
// is used by ECDH or ECDSA)
function meaning(lit) {
  const s = lit.toLowerCase();
  const fixed = {
    'mlkem1024-p384': { all: ['ML-KEM-1024', 'ECDH P-384'] },
    'mlkem1024-p384+mldsa87-ecdsa-p384': { all: ['ML-KEM-1024', 'ECDH P-384', 'ML-DSA-87', 'ECDSA P-384'] },
    'compsig-mldsa87-ecdsa-p384-sha512': { all: ['ML-DSA-87', 'ECDSA P-384', 'SHA-512'] },
    'aes-256-gcm': { all: ['AES-256-GCM'] },
    'slh-dsa-shake-256s': { all: ['SLH-DSA-SHAKE-256s'] }, // FIPS 205 spells its last letter small (the "s" of small signatures)
    x25519mlkem768: { all: ['TLS'] },
    ec: { all: [] }, // a key type: its curve is a name of its own
    okp: { all: [] },
  };
  if (Object.hasOwn(fixed, s)) return fixed[s];
  if (curve(s)) return { any: [`ECDH ${curve(s)}`, `ECDSA ${curve(s)}`], as: curve(s) };
  let m;
  if ((m = /^ml-?kem-?(\d+)$/.exec(s))) return { all: [`ML-KEM-${m[1]}`] };
  if ((m = /^ml-?dsa-?(\d+)$/.exec(s))) return { all: [`ML-DSA-${m[1]}`] };
  if (/^(?:sha|shake)/.test(s)) return { all: [hashName(s)] };
  return { all: [lit.toUpperCase()] };
}

// Reads one file. Returns found: Map(name → Set(file)), anyOf: [{ names, as, file }], errors
export function scan(file, src, out = { found: new Map(), anyOf: [], errors: [] }) {
  const use = (name, f = file) => (out.found.get(name) || out.found.set(name, new Set()).get(name)).add(f);
  const code = src.replace(/^[ \t]*\/\/.*$/gm, ''); // whole-line comments are prose
  const at = (i) => `${file}:${code.slice(0, i).split('\n').length}`;
  // node:crypto's functions this file calls bare, from `import { … } from 'node:crypto'` or `const { … } = crypto`
  const bare = new Set();
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?crypto['"]|const\s*\{([^}]*)\}\s*=\s*crypto\b/g))
    for (const n of (m[1] || m[2]).split(',')) bare.add(n.trim().split(/\s+as\s+/).pop());
  const call = (fn) => new RegExp(`(?:\\bcrypto\\s*\\.\\s*${fn}${bare.has(fn) ? `|(?<![\\w.$])${fn}` : ''})\\s*\\(\\s*`, 'g');
  const lit = /^(['"`])([^'"`$\\]*)\1/;
  const arg = (fn, then) => {
    for (const m of code.matchAll(call(fn))) {
      const rest = code.slice(m.index + m[0].length);
      const l = lit.exec(rest);
      if (l) then(l[2], m.index);
      else if (/^null\b/.test(rest) && (fn === 'sign' || fn === 'verify')) continue; // the key says the algorithm
      else out.errors.push(`${at(m.index)}: ${fn}() names its algorithm by a variable, which this test can't read`);
    }
  };
  for (const fn of ['createHash', 'hash']) arg(fn, (a) => use(hashName(a)));
  arg('createHmac', (a) => use(`HMAC-${hashName(a)}`));
  for (const fn of ['hkdf', 'hkdfSync']) arg(fn, (a) => use(`HKDF-${hashName(a)}`));
  for (const fn of ['pbkdf2', 'pbkdf2Sync']) arg(fn, () => use('PBKDF2'));
  for (const fn of ['scrypt', 'scryptSync']) if (call(fn).test(code)) use('scrypt');
  for (const fn of ['argon2', 'argon2Sync']) arg(fn, (a) => use(a.toUpperCase()));
  for (const [fns, name] of [[['createDiffieHellman', 'createDiffieHellmanGroup', 'getDiffieHellman', 'diffieHellman'], 'Diffie-Hellman'], [['publicEncrypt', 'privateDecrypt', 'privateEncrypt', 'publicDecrypt'], 'RSA']])
    for (const fn of fns) if (call(fn).test(code)) use(name);
  for (const fn of ['createCipheriv', 'createDecipheriv', 'generateKeyPairSync', 'generateKeyPair', 'generateKeySync', 'generateKey', 'createSign', 'createVerify'])
    arg(fn, (a) => meaning(a).all?.forEach((n) => use(n)));
  arg('createECDH', (a) => use(`ECDH ${curve(a) || a}`));
  // sign and verify with a digest: ECDSA on the one curve this file names (null: the key's own algorithm)
  const curves = new Set([...code.matchAll(/(['"])([\w-]+)\1/g)].map((m) => curve(m[2])).filter(Boolean));
  for (const fn of ['sign', 'verify'])
    arg(fn, (a, i) => {
      use(hashName(a));
      if (curves.size === 1) use(`ECDSA ${[...curves][0]}`);
      else out.errors.push(`${at(i)}: ${fn}('${a}') with ${curves.size ? 'more than one curve' : 'no curve'} named in this file: say which algorithm it is`);
    });
  for (const m of code.matchAll(/\b(?:subtle|webcrypto)\b/g)) out.errors.push(`${at(m.index)}: WebCrypto, which the inventory doesn't cover: list what it uses, and teach this test to read it`);
  for (const fn of ['randomBytes', 'randomUUID', 'randomInt', 'randomFillSync', 'randomFill', 'getRandomValues']) if (call(fn).test(code)) use('CSPRNG');
  if (/\bfetch\s*\(|\btls\s*\.\s*connect\s*\(|\bhttps\s*\.\s*(?:request|get)\s*\(/.test(code)) use('TLS');
  // every string that is an algorithm's name, wherever it's used
  for (const m of code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
    if (!ALG.test(m[2])) continue;
    const mean = meaning(m[2]);
    if (mean.any) out.anyOf.push({ names: mean.any, as: mean.as, file });
    else mean.all.forEach((n) => use(n));
  }
  return out;
}

// The table under HEADING: Map(name → the files its "where" names, of those scanned). A row's name is
// the first cell's **bold** words
export function tableOf(md, files) {
  const at = md.indexOf(`\n${HEADING}\n`);
  if (at < 0) return null;
  const section = md.slice(at + 1).split(/\n## /)[0];
  const rows = section.split('\n').filter((l) => /^\|/.test(l)).slice(2);
  const t = new Map();
  for (const row of rows) {
    const cells = row.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
    const name = /\*\*([^*]+)\*\*/.exec(cells[0] || '')?.[1];
    if (!name) continue;
    const where = new Set([...(cells.slice(1).join(' ').matchAll(/`([^`]+)`/g))].map((m) => m[1]).filter((f) => files.includes(f)));
    t.set(name, where);
  }
  return t;
}

export function compare(scanned, table) {
  const unlisted = [];
  const unused = [];
  const where = [];
  for (const [name, files] of scanned.found) {
    if (!table.has(name)) unlisted.push(`${name} (${[...files].join(', ')})`);
    else {
      const said = table.get(name);
      for (const f of files) if (!said.has(f)) where.push(`${name}: used in ${f}, which its row doesn't name`);
      for (const f of said) if (!files.has(f)) where.push(`${name}: its row names ${f}, which doesn't use it`);
    }
  }
  for (const a of scanned.anyOf) if (!a.names.some((n) => table.has(n))) unlisted.push(`${a.as} (${a.file}), as ${a.names.join(' or ')}`);
  for (const name of table.keys()) if (!scanned.found.has(name)) unused.push(name);
  return { unlisted: [...new Set(unlisted)].sort(), unused: unused.sort(), where: [...new Set(where)].sort(), errors: scanned.errors };
}

function scanAll(files = sources(), text = read) {
  const out = { found: new Map(), anyOf: [], errors: [] };
  for (const f of files) scan(f, text(f), out);
  return out;
}

test("SECURITY.md's table lists every algorithm the code uses, where it's used, and nothing else", () => {
  const files = sources();
  const table = tableOf(read('SECURITY.md'), files);
  assert.ok(table, `SECURITY.md has no "${HEADING.slice(3)}" section`);
  assert.ok(table.size >= 10, `its table has ${table.size} rows`);
  const r = compare(scanAll(files), table);
  assert.deepEqual(r.errors, [], 'calls this test cannot read');
  assert.deepEqual(r.unlisted, [], 'algorithms the code uses that the table does not list');
  assert.deepEqual(r.unused, [], 'rows of the table that no code uses');
  assert.deepEqual(r.where, [], "rows whose files aren't the ones that use them");
});

test('the check fails on an algorithm the table does not list', () => {
  const files = sources();
  const table = tableOf(read('SECURITY.md'), files);
  assert.ok(table);
  const extra = [
    ["createHash('md5')", 'MD5'],
    ["crypto.createHmac('sha512', k)", 'HMAC-SHA-512'],
    ["crypto.hkdfSync('sha512', a, b, c, 32)", 'HKDF-SHA-512'],
    ["crypto.generateKeyPairSync('x25519')", 'X25519'],
    ["crypto.createCipheriv('chacha20-poly1305', k, iv)", 'CHACHA20-POLY1305'],
    ["const kem = 'ML-KEM-768';", 'ML-KEM-768'],
    ["crypto.createECDH('prime256v1')", 'ECDH P-256'],
    ["crypto.scryptSync(p, s, 32)", 'scrypt'],
    ["crypto.hash('sha1', data)", 'SHA-1'],
    ["crypto.argon2Sync('argon2id', params)", 'ARGON2ID'],
    ["crypto.getDiffieHellman('modp14')", 'Diffie-Hellman'],
    ["crypto.publicEncrypt(key, data)", 'RSA'],
  ];
  for (const [line, name] of extra) {
    const r = compare(scanAll(files, (f) => read(f) + (f === 'rep.mjs' ? `\n${line}\n` : '')), table);
    assert.ok(r.unlisted.some((u) => u.startsWith(`${name} `)), `${line}: ${JSON.stringify(r.unlisted)}`);
  }
  // a curve the table has no row for, alone, as a JWK or a key's curve names it
  const p256 = compare(scanAll(files, (f) => read(f) + (f === 'server.mjs' ? "\nconst k = { crv: 'P-256' };\n" : '')), table);
  assert.ok(p256.unlisted.some((u) => u.startsWith('P-256 ')), JSON.stringify(p256.unlisted));
  // an algorithm by a variable, and WebCrypto, can't be read: both fail
  const dyn = compare(scanAll(files, (f) => read(f) + (f === 'obysphere.mjs' ? '\nconst h = createHash(alg);\nconst d = crypto.hash(alg, x);\nawait crypto.subtle.digest(x, y);\n' : '')), table);
  assert.equal(dyn.errors.length, 3, JSON.stringify(dyn.errors));
});

test('the check fails on a row no code uses, and on a row that names the wrong files', () => {
  const files = sources();
  const md = read('SECURITY.md');
  const at = md.indexOf(`\n${HEADING}\n`);
  assert.ok(at >= 0);
  // a row added for an algorithm nothing uses
  const head = md.indexOf('\n|', at);
  const sep = md.indexOf('\n', md.indexOf('\n', head + 1) + 1);
  const withRow = md.slice(0, sep) + '\n| **SHA-1** | nothing | `rep.mjs` | |' + md.slice(sep);
  assert.deepEqual(compare(scanAll(files), tableOf(withRow, files)).unused, ['SHA-1']);
  // the code stops using one the table lists: SHAKE256 taken out of rep.mjs
  const without = compare(scanAll(files, (f) => read(f).replace(/'shake256'/g, "'sha256'")), tableOf(md, files));
  assert.deepEqual(without.unused, ['SHAKE256']);
  // a row that leaves out a file that uses it, or names one that doesn't
  const table = tableOf(md, files);
  const short = new Map(table);
  short.set('AES-256-GCM', new Set());
  assert.ok(compare(scanAll(files), short).where.some((w) => w.startsWith('AES-256-GCM: used in rep.mjs')));
  const wide = new Map(table);
  wide.set('SHAKE256', new Set([...table.get('SHAKE256'), 'obysphere.mjs']));
  assert.ok(compare(scanAll(files), wide).where.some((w) => w === "SHAKE256: its row names obysphere.mjs, which doesn't use it"));
});

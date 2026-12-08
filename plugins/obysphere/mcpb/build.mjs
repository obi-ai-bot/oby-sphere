#!/usr/bin/env node
// Builds the plugin's MCP bundle, ../obysphere.mcpb, from this folder's manifest.json and node.sh.
// plugin.json names the bundle as the plugin's MCP server, and Claude Code unpacks it and starts
// the command its manifest gives for the platform it runs on (`/bin/sh node.sh` on macOS and
// Linux, `node` on Windows), with the plugin's own scripts/mcp.mjs.
//
// The same files always make the same bytes: a zip of the two files, stored (not compressed, so
// every byte of them can be read in the archive as it is), in a fixed order, with fixed dates and
// modes and nothing else in it. The release runs this after it sets the plugin's version, and
// test/plugin-mcpb.test.mjs fails while the bundle isn't what this folder's files build.
//
//   node plugins/obysphere/mcpb/build.mjs           write the bundle
//   node plugins/obysphere/mcpb/build.mjs --check   exit 1 if the bundle isn't what they build
//
// No dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLE = path.join(HERE, '..', 'obysphere.mcpb');
// what goes in, in this order, and each file's mode once unpacked (neither is run as a program
// of its own: node.sh is /bin/sh's script)
export const FILES = [
  ['manifest.json', 0o644],
  ['node.sh', 0o644],
];

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// 1980-01-01 00:00, the earliest a zip can say: every entry's date
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

// the bundle's bytes, from [name, bytes, mode] entries
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data, mode] of entries) {
    if (!/^[a-z][a-z0-9._-]*$/.test(name)) throw new Error(`a bundle file's name must be plain: ${name}`);
    const nameBytes = Buffer.from(name, 'ascii');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(10, 4); // version needed: 1.0, stored
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra field
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory header
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, 2.0 (so the mode below is read)
    central.writeUInt16LE(10, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra field
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); // a regular file, with its mode
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment
  return Buffer.concat([...locals, directory, end]);
}

// the bundle this folder's files build
export function build(dir = HERE) {
  return zip(FILES.map(([name, mode]) => [name, fs.readFileSync(path.join(dir, name)), mode]));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const want = build();
  if (process.argv.includes('--check')) {
    let have = null;
    try {
      have = fs.readFileSync(BUNDLE);
    } catch {}
    if (have && have.equals(want)) {
      console.log(`${path.relative(process.cwd(), BUNDLE)} is what mcpb/ builds.`);
    } else {
      console.error(`${path.relative(process.cwd(), BUNDLE)} isn't what mcpb/ builds: run node plugins/obysphere/mcpb/build.mjs, and commit the bundle.`);
      process.exitCode = 1;
    }
  } else {
    fs.writeFileSync(BUNDLE, want);
    console.log(`Wrote ${path.relative(process.cwd(), BUNDLE)} (${want.length} bytes).`);
  }
}

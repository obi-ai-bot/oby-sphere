// How Claude Code reads the plugin's MCP server, written out as read in its 2.1.334 bundle (macOS
// arm64, with `strings`; it was never run for this), for test/plugin-mcpb.test.mjs and the other
// plugin tests. Nothing here comes from plugins/obysphere/mcpb/build.mjs, so the bundle is checked
// against a reader of its own.
//
// - unzip(): its MCPB reader. The end of central directory, then each central entry and its local
//   header; a stored entry's sizes must agree; stored and deflated entries only; a Unix entry's
//   mode comes from the high half of its external attributes, and only an executable one is set
//   on the unpacked file.
// - mcpConfig(): @anthropic-ai/mcpb's getMcpConfigForManifest as Claude Code embeds it. The
//   platform is compiled in: the macOS build reads `"darwin" in platform_overrides`, and an
//   override's command, args and env each replace the base's when given. Then ${__dirname} (the
//   unpacked bundle), ${pathSeparator}, ${/}, ${HOME}, ${DESKTOP}, ${DOCUMENTS}, ${DOWNLOADS} and
//   ${user_config.*} are filled in, and nothing else.
// - pluginServers(): a plugin's MCP servers: .mcp.json, then plugin.json's mcpServers over it (a
//   .mcpb path names one server, by its manifest's name), and in every stdio server's command and
//   args ${CLAUDE_PLUGIN_ROOT} is the plugin's folder, and CLAUDE_PLUGIN_ROOT is in its env.
// - The hooks name a plugin's server plugin:<plugin's name>:<the server's name>.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const u16 = (b, i) => b.readUInt16LE(i);
const u32 = (b, i) => b.readUInt32LE(i);

export function unzip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--)
    if (u32(buf, i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new Error('no end of central directory');
  const count = u16(buf, end + 8);
  let at = u32(buf, end + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (u32(buf, at) !== 0x02014b50) throw new Error('not a central directory entry');
    const madeBy = u16(buf, at + 4);
    const flags = u16(buf, at + 8);
    const method = u16(buf, at + 10);
    const crc = u32(buf, at + 16);
    const csize = u32(buf, at + 20);
    const size = u32(buf, at + 24);
    const nameLen = u16(buf, at + 28);
    const extraLen = u16(buf, at + 30);
    const commentLen = u16(buf, at + 32);
    const attrs = u32(buf, at + 38);
    const offset = u32(buf, at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    if (u32(buf, offset) !== 0x04034b50) throw new Error(`${name}: no local header`);
    const start = offset + 30 + u16(buf, offset + 26) + u16(buf, offset + 28);
    const raw = buf.subarray(start, start + csize);
    if (method === 0 && csize !== size) throw new Error(`${name}: stored entry size mismatch`);
    if (method !== 0 && method !== 8) throw new Error(`${name}: unsupported compression method ${method}`);
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
    if (zlib.crc32(data) !== crc) throw new Error(`${name}: CRC doesn't match`);
    entries.push({ name, data, method, flags, madeBy, attrs, mode: madeBy >> 8 === 3 ? (attrs >>> 16) & 0xffff : 0, extraLen, commentLen, local: offset });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, comment: u16(buf, end + 20), directoryEnd: at, end };
}

// unpacked as Claude Code does: each file under the folder, its mode set only when executable
export function unpack(buf, dir) {
  for (const e of unzip(buf).entries) {
    if (e.name.endsWith('/')) continue;
    const to = path.join(dir, e.name);
    if (!to.startsWith(dir + path.sep)) throw new Error(`${e.name} leaves the folder`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, e.data);
    if (e.mode & 0o111) fs.chmodSync(to, e.mode & 0o755);
  }
  return dir;
}

// the MCP server config a bundle's manifest gives on one platform ('darwin', 'linux', 'win32')
export function mcpConfig(manifest, { platform, dirname, home = os.homedir() }) {
  const c = manifest.server?.mcp_config;
  if (!c) return undefined;
  const s = { ...c };
  if (c.platform_overrides && platform in c.platform_overrides) {
    const p = c.platform_overrides[platform];
    s.command = p.command || s.command;
    s.args = p.args || s.args;
    s.env = p.env || s.env;
  }
  const vars = { __dirname: dirname, pathSeparator: '/', '/': '/', HOME: home, DESKTOP: path.join(home, 'Desktop'), DOCUMENTS: path.join(home, 'Documents'), DOWNLOADS: path.join(home, 'Downloads') };
  const fill = (v) => {
    if (typeof v === 'string') {
      let out = v;
      for (const [k, r] of Object.entries(vars)) out = out.split('${' + k + '}').join(r);
      return out;
    }
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  return fill(s);
}

// the plugin's MCP servers on one platform, by their names; a bundle is unpacked into `unpackTo`
export function pluginServers(pluginDir, { platform = process.platform, unpackTo, home } = {}) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(pluginDir, f), 'utf8'));
  let servers = {};
  if (fs.existsSync(path.join(pluginDir, '.mcp.json'))) {
    const m = read('.mcp.json');
    servers = { ...servers, ...(m.mcpServers || m) };
  }
  const specs = [read('.claude-plugin/plugin.json').mcpServers ?? []].flat();
  for (const spec of specs) {
    if (typeof spec !== 'string') servers = { ...servers, ...spec };
    else if (/\.(mcpb|dxt)$/.test(spec)) {
      const bytes = fs.readFileSync(path.join(pluginDir, spec));
      const dir = unpack(bytes, fs.mkdtempSync(path.join(unpackTo, 'mcpb-')));
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      servers = { ...servers, [manifest.name]: { ...mcpConfig(manifest, { platform, dirname: dir, home }), unpacked: dir } };
    } else {
      const m = read(spec);
      servers = { ...servers, ...(m.mcpServers || m) };
    }
  }
  const root = (v) => (typeof v === 'string' ? v.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginDir) : v);
  return Object.fromEntries(Object.entries(servers).map(([name, s]) => [name, { ...s, command: root(s.command), args: (s.args || []).map(root), env: { CLAUDE_PLUGIN_ROOT: pluginDir, ...(s.env || {}) } }]));
}

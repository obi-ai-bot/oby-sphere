// A TLS front for tests (#279): a self-signed certificate for localhost and 127.0.0.1, made here
// with node:crypto (no openssl, no files in the repository), and a TLS server on 127.0.0.1 that
// forwards each connection to a local relay or fake Upstash, offering only the key exchange groups
// it's told (ecdhCurve): 'X25519' for a classical one, 'X25519MLKEM768' for the post-quantum hybrid.
// Children trust the certificate through NODE_EXTRA_CA_CERTS, as fetch and tls.connect both do.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

// DER, as much of it as one certificate needs
const len = (n) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const oid = (s) => {
  const a = s.split('.').map(Number);
  const out = [40 * a[0] + a[1]];
  for (const n of a.slice(2)) {
    const b = [];
    let x = n;
    do {
      b.unshift(x & 0x7f);
      x >>= 7;
    } while (x);
    for (let i = 0; i < b.length - 1; i++) b[i] |= 0x80;
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
};
const int = (b) => tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
const utcTime = (d) => tlv(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
const pem = (der, what) => `-----BEGIN ${what}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${what}-----\n`;

// { key, cert }: PEM, an ECDSA P-256 key, valid from a day ago for a week, a CA for itself
export function selfSigned() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from('localhost')))));
  const serial = crypto.randomBytes(12);
  serial[0] &= 0x7f;
  const day = 86400e3;
  const san = seq(oid('2.5.29.17'), tlv(0x04, seq(tlv(0x82, Buffer.from('localhost')), tlv(0x87, Buffer.from([127, 0, 0, 1])))));
  const ca = seq(oid('2.5.29.19'), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([0xff])))));
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(serial),
    ecdsaSha256,
    name,
    seq(utcTime(new Date(Date.now() - day)), utcTime(new Date(Date.now() + 7 * day))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(san, ca)),
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, ecdsaSha256, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: pem(cert, 'CERTIFICATE') };
}

// the certificate in a file of its own, for NODE_EXTRA_CA_CERTS
export function caFile(dir, cert) {
  const f = path.join(dir, 'test-ca.pem');
  fs.writeFileSync(f, cert);
  return f;
}

// whether this Node's OpenSSL offers the hybrid (3.5 or newer)
export function hybridOffered() {
  try {
    tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768' });
    return true;
  } catch {
    return false;
  }
}

// a TLS server on 127.0.0.1 that forwards to 127.0.0.1:<target>. handshakes: connections that
// finished TLS; forwarded: those that sent any bytes on (a probe sends none). use(curve) changes
// the groups it offers for the next connections; drop() ends every connection open now; after, when
// set, is called after each handshake (to offer the next connection other groups).
export async function tlsFront({ target, key, cert, ecdhCurve }) {
  const api = { after: null };
  const open = new Set();
  const stats = { handshakes: 0, forwarded: 0 };
  const server = tls.createServer({ key, cert, ecdhCurve }, (sock) => {
    stats.handshakes++;
    api.after?.(stats.handshakes);
    open.add(sock);
    let up = null;
    sock.on('data', (d) => {
      if (!up) {
        stats.forwarded++;
        up = net.connect(target, '127.0.0.1');
        up.on('data', (x) => sock.write(x));
        up.on('end', () => sock.end());
        up.on('error', () => sock.destroy());
        sock.on('end', () => up.end());
      }
      up.write(d);
    });
    sock.on('error', () => up?.destroy());
    sock.on('close', () => {
      open.delete(sock);
      up?.destroy();
    });
  });
  server.on('tlsClientError', () => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  Object.assign(api, {
    port,
    stats,
    use: (curve) => server.setSecureContext({ key, cert, ecdhCurve: curve }),
    drop: () => open.forEach((s) => s.destroy()),
    close: () => {
      open.forEach((s) => s.destroy());
      return new Promise((r) => server.close(r));
    },
  });
  return api;
}

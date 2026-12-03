// Loaded with --import before server.mjs or rep.mjs: node:crypto as Node 22 has it, with no ML-KEM
// or ML-DSA, so a test can check what each says on a Node without post-quantum cryptography (#252).
import crypto from 'node:crypto';

const make = crypto.generateKeyPairSync;
const makeAsync = crypto.generateKeyPair;
const refuse = (type) => Object.assign(new TypeError(`The argument 'type' must be a supported key type. Received '${type}'`), { code: 'ERR_INVALID_ARG_VALUE' });
crypto.generateKeyPairSync = (type, ...rest) => {
  if (/^(ml-|slh-)/i.test(String(type))) throw refuse(type);
  return make.call(crypto, type, ...rest);
};
crypto.generateKeyPair = (type, ...rest) => {
  if (/^(ml-|slh-)/i.test(String(type))) throw refuse(type);
  return makeAsync.call(crypto, type, ...rest);
};
delete crypto.encapsulate;
delete crypto.decapsulate;
const subtle = crypto.webcrypto.subtle;
for (const fn of ['generateKey', 'importKey']) {
  const was = subtle[fn].bind(subtle);
  subtle[fn] = (...args) => {
    const alg = args[fn === 'generateKey' ? 0 : 2];
    const name = String(typeof alg === 'string' ? alg : alg?.name);
    if (/^(ML-|MLKEM|SLH-)/i.test(name)) return Promise.reject(new DOMException('Unrecognized algorithm name', 'NotSupportedError'));
    return was(...args);
  };
}

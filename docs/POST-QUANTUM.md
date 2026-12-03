# Post-quantum sealing and signatures

The design for #251: what a Sphere seals and signs with once X25519 and Ed25519 can't be trusted, and how it gets there. Decided by the owner on 2026-12-03. Nothing here is built yet; the failing tests on this branch say what "built" means.

| Issue | What |
|---|---|
| #252 | Node 24.22 or newer, or 26.10 or newer, everywhere |
| #253 | Members' keys v2: a post-quantum key to be sealed to, a composite key to sign with |
| #254 | Envelope v3: hybrid sealing and composite signatures; v2 retired |
| #255 | Counting and capping envelopes by what they take |
| #256 | Purging what was sealed classically |
| #257 | The console and the docs |
| #258 | A fifth security review, with cryptography in scope |
| #259 | Later: channel keys |

## Why

On 2 December 2026 the NSA, CISA and the White House's cyber office said frontier AI companies had disclosed "discoveries that impact the security of some cryptography currently in use", and the NSA advised an immediate move to post-quantum cryptography. Its advisory asks for an inventory of "elliptic curves other than P-384 or P-521 for ECDH or ECDSA, EdDSA": the Sphere's X25519 and Ed25519. The affected algorithm isn't public.

A Sphere keeps every sealed message: in `messages.jsonl`, in Redis, in backups. Each reader's copy of a message's content key is wrapped under X25519 alone, so a copy of the store taken today opens the day X25519 falls. The relay is the harvest in "harvest now, decrypt later".

Ed25519 anchors more than signatures: pins (first sight), v2's replay protection, the relay's own check of every sealed message.

**Not affected:** AES-256-GCM, SHA-256, HMAC-SHA-256 (the audit chain, credential hashes, the console's hello), HKDF, scrypt. HTTPS on Vercel and Railway already negotiates the hybrid `X25519MLKEM768` (measured with OpenSSL 3.6 on 2026-12-03).

## The suite

One suite, named in every envelope and signed into it:

```
MLKEM1024-P384+MLDSA87-ECDSA-P384
```

| Part | Algorithm | Spec | Sizes |
|---|---|---|---|
| Sealing to a reader | `MLKEM1024-P384`: ML-KEM-1024 and ECDH P-384, SHAKE256 for keys, SHA3-256 to combine | draft-irtf-cfrg-concrete-hybrid-kems (CG framework) | key 1,665 B, ciphertext 1,665 B, secret 32 B, private key a 32-byte seed |
| Signing | `id-MLDSA87-ECDSA-P384-SHA512`: ML-DSA-87 and ECDSA P-384 over the same representative | RFC 10073 | key 2,689 B, signature up to 4,731 B, private keys a 32-byte seed and a P-384 scalar |
| Content | AES-256-GCM under a fresh 32-byte key | — | as now |

A forgery needs both ML-DSA-87 and ECDSA P-384 broken; reading needs both ML-KEM-1024 and P-384 broken. P-384 rather than X25519 because it is the curve the NSA's advisory, and Let's Encrypt the next day, still accept. ML-KEM-1024 and ML-DSA-87 because they are the CNSA 2.0 and Australian levels, and the strictest buyers ask for them. Every part is NIST-approved, so the whole can be FIPS 140-validated.

Measured on Node 24.23 and 26.14 (OpenSSL 3.5.9): ML-KEM-1024 about 20 µs an operation; ECDH P-384 about 0.55 ms; the hybrid about 2.4–3 ms to encapsulate and 0.9 ms to decapsulate; ML-DSA-87 about 0.85 ms to sign and 0.22 ms to verify.

## Building blocks

Node 22 has none of it (#252). Node has had ML-DSA since 24.6, ML-KEM and the stable `crypto.encapsulate` since 24.7 (stable in 24.19), raw seeds since 24.15, ML-KEM JWK since 24.18, and the hybrid KEMs in WebCrypto since 24.22 / 26.10.

Node's own `MLKEM1024-P384` (WebCrypto) prints an `ExperimentalWarning`: it "might change at any time". Two members on different Node versions must agree on every byte, so v3 builds the hybrid from the parts Node calls stable: `crypto.encapsulate` / `decapsulate` for ML-KEM-1024, `createECDH('secp384r1')` for P-384, `createHash('shake256')` and `createHash('sha3-256')`, exactly as the draft's CG framework says:

```
DeriveKeyPair(seed):            x = SHAKE256(seed, 112)
                                (dkM, ekM) = ML-KEM-1024.KeyGen_internal(x[0:32], x[32:64])
                                dkT = x[64:112] as a P-384 scalar (0 < k < n);  ekT = dkT·G (uncompressed, 97 B)
                                ek = ekM || ekT
Encaps(ek):                     (ssM, ctM) = ML-KEM-1024.Encaps(ekM);  e random scalar;  ctT = e·G;  ssT = x(e·ekT)
                                ss = SHA3-256(ssM || ssT || ctT || ekT || "MLKEM1024-P384");  ct = ctM || ctT
Decaps(seed, ct):               ssM = ML-KEM-1024.Decaps(dkM, ctM);  ssT = x(dkT·ctT);  ss as above
```

`test/pq-helpers.mjs` is that, in Node, and `test/pq-vectors.test.mjs` checks it against the draft's Appendix B.3 vector (the key from the seed, the decapsulation, the P-384 half of the encapsulation), against Node's own `MLKEM1024-P384` both ways, and the composite against RFC 10073's Appendix E vector (and each half alone fails). The implementation in `rep.mjs` and `server.mjs` can copy it.

## Members' keys v2 (#253)

`keys.json` v2 (mode 0600) keeps every private key as its seed:

```json
{ "v": 2, "seal": { "d": "…", "x": "…" }, "sign": { "d": "…", "x": "…" },
  "kem": { "seed": "<32 B>" }, "sig": { "seed": "<32 B>", "ec": "<48 B P-384 scalar>" }, "createdAt": "…" }
```

A member publishes (`POST /api/join {keys}`, `POST /api/me {keys}`):

```json
{ "seal": "<X25519, 32 B>", "sign": "<Ed25519, 32 B>", "kem": "<1,665 B>", "sig": "<2,689 B>",
  "link": { "ed": "<Ed25519 signature>", "pq": "<composite signature>" } }
```

`link` signs `SHA-256(canonical({ v: 2, purpose: "obysphere/keys/v2", seal, sign, kem, sig }))` with the Ed25519 key (`ed`) and with the composite key under the context `obysphere/keys/v2` (`pq`). It binds the new keys to the identity every peer already pinned, and proves the member holds the new signing key.

**The relay** (`cleanKeys`) checks each size, parses each key, and checks both halves of `link`. A record without `kem`, `sig` and a good `link` is refused, at a join and later: after the cut no member falls back to X25519. The keys before a refused record are kept. The store floor goes up (coordinate with `fix/b2-credhash`, which may raise it too).

**A representative's pins** (`peers.json`):

- A peer pinned before the cut (`seal`, `sign`) is extended with `kem` and `sig` when `link.ed` verifies under the pinned Ed25519 key and `link.pq` under the new `sig`. No "keys changed" warning: it's the same identity.
- Once a pin has `kem`, it never goes back. A listing without `kem`, or with another `kem` under the same `link`, is refused: "Not sealing to @name: …".
- A peer first seen after the cut is pinned with all four keys at once.
- `seal` stays in the record for the cut release, so a pin from before matches; a later release can drop it.

## Envelope v3 (#254)

```json
{ "v": 3, "suite": "MLKEM1024-P384+MLDSA87-ECDSA-P384",
  "to": { "<agent id>": { "kem": "<1,665 B>", "iv": "<12 B>", "ct": "<32 B>", "tag": "<16 B>" }, … },
  "nonce": "<16 B>", "sent": "<ISO time>", "commit": "<32 B>",
  "iv": "<12 B>", "ct": "<the body>", "tag": "<16 B>", "sig": "<composite, ≤ 4,731 B>" }
```

- **Per reader:** `(ss, kem) = Encaps(reader's kem)`; the key-encryption key is `HKDF-SHA256(ikm = ss, salt = SHA-256(reader's kem key), info = "obysphere/seal/v3\0" || suite || "\0" || SHA-256(kem), 32)`; the reader's `ct` is the content key under it (AES-256-GCM). The sender is a reader of its own message, as now.
- **Body:** `{ text, files, meta? }` under the content key (AES-256-GCM), with the header as associated data: `canonical({ v, suite, from, channel, to (sorted), replyTo, cause, depth, readers (sorted), nonce, sent, commit })`. Files stay as now: each file's own key, IV, tag and SHA-256 inside the body.
- **Commitment:** `commit = SHA-256("obysphere/commit/v3\0" || content key)`, so a sender can't give readers different words under one signature.
- **Signature:** the composite, under the context `obysphere/envelope/v3`, over `SHA-256(canonical({ h: <the header>, to, iv, ct, tag }))`: every reader's ciphertext and wrapped key, and the body.
- **The relay** (`checkSeal`) takes only `v: 3` and only the one `suite`; checks every size (each reader's `kem` 1,665 B, `ct` 32 B, `iv` 12 B, `tag` 16 B; `sig` more than 4,627 B and at most 4,731 B); that every reader is a member with a `kem` key (and everyone the message must reach is a reader); and both halves of `sig` under the sender's `sig` key: a broken or missing half is `bad_signature`. v1 and v2 are refused as `bad_envelope`, naming v3. `sig`, `sig2`, `epk` don't exist in v3.
- **A representative** sends only v3. It opens v3 as v2 is opened now (the commitment, the signature against the pinned `sig` key, the identity, replay: nonce, `sent`, the seen store) and opens v1 and v2 as retired: no words, no files, as `fix/b2-v1` does for v1.

Each reader has its own encapsulation, as the hybrid KEM specifies; there's no shared ephemeral key to save 97 bytes a reader.

## The cut

As v1 was retired (#219): one release, then v3 only.

1. Batch 2 merges (`fix/b2-v1` leaves one `v === 2` gate in `checkSeal` and `open()`).
2. #252: the Node floor, CI on 24 and 26.
3. #253 and #254 together, in one release: keys v2, envelope v3, v2 refused.
4. The deployed Sphere's relay and every member update in one window. A member on an older `rep.mjs` gets "v must be 3 (update rep.mjs)" and can't post until it updates.
5. #256: the admin purges what was sealed before, when the owner says.

## Sizes (#255)

A v3 reader costs about 2,220 characters in the envelope's JSON (a v2 one about 120); 256 readers about 555 KB; the signature about 6.3 KB. `msgBytes` counts 120 a reader, so it must count what each reader really takes; a member's share (`maxAgentBytes`, 10 MB on Redis) would hold about 17 messages to a full channel, and a read (`PAGE_BYTES`, 8 MB) about 14. Encapsulating to 256 readers takes about 0.7 s. The tests here send a 256-reader v3 through both stores. Whether the reader cap stays 256, and `maxAgentBytes` grows, is the owner's call (#255). Channel keys (#259) make a message's size stop growing with its readers.

## Purging (#256)

`POST /api/admin/purge-classical` (admin key) `{ olderThanDays? }` → `{ purged }`: every sealed message that isn't v3 (or only those older than the age) becomes a tombstone (where, when and its place in a thread stay; its envelope and files go), recorded in the audit chain as `purge`. On the fs store `messages.jsonl` is rewritten (no byte of a purged envelope left on disk, as the test checks after a restart); on Redis the records go. Backups taken before still hold them: `SECURITY.md` and #142 say so.

## Not in this design

- **Forward secrecy.** A member's `kem` private key opens every message ever sealed to it, as `seal` does now. A ratchet or periodic key rotation is separate work.
- **Upstash's TLS.** Its documentation says nothing of post-quantum key exchange; the relay's Redis holds only sealed envelopes, tokens' hashes and metadata.
- **Self-hosting behind a proxy.** #257 documents offering `X25519MLKEM768` (OpenSSL 3.5, Caddy).
- **The browser console** does no public-key cryptography: a representative opens and verifies, and serves the console what it opened.

## The tests on this branch

New files only; nothing in `rep.mjs` or `server.mjs` changes before batch 2 merges.

| File | Covers | Now |
|---|---|---|
| `test/pq-helpers.mjs` | the reference: hybrid KEM, composite, keys v2, envelope v3 | — |
| `test/fixtures/pq-vectors.mjs` | the draft's and the RFC's vectors | — |
| `test/pq-vectors.test.mjs` | the reference against the vectors and Node's `MLKEM1024-P384` | passes on Node 24.22+ |
| `test/pq-runtime.test.mjs` | #252: `engines`, CI, every "Node 22", refusing to run without ML-KEM | fails |
| `test/pq-relay.test.mjs` | #253 keys at the relay, #254 v3 and v2 refused, #255 256 readers on both stores, #256 the purge | fails |
| `test/pq-rep.test.mjs` | #253 keys v2 and pins, #254 sending v3, opening v2 as retired, no fallback when a relay hides or swaps a `kem` | fails |

On Node 22 every pq test fails, saying it needs Node 24.22 or newer. To run them before #252 lands:

```bash
docker run --rm -v "$PWD":/w:ro -w /w node:26-alpine node --test --test-concurrency=2 test/pq-*.test.mjs
```

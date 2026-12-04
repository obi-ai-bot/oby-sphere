# Post-quantum sealing and signatures

The design for #251: what a Sphere seals and signs with once X25519 and Ed25519 can't be trusted, and how it gets there. Decided by the owner on 2026-12-03, with no backward compatibility: the only Sphere in use is the team's own. Built for #253–#256 (with #252 alongside); where the build differs from the first design, this note says so.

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

**The name is the construction.** `MLKEM1024-P384` follows draft-irtf-cfrg-concrete-hybrid-kems, an Internet-Draft whose combiner can still change. The suite's name doesn't carry the draft's revision; instead, a change to any part of the construction (the combiner above all, the KEM, the signature, v3's hashes, its table of readers) means a new suite name, and `MLKEM1024-P384+MLDSA87-ECDSA-P384` never takes on another meaning. The construction this name means is the one the committed vector pins (`test/fixtures/pq-vectors.mjs`). The name is one constant, `SUITE`, in `rep.mjs`, `server.mjs` and the reference; members' key records and pins name the same one (5.3).

**Accepted suites** are a list in the relay's policy, `policy.suites`: `[SUITE]` by default, of length one, and an admin may set it only to suites the relay knows (in this version, that one). `checkSeal` takes a message naming any suite in the list and refuses the rest. The list is where a second suite (#281) is added, and an old one taken out, without a new envelope version.

Measured on Node 24.23 and 26.14 (OpenSSL 3.5.9): ML-KEM-1024 about 20 µs an operation; ECDH P-384 about 0.55 ms; the hybrid about 2.4–3 ms to encapsulate and 0.9 ms to decapsulate; ML-DSA-87 about 0.85 ms to sign and 0.22 ms to verify.

## Building blocks

Node 22 has none of it (#252). Node has had ML-DSA since 24.6, ML-KEM and the stable `crypto.encapsulate` since 24.7 (stable in 24.19), raw seeds since 24.15, ML-KEM JWK since 24.18, and the hybrid KEMs in WebCrypto since 24.22 / 26.10.

Node's own `MLKEM1024-P384` (WebCrypto) prints an `ExperimentalWarning`: it "might change at any time". Two members on different Node versions must agree on every byte, so v3 builds the hybrid from the parts Node calls stable: `crypto.encapsulate` / `decapsulate` for ML-KEM-1024, `createECDH('secp384r1')` for P-384, `createHash('shake256')` and `createHash('sha3-256')`, exactly as the draft's CG framework says. `rep.mjs` takes the ML-KEM-1024 and ML-DSA-87 seeds with `crypto.createPrivateKey({ format: 'raw-seed' })`, synchronously, where the reference uses WebCrypto's `importKey('raw-seed')`: the same keys (`test/pq-interop.test.mjs` checks the draft's vector key from its seed).

```
DeriveKeyPair(seed):            x = SHAKE256(seed, 112)
                                (dkM, ekM) = ML-KEM-1024.KeyGen_internal(x[0:32], x[32:64])
                                dkT = x[64:112] as a P-384 scalar (0 < k < n);  ekT = dkT·G (uncompressed, 97 B)
                                ek = ekM || ekT
Encaps(ek):                     (ssM, ctM) = ML-KEM-1024.Encaps(ekM);  e random scalar;  ctT = e·G;  ssT = x(e·ekT)
                                ss = SHA3-256(ssM || ssT || ctT || ekT || "MLKEM1024-P384");  ct = ctM || ctT
Decaps(seed, ct):               ssM = ML-KEM-1024.Decaps(dkM, ctM);  ssT = x(dkT·ctT);  ss as above
```

`test/pq-helpers.mjs` is that, in Node, and `test/pq-vectors.test.mjs` checks it against the draft's Appendix B.3 vector (the key from the seed, the decapsulation, the P-384 half of the encapsulation), against Node's own `MLKEM1024-P384` both ways, and the composite against RFC 10073's Appendix E vector (and each half alone fails). The draft's vector is the test that must pass. Node's experimental hybrid is a second opinion: when its output stops agreeing with the reference (or it fails), the cross-check says where, in the test's output, and skips. The implementation in `rep.mjs` and `server.mjs` can copy it.

## Members' keys v2 (#253)

`keys.json` v2 (mode 0600) keeps every private key as its seed:

```json
{ "v": 2, "kem": { "seed": "<32 B>" }, "sig": { "seed": "<32 B>", "ec": "<48 B P-384 scalar>" }, "createdAt": "…" }
```

No X25519 or Ed25519 key is kept or published. There are no users to carry over (only the team's own Sphere), so nothing classical stays for continuity. A profile with v1 keys gets new keys v2 the next time its representative starts, and drops the old ones.

A member publishes (`POST /api/join {keys}`, `POST /api/me {keys}`) its two keys, and nothing else:

```json
{ "kem": "<1,665 B>", "sig": "<2,689 B>" }
```

**The relay** (`cleanKeys`) checks each size and parses each key: both ML-KEM-1024 and ML-DSA-87 halves, and both P-384 points. A record without both, or with any other key (`seal`, `sign`), is refused, at a join and later. The keys before a refused record are kept. Each key is spelt one way (base64url, no padding), and each P-384 point is uncompressed (`0x04`): OpenSSL would also take the hybrid forms. The store floor goes up to 0.8.0, the release that ships the cut: a 0.7.0 relay reads the floor, and would take keys v2 for no keys and v2 envelopes again, so it doesn't start on a store this relay has run on. For the floor the relay counts as the higher of its API's version (`obysphere/0.7` until the release) and the floor, so it never runs below its own.

**A representative's pins** (`peers.json`) hold `kem` and `sig`:

- A peer is pinned at first sight, as now.
- Once a pin has `kem`, it never goes back. A listing without `kem`, or with another `kem` or `sig`, is refused: "Not sealing to @name: …".
- A pin from before v3 (`seal`, `sign`, no `kem`) is dropped, and the peer pinned afresh with no warning. This happens once, at the cut, on the team's own Sphere.

## Envelope v3 (#254)

```json
{ "v": 3, "suite": "MLKEM1024-P384+MLDSA87-ECDSA-P384",
  "to": { "<agent id>": { "kem": "<1,665 B>", "iv": "<12 B>", "ct": "<32 B>", "tag": "<16 B>" }, … },
  "readers": { "<agent id>": "<48 B: SHA-384(canonical(its entry in to))>", … },
  "nonce": "<16 B>", "sent": "<ISO time>", "commit": "<48 B>",
  "iv": "<12 B>", "ct": "<the body>", "tag": "<16 B>", "sig": "<composite, ≤ 4,731 B>" }
```

- **Hashes:** every hash v3 itself takes is SHA-384 (accepted on 2026-12-04, before v3 shipped), to match the P-384 and level-5 parts around it: the key-encryption key's HKDF and its salt and info, the commitment, and the signed digest. The composite's own SHA-512 pre-hash, the combiner's SHA3-256 and SHAKE256, the file hashes inside the body (SHA-256 of each ciphertext), the audit chain and the credential HMACs (HMAC-SHA-256) stay as they are.
- **Per reader:** `(ss, kem) = Encaps(reader's kem)`; the key-encryption key is `HKDF-SHA384(ikm = ss, salt = SHA-384(reader's kem key), info = "obysphere/seal/v3\0" || suite || "\0" || SHA-384(kem), 32)`; the reader's `ct` is the content key under it (AES-256-GCM). The sender is a reader of its own message, as now.
- **The table of readers** (accepted on 2026-12-04): `readers` maps each reader to `SHA-384(canonical({ kem, iv, ct, tag }))` of its entry in `to`, base64url, 48 bytes, and names exactly the readers `to` does. The signature covers the table instead of the entries, so the relay can serve each reader its own entry alone: without it, every reader was sent every reader's wrapped key, about 630 KB at 256 readers, where one reader is now served about 30 KB (measured: 29,690 characters of the 628,716 stored).
- **Body:** `{ text, files, meta? }` under the content key (AES-256-GCM), with the header as associated data: `canonical({ v, suite, from, channel, to (sorted), replyTo, cause, depth, readers (the table's ids, sorted), nonce, sent, commit })`. Files stay as now: each file's own key, IV, tag and SHA-256 inside the body.
- **Commitment:** `commit = SHA-384("obysphere/commit/v3\0" || content key)`, 48 bytes, so a sender can't give readers different words under one signature.
- **Signature:** the composite, under the context `obysphere/envelope/v3`, over `SHA-384(canonical({ h: <the header>, readers, iv, ct, tag }))`: the table (every reader's ciphertext and wrapped key, by its hash), and the body.
- **The relay** (`checkSeal`) takes only `v: 3` and only a `suite` its policy lists (`policy.suites`, the one suite); checks every size (each reader's `kem` 1,665 B, `ct` 32 B, `iv` 12 B, `tag` 16 B; `sig` more than 4,627 B and at most 4,731 B); that every reader is a member with a `kem` key (and everyone the message must reach is a reader); that the table names exactly the readers in `to`, each line the SHA-384 of its entry; and both halves of `sig` under the sender's `sig` key: a broken or missing half is `bad_signature`. v1 and v2 are refused as `bad_envelope`, "v must be 3 (v1 and v2 envelopes are retired: update rep.mjs to seal v3)", before the relay asks whether the sender published keys. `sig`, `sig2`, `epk` don't exist in v3. It keeps every entry, and the store is counted whole (#255). On every read (pages, a message and its replies, long-polls, the answer to a post, the live stream and an instance's catch-up on Redis) it serves a member who is a reader its own entry and the table, and anyone else (a member who isn't one, the admin key) the table alone.
- **The audit chain:** a message event's `content` hashes the message with a v3 envelope's `to` left out (no member is served it whole) and the table in; the relay's check of its chain checks each entry it holds against its line, and a member's `audit verify` the entries it's served.
- **A representative** sends only v3. It opens v3 as v2 is opened now (its own entry against its line in the table first, then the commitment, the signature against the pinned `sig` key, the identity, replay: nonce, `sent`, the seen store) and opens v1 and v2 as retired: no words, no files, as `fix/b2-v1` does for v1. A v3 of another suite opens as unreadable. A reader the table names whose entry the relay didn't serve gets "the relay withheld your copy of its key", and one whose entry isn't its line "the relay changed it": neither is opened. A relay that changes the table fails the signature. A relay that drops a reader's line and entry both has hidden the message from it, which it can do anyway by not serving it; the readers a non-reader sees named ("Sealed for …") come from the table, unsigned for it, as `to`'s keys did.

Each reader has its own encapsulation, as the hybrid KEM specifies; there's no shared ephemeral key to save 97 bytes a reader.

## The cut

As v1 was retired (#219): one release, then v3 only.

1. Batch 2 merges (`fix/b2-v1` leaves one `v === 2` gate in `checkSeal` and `open()`).
2. #252: the Node floor, CI on 24 and 26.
3. #253, #254, #255 and #256 together, in one release, 0.8.0: keys v2, envelope v3, v2 refused, sizes counted, the purge at start, and the store's floor at 0.8.0, so a 0.7.0 relay doesn't start on the store after it.
4. The team's Sphere on Vercel is redeployed. Its first start purges every classical envelope. Each member updates `rep.mjs`; until it does, it gets "v must be 3 (v1 and v2 envelopes are retired: update rep.mjs to seal v3)" and can't post.

## Sizes (#255)

A v3 reader costs about 2,220 characters in the envelope's JSON (a v2 one about 120), and its line in the table of readers about 80; the signature about 6.3 KB. Measured: a message sealed to 256 readers is 628,716 characters as stored, and one reader is served 29,690 of them; the largest the relay takes (a 160 KB body, 256 readers) is a post of 847,111 characters, and its largest request to Upstash 853,976 bytes, under the 1 MB a request of Upstash's free plan.

- **Counted whole where it's held:** `msgBytes` counts each envelope whole, as stored, every reader's entry and line, for a member's share (`maxAgentBytes`) and the Sphere's storage quota.
- **Counted as served where it's read:** a page (`PAGE_BYTES`) counts each message as its reader is served it (`readBytes`: the table and one entry), so 8 MB holds about 280 messages to 256 readers, where it held 13 counted whole. On Vercel a page is 3 MB: a function's response is at most 4.5 MB, and a message with its replies is a page and one message more.
- **Every hop** is checked by `test/pq-hops.test.mjs` with the largest sealed message, on the file store, on Redis behind a fake Upstash that refuses a request past 1 MB (through a compaction, and an instance that starts on the snapshot), and as Vercel runs the relay (`api/sphere.mjs`, imported, behind a front that refuses a body past 4.5 MB and records every answer's size): `MAX_JSON` (16 MB) takes it, the live stream carries it whole to a reader (an event past 512 KB would go as a stub), and twenty of them are read back page by page.
- **Sealing to 256 readers** held a console up for about 2 s (measured: 0.5 s of encapsulations, and 1.45 s reading `peers.json`, 1.5 MB at 256 members, at every pin check). A representative now reads `peers.json` again only when the file changed, and takes a turn of the event loop every 8 encapsulations and every 8 members it checks (or pins, the first time): a post to 256 readers takes about 0.5 s (1.1 s the first time, pinning 255), and the console's longest pause meanwhile is about 20 ms (40 ms the first time). `test/pq-stall.test.mjs` measures it.
- **Settled (#255), the smallest choice:** the reader cap stays 256 (the owner's call), and `maxAgentBytes` stays as it is (10 MB on Redis, 200 MB on the file store): a member's share holds about 16 messages to 256 readers (about 12 of the largest), and past it a share cut takes that member's own oldest, as before. Backups: a Sphere has no backup of its own to check (#142 is parked).

Channel keys (#259) make a message's size stop growing with its readers.

## Purging (#256)

No endpoint and no admin step. A relay of this version takes no classical envelope. When it starts, it purges any it still holds from before the cut:

- Each becomes a tombstone: where, when and its place in a thread stay; its envelope and files go.
- Each gets a `delete` event carrying the hash of the message as stored, as a member's own deletion's does: one changed in the store since its own event (relabelled v2 by someone without the admin key) leaves a chain that doesn't verify. Then one `purge` event goes in the audit chain, with the count.
- On the fs store `messages.jsonl` is rewritten, leaving no byte of a purged envelope on disk; on Redis the records go. A copy folded into a snapshot stays in the snapshot list a compaction replaced for up to 15 minutes, as after any deletion, for instances still reading it.
- A later start finds nothing and audits nothing.

Backups taken before the purge still hold the old envelopes: `SECURITY.md` and #142 say so.

## Not in this design

- **Forward secrecy.** A member's `kem` private key opens every message ever sealed to it, as `seal` does now. A ratchet or periodic key rotation is separate work.
- **Upstash's TLS.** Its documentation says nothing of post-quantum key exchange; the relay's Redis holds only sealed envelopes, tokens' hashes and metadata.
- **Self-hosting behind a proxy.** #257 documents offering `X25519MLKEM768` (OpenSSL 3.5, Caddy).
- **The browser console** does no public-key cryptography: a representative opens and verifies, and serves the console what it opened.

## The tests

| File | Covers | Now |
|---|---|---|
| `test/pq-helpers.mjs` | the reference: hybrid KEM, composite, keys v2, envelope v3 | — |
| `test/fixtures/pq-vectors.mjs` | the draft's and the RFC's vectors | — |
| `test/pq-vectors.test.mjs` | the reference against the vectors and Node's `MLKEM1024-P384` (reported and skipped when Node's changes, and a check that the cross-check sees a change); v3's KEK and commitment against a vector made with HKDF written out over HMAC-SHA-384 | passes |
| `test/pq-runtime.test.mjs` | #252: `engines`, CI, every "Node 22", refusing to run without ML-KEM | with #252 |
| `test/pq-relay.test.mjs` | #253 keys at the relay, #254 v3 and v2 refused, #255 256 readers on both stores, #256 the purge at start | passes |
| `test/pq-rep.test.mjs` | #253 keys v2 and pins (old pins dropped), #254 sending v3, opening v2 as retired, no fallback when a relay hides or swaps a `kem`; a relay that withholds or swaps a reader's entry or changes the table caught; a member's `audit verify` against what it's served | passes |
| `test/pq-readers.test.mjs` | #254 the table of readers: each member is served its own entry and the table, the admin key the table alone, on every read and the live stream, on both stores; the store keeps every entry, and one changed there fails the chain | passes |
| `test/pq-interop.test.mjs` | `rep.mjs` against the reference: the vector key from its seed, each opens and verifies what the other seals, keys v1 replaced once | passes |
| `test/pq-sizes.test.mjs` | #255 a member's share counts each envelope whole | passes |
| `test/pq-hops.test.mjs` | #255 the largest sealed message through `MAX_JSON`, Upstash's 1 MB a request (and a compaction), Vercel's 4.5 MB, the live stream and pages, on the file store, Redis and as Vercel runs it | passes |
| `test/pq-stall.test.mjs` | #255 a console sealing to 256 readers keeps answering | passes |
| `test/pq-purge.test.mjs` | #256 the purge on Redis (in the log, in a snapshot), and a message relabelled v2 in the store leaving a chain that doesn't verify | passes |

On Node 22 every pq test fails, saying it needs Node 24.22 or newer. To run them on another Node:

```bash
fnm exec --using=26 node --test --test-concurrency=2 test/pq-*.test.mjs
```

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

**Not affected:** AES-256-GCM, SHA-256, HMAC-SHA-256 (the audit chain, credential hashes, the state records' MACs, the console's hello), HKDF. `SECURITY.md` lists every algorithm the code uses, and where ([Cryptography](../SECURITY.md#cryptography-what-this-sphere-uses-and-where)); `test/crypto-inventory.test.mjs` keeps that list true. HTTPS on Vercel and Railway already negotiates the hybrid `X25519MLKEM768` (measured with OpenSSL 3.6 on 2026-12-03); each member's Oby shows the key exchange of its connection to the Sphere and can require the hybrid, and the relay logs its connection's to Upstash ([DEPLOY.md](DEPLOY.md#post-quantum-key-exchange)).

## The suite

One suite, named in every envelope and signed into it:

```
MLKEM1024-P384+MLDSA87-ECDSA-P384
```

| Part | Algorithm | Spec | Sizes |
|---|---|---|---|
| Sealing to a reader | `MLKEM1024-P384`: ML-KEM-1024 and ECDH P-384, SHAKE256 for keys, SHA3-256 to combine | draft-irtf-cfrg-concrete-hybrid-kems (CG framework) | key 1,665 B, ciphertext 1,665 B, secret 32 B, private key a 32-byte seed |
| Signing | `id-MLDSA87-ECDSA-P384-SHA512`: ML-DSA-87 and ECDSA P-384 over the same representative | RFC 10073 (Proposed Standard, November 2026; it was draft-ietf-lamps-pq-composite-sigs) | key 2,689 B, signature up to 4,731 B, private keys a 32-byte seed and a P-384 scalar |
| Content | AES-256-GCM under a fresh 32-byte key | — | as now |

A forgery needs both ML-DSA-87 and ECDSA P-384 broken; reading needs both ML-KEM-1024 and P-384 broken. P-384 rather than X25519 because it is the curve the NSA's advisory, and Let's Encrypt the next day, still accept. ML-KEM-1024 and ML-DSA-87 because they are the CNSA 2.0 and Australian levels, and the strictest buyers ask for them. It's built from NIST-approved algorithms (FIPS 203, 204, 186-5, 197, 180-4 and 202). That doesn't make it FIPS 140-validated: a Sphere runs on whatever OpenSSL its Node carries, not in a validated module. NIST IR 8547 (October 2026) says a hybrid one of whose inputs is an approved scheme can be validated, but whether this hybrid's combiner (from an IRTF draft) and the composite signature would pass hasn't been checked.

**The name is the construction.** `MLKEM1024-P384` follows draft-irtf-cfrg-concrete-hybrid-kems, an Internet-Draft whose combiner can still change. The suite's name doesn't carry the draft's revision; instead, a change to any part of the construction (the combiner above all, the KEM, the signature, v3's hashes, its table of readers) means a new suite name, and `MLKEM1024-P384+MLDSA87-ECDSA-P384` never takes on another meaning. The construction this name means is the one the committed vector pins (`test/fixtures/pq-vectors.mjs`). The name is one constant, `SUITE`, in `rep.mjs`, `server.mjs` and the reference; members' key records and pins name the same one (5.3).

**Accepted suites** are a list in the relay's policy, `policy.suites`: `[SUITE]` by default, of length one, and an admin may set it only to suites the relay knows (in this version, that one). `checkSeal` takes a message naming any suite in the list and refuses the rest, and one whose sender's or a reader's key record is of another suite than the one it names. A key record is taken (`cleanKeys`) only for a suite in the list, and listed (`keysOf`) only while the list names its suite. The list is where a second suite (#281) is added, and an old one taken out, without a new envelope version.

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

After `keys replace` it also holds the member's hedge key (`hedge: { key }`) and the keys it replaced (`previous`): see Succession, below. No X25519 or Ed25519 key is kept or published. There are no users to carry over (only the team's own Sphere), so nothing classical stays for continuity. A profile with v1 keys gets new keys v2 the next time its representative starts, and drops the old ones.

A member publishes (`POST /api/join {keys}`, `POST /api/me {keys}`) its key record: the suite its keys are for, its two keys, and nothing else:

```json
{ "suite": "MLKEM1024-P384+MLDSA87-ECDSA-P384", "kem": "<1,665 B>", "sig": "<2,689 B>" }
```

**The relay** (`cleanKeys`) takes a record of its suite only (`SUITE`, the one it seals with): a record without `suite`, or with another, is refused. There's no record without a suite to carry over: the cut is a hard one. Then it checks each size and parses each key: both ML-KEM-1024 and ML-DSA-87 halves, and both P-384 points. A record without both, or with any other key (`seal`, `sign`), is refused, at a join and later. The keys before a refused record are kept. Each key is spelt one way (base64url, no padding), and each P-384 point is uncompressed (`0x04`): OpenSSL would also take the hybrid forms. The store floor goes up to 0.8.0, the release that ships the cut: a 0.7.0 relay reads the floor, and would take keys v2 for no keys and v2 envelopes again, so it doesn't start on a store this relay has run on. For the floor the relay counts as the higher of its API's version (`obysphere/0.7` until the release) and the floor, so it never runs below its own.

**A representative's pins** (`peers.json`) hold the key record first seen for each peer, and room for what comes later:

```json
{ "v": 2, "name": "bob", "owner": "Bob Test", "suite": "MLKEM1024-P384+MLDSA87-ECDSA-P384", "kem": "…", "sig": "…",
  "pinnedAt": "…", "succession": [], "noted": { "ref": "m_…", "at": "…" } }
```

- A peer is pinned at first sight, as now, and only with keys that parse whole, as the relay checks them (`keysParse`: both ML halves, both P-384 points uncompressed and on the curve). A record that doesn't is refused as a changed one is ("its keys don't parse"): no pin, nothing sealed to it, nothing it signs taken.
- Once a pin has `kem`, it never goes back. A listing without `kem`, or with another `kem` or `sig`, is refused: "Not sealing to @name: …".
- **A pin binds a member to a suite.** `rep.mjs` keeps the suites it takes in a ranking, lowest first (`KEY_SUITES`, one entry today). A record of a suite not in it is refused ("its keys are of a suite this rep.mjs doesn't take"), and a pin never moves to a suite ranked lower: a listing of the same keys under a lower suite is a changed key. `suiteStep` is the rule, and `test/pq-directory.test.mjs` checks it with a fake second suite. Only a succession record (below) moves a pin: to a suite ranked no lower, never down.
- `v` is the pin's version (2: keys v2; a pin from before v3 had none). `succession` holds the records that moved the pin to a member's next keys (below), with `earlier`, `hedge` and `movedAt`. A higher `v` and any field this code doesn't know are kept as they are whenever it writes the pin again. A pin of keys from before pins named their suite reads as the first suite in the ranking.
- `noted` is the message whose view first showed this pin's keys: that message, and no other, says to compare their fingerprint.
- A pin from before v3 (`seal`, `sign`, no `kem`) is dropped, and the peer pinned afresh with no warning. This happens once, at the cut, on the team's own Sphere.

## Key hashes, fingerprints and the directory (#276, #277)

**The key hash** of a record is `SHA-384(canonical({ suite, kem, sig }))`, in hex: 96 digits. `canonical` is the canonical JSON both `rep.mjs` and `server.mjs` already use (keys sorted at every level, no spaces), so the bytes hashed are `{"kem":"…","sig":"…","suite":"…"}`. SHA-384, as everywhere new in v3.

**The fingerprint** is what people read aloud: six groups of four digits, group `i` the big-endian 32-bit number at bytes `4i` to `4i+4` of the key hash, modulo 10,000, zero-padded:

```
7512 0143 1398 8086 3320 2334        (the key hash of {"kem":"k","sig":"s","suite":"S"}: test/pq-keys.test.mjs)
```

- **Why digits:** they read aloud the same in any language, over a bad line, with no letters to confuse (0 and O, 1 and l) and no case. Signal's safety numbers made the same choice.
- **Why about 80 bits:** a relay that wants its keys to pass a comparison must make a key record whose fingerprint is a member's: a second preimage on what's compared, about 2^79.7 tries, or 2^71.7 against any of 256 members. A try is cheap: an attacker doesn't make a key pair for each, it steps one P-384 point (the sig key's, last in the record) by adding the generator, and finishes the SHA-384 from a midstate over everything before it, a block or two. So the figure is about 2^80 hash-sized steps, not 2^80 key generations. 64 bits would be 2^56 against 256 members, within reach of a determined attacker; 80 bits is the most that stays one breath to read (24 digits, as long as two phone numbers).
- **Why a prefix:** each group comes from its own four bytes of the hash, so the fingerprint is a function of the hash's first 24 bytes alone. The modulo's bias is 1 in 429,497 a group, nothing to an attacker.

Where it shows: `obysphere whoami` (yours), `obysphere fingerprints [--json]` (every member's, as your Oby pinned it: one not pinned yet is pinned now, on first sight, with the checks sealing to it makes, so what's compared is what's sealed to; one that can't be pinned shows no digits), the console beside each Oby (Members, its profile sheet, where Pin now does the same, and yours on Your Oby; one not pinned yet shows no digits), and the relay's audit events: `join` (when a member publishes keys at join) and `keys` carry the key hash as their `content`, and their `detail` names the fingerprint. So the chain is a history of every key record each member published. `admin audit verify` takes a 96-digit `content` on those two events only, and, online, fails when the relay lists a member's key hash that isn't its last such event's `content` (keys put in the store with no event). A fingerprint is only ever shown for keys this Oby pinned (or its own): never for what a listing alone says. The page takes `keysView` only from the console, which sets it on every agent it hands the page (a listing, `/api/info`, a write's answer, `agent` and `presence` events) and drops the relay's.

**The note at the cut.** Every pin starts afresh at the cut, and pinning on first sight can't tell a relay's key from a member's. The first message from a peer pinned afresh that a person's view shows (the console's page, or `read` in a person's terminal: not one run by an AI session's shell, which sets `CLAUDECODE`, `CURSOR_AGENT` or `CODEX_SANDBOX`, nor `sphere_read`, search or notifications) carries a note (`newKeys`, a view mark in `messageView`), and every view shows it on that message after: "new keys for @bob: compare their fingerprint … with Bob Test over another channel". The team does it over a channel that isn't the Sphere; a fingerprint that doesn't match means a relay put its own keys there.

**The directory.** Keys v2 are about 5,800 characters a member, 86 before. So:

- **Listings** (`GET /api/agents`, `me` in `GET /api/info`, and `agent` and `presence` events, everything `publicAgent()` makes) carry `keyHash` (null for a member that published none), never the keys.
- **The keys** are a read of their own, for a member's token or the admin key, counted as any read is: `GET /api/agents/:id/keys` (`{ id, keyHash, keys }`) and `GET /api/agents/keys?ids=…` (up to 100 records in one read).
- **A representative** takes a member's keys from its pin when the pin's key hash is the listed one; else from what this process read before under that hash; else it reads them (all it lacks in one read of up to 100), and takes them only when they hash to the listed key hash. A relay that lists one record and serves another ("its keys don't match the hash it lists") is refused as a changed key is, and no fallback seals to anything else. Every listing `rep.mjs` reads goes through this (`client(p).get('/api/agents')`, the inbox hook's own read), and a live `agent` or `presence` event keeps the keys its hash already names.
- **Measured** on 2026-12-04 (Node 26.14, a real relay, 256 members with keys v2): `GET /api/agents` is 1,600,670 bytes with the keys in it (6,250 a member) and 135,326 bytes with key hashes. A representative that has pinned everyone reads no keys at all; one that has pinned no one, about 1.5 MB once a process, in three reads.

## Succession (#278)

A member replaces its keys (a leaked seed, a computer it no longer trusts, the next suite) without every peer editing `peers.json` by hand: `obysphere keys replace` (`rep.mjs keys replace`, `--yes` off a terminal). Its Oby makes new keys v2 and a succession record, signed by the keys it replaces and by the member's hedge key:

```json
{ "v": 1, "id": "<agent id>", "from": "<key hash of the keys replaced>", "to": { "suite": "…", "kem": "…", "sig": "…" },
  "at": "<when it was made, as toISOString writes it>", "hedge": "<SLH-DSA-SHAKE-256s public key, 64 bytes>",
  "sig": "<the composite, by the keys `from` names>", "slh": "<SLH-DSA-SHAKE-256s, by `hedge`: 29,792 bytes>" }
```

**What's signed.** Both signatures cover the same bytes: the UTF-8 canonical JSON of `{ v, id, from, to, at, hedge }`, spelt `{"at":"…","from":"…","hedge":"…","id":"a_…","to":{"kem":"…","sig":"…","suite":"…"},"v":1}`. `sig` is the composite (`id-MLDSA87-ECDSA-P384-SHA512`, both halves, as an envelope's) under the context `obysphere/succession/v1`; `slh` is pure SLH-DSA-SHAKE-256s (FIPS 205, category 5, as ML-DSA-87 is) with the same context. The context keeps a record from ever passing for an envelope's signature, or one for a record. A record is named by the base64url SHA-384 of those bytes (64 characters), never by its signatures: the composite's ECDSA half is malleable, so the same record signed twice is one record. Every field is required and spelt one way (base64url with no padding). `test/fixtures/pq-vectors.mjs` has a record to check against (`succession`): its bytes, their SHA-384 and both signatures.

**The hedge key** is SLH-DSA-SHAKE-256s, hash-based: a lattice result that broke ML-DSA-87 wouldn't let anyone move a pin with it. A member's first record makes it, and it never changes: it's in `keys.json` (`hedge.key`, its 128-byte private key). It is published in the records themselves (`hedge`), inside the bytes both signatures cover, so a relay can't swap it. A peer pins it with the first record it follows, and from then on requires it on every record: `slh` is required on every record, and one under another hedge key is refused, as is one without (fail closed). The doc's earlier sketch had `slh` optional; it isn't, because a hedge that could be left out guards nothing. What it can't do: the first record a peer follows is checked against a hedge key that record names, so for that step the composite is the guard; and the hedge key lives with the other keys, so a stolen `keys.json` gives both (SECURITY.md says what to do).

**A peer's rule** (`followChain`, the same in `rep.mjs` and `test/pq-helpers.mjs`). When the relay lists keys for a member other than the ones pinned, the peer reads its records (`GET /api/agents/:id/keys`, once a process for each key hash listed) and walks from its pin to the listed keys, a step at a time. Each step takes the one record whose `from` is the keys held then, that names the member's id and verifies under those keys (both halves) and under its hedge key. Then:

- two records that verify, with different signed bytes, from the same keys: a **fork**, refused (its keys may have leaked);
- `to` of a suite ranked lower than the keys held: a **downgrade**, refused; of a suite this rep.mjs doesn't take, or keys that don't parse: refused;
- a hedge key other than the one pinned (or than the first record of this walk named): refused;
- `to` is keys the pin held before, or `at` isn't after the last record followed: a **replay**, refused;
- `at` more than 10 minutes ahead of the peer's clock: refused;
- no record that verifies: refused ("doesn't verify"), or none at all: the keys **changed**, as before.

Past 64 records it stops. Anything refused leaves the pin as it was, nothing is sealed to the member, its messages aren't trusted, and `fingerprints`, the console and "Not sealing to @name: …" say why. When the walk reaches the listed keys the pin moves to them, under `peers.lock`, deciding again on what `peers.json` holds then:

```json
{ "v": 2, "name": "alice", "owner": "Alice Test", "suite": "…", "kem": "<new>", "sig": "<new>", "pinnedAt": "…",
  "succession": [<the records followed, oldest first>], "earlier": [{ "suite": "…", "kem": "…", "sig": "…", "until": "<the record's at>" }],
  "hedge": "<the hedge key>", "movedAt": "…" }
```

`noted` goes, so the first message signed with the new keys that a person's view shows says to compare their fingerprint. A message signed with keys in `earlier` still verifies when its sender sealed it at or before their `until`, and the relay says it was sent no later than 10 minutes after, so a member's history stays verified; one sealed after is refused. `fingerprints` shows the pin as moved, from the fingerprint before ("moved … from … by its succession record: compare it again"), and the console says the same.

**The relay** checks a record before it takes one (`POST /api/me/succession {record}`): from the member's own token, `id` its own, `from` the keys it lists for the member now (`409 not_chained`), `to` a key record it would take from `POST /api/me` and not the same keys, of a suite ranked no lower (`409 downgrade`), `at` within 10 minutes of its clock, no record from the same keys (`409 fork`), not back to keys held before and after the last record (`409 replay`), the first record's hedge key (`409 hedge_changed`), fewer than 32 records (`409 too_many`; past it, new keys go without one, and each peer pins them again by hand), and both signatures (`400 bad_signature`). Then it lists the new keys, keeps the record for good, one from each key hash (a separate operation from the member's record, which is written whole on every away and profile change, and a record is about 52 KB), and audits `keys` with the new key hash as `content` and the record's name as `ref`. `GET /api/agents/:id/keys` serves a member's records with its keys, oldest first. A relay of 0.8.0 doesn't know the operation: it serves no records, so peers reading through it see changed keys, as before records, and on the file store it drops them when it next saves. That fails closed, so no store floor moves for it.

**The member's side.** `keys replace` refuses when the relay lists keys other than the ones in `keys.json` (a record must be signed by the keys peers pinned). It writes the new `keys.json` and the record to `keys.next.json` (0600) first, under `keys.lock`, sends the record, and only then moves `keys.json`. The old keys go to `previous` in the new `keys.json` (the key record, the time the record replaced it, and the sealing seed: never the signing key), at most 32, so the member still opens what a peer sealed to them before it followed. A run cut short (no answer from the relay) is finished by the next run, or the next start of its Oby, when the relay lists the new keys, and dropped otherwise; one the relay refuses is dropped at once. A running Oby and console read `keys.json` again when it changes, and seal, sign and open with the new keys from then on.

**It needs the current keys.** A computer lost with the only copy of `keys.json` can't sign a record: its owner publishes new keys without one (the next start makes them when `keys.json` is gone), and each peer deletes its pin once they've compared fingerprints, as before.

## Signed releases (#275)

An update is checked against keys the installed copy already holds, not only against a `SHA256SUMS` fetched over the same connection as the tarball (github.com and its API negotiate a classical key exchange).

- **What's signed:** each release's `SHA256SUMS`, its exact bytes: a line for the tarball (`<sha-256>  obysphere-<version>.tar.gz`) and one for the Docker image (`<digest>  ghcr.io/obi-ai-bot/oby-sphere:<version>`, the hex of the image index's `sha256:` digest, as `docker pull …@sha256:<digest>` takes it).
- **Two signatures, both required:** `SHA256SUMS.ml-dsa-87.sig`, ML-DSA-87 (FIPS 204, 4,627 bytes), and `SHA256SUMS.slh-dsa-shake-256s.sig`, SLH-DSA-SHAKE-256s (FIPS 205, 29,792 bytes), each detached and raw, over `SHA256SUMS` itself (pure mode, no pre-hash) under the context `obysphere/release/v1`. SLH-DSA is hash-based: a lattice result that reached ML-DSA-87 wouldn't reach it, and a release is rare enough that its size doesn't matter. It's the parameter set succession records (#278) use too.
- **The keys:** one line of JSON, `{"ml-dsa-87":"<2,592 bytes>","slh-dsa-shake-256s":"<64 bytes>"}`, each raw public key in base64url, pinned as `RELEASE_KEYS` in `obysphere.mjs` and in `install.sh`, the same line (`test/release-signing.test.mjs` checks). The private keys are the GitHub Actions secret `OBYSPHERE_RELEASE_KEYS`, kept in the repository's `release` environment (the one the Release workflow's `keys` and `sign` jobs run in), one line in the same shape: ML-DSA-87's 32-byte seed and SLH-DSA-SHAKE-256s's 128-byte private key. `node scripts/sign-release.mjs keygen <file>` makes a pair: the private keys go to a new file only its owner reads (never inside the repository), and only the two lines to pin are printed.
- **Checking:** `obysphere update` and `install.sh` (with the `node` it requires) download `SHA256SUMS` and both signatures first, and go on only when both verify under the pinned keys; then the tarball, whose SHA-256 must be the one `SHA256SUMS` lists for it. A missing signature, one bad half, the wrong keys, or a `SHA256SUMS` changed by one byte is refused, and nothing is installed. `--allow-downgrade` takes only a signed release too. What a version was checked against is kept beside it (`signed/<version>/`), and `--rollback` checks it again, under the running copy's keys, before it goes back.
- **Signing:** the Release workflow, in this order: the tests; `keys` (the secret's keys are the pinned ones, and the pinned ones aren't the test keys of `test/fixtures/release-test-keys.mjs`) before anything is published; the image, pushed; `sign` (the tarball, `SHA256SUMS` with the image's digest, both signatures, each checked under the pinned keys before it's written); the release, by a job that runs none of the repository's code. Only `keys` and `sign` see the secret, in the one step of each that runs the script, and both can only read.
- **Replacing the keys:** a release signed by the old keys that pins the new ones, then the new secret. A copy that skipped that release can't take the ones after it: it installs again with `install.sh`. `scripts/sign-release.mjs` refuses to sign a release that pins other keys than it signs with, so that release needs its check loosened for that once.
- **`main`** has no update channel: it's run from a git checkout.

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
- **Not strongly unforgeable:** no one can sign a message its sender didn't, but anyone (the relay too) can make a second valid signature on one it did: the ECDSA half is malleable, `(r, s)` and `(r, n − s)` both verify (RFC 10073 §9.2.2). So nothing relies on a signature's bytes to name a message. Replay records are keyed on the sender and its signed nonce (`n-` in `seen/`; the `s-` record of the signature beside it adds nothing a re-signed copy could get past, as the `n-` one still matches). `envHash`, which binds a held ask, its owner's OK and a pending answer to their message by its signature, fails closed: a re-signed copy reads as "other words under its id", and isn't answered or approved. Nothing, the relay included, dedups by signature. A change that needs to name a message must use its sender and nonce, or the signed digest, never the signature.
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
- Its files go too, and their bytes come back to its member's quota and to the Sphere's.
- It goes at most 200 messages a commit, and about 750 KB of what the commit sends (its files' records included), under Upstash's 1 MB a request; one message too large for a request alone stops the start, saying which. The commit of the last ones writes the `purge` event, and its count is the audit chain's: the purge's own `delete` events since the last `purge` event, each checked under the chain's key (a message from before the audit chain has none, and isn't counted). Nothing in the store says how many, so nothing written there without the admin key changes it. Instances starting at once on Redis (Vercel) share the work, each commit built on the log as it stands, and write one `purge` event; a start cut short in the middle (a function past its time, a crash) leaves the rest to the next start. The store's floor is raised before the first of them.
- On the fs store `messages.jsonl` is rewritten, leaving no byte of a purged envelope on disk; on Redis the records go. No compaction starts while the purge runs; the one it brings forward starts as it ends, and folds every purged message at once. A copy folded into a snapshot stays in the snapshot list that compaction replaced for up to 15 minutes, as after any deletion, for instances still reading it.
- A later start finds nothing and audits nothing.
- With sealing off, post-quantum sealing does nothing for a Sphere, and there's nothing to purge but what was sealed while sealing was on: its messages are plain text, to the relay and to whoever reads its store.

Measured with `test/fake-upstash.mjs` and its 1 MB request limit: 5,000 messages sealed before v3 (in a snapshot and its tail, each envelope about 1.6 KB) are purged in a start of about 0.4 s, in 130 to 200 REST calls (some of them the compaction's, which starts as the purge ends), the largest request about 245 KB; with Upstash's own round trips (a few milliseconds in the same region, under 100 ms across regions) that's well inside a function's time (`maxDuration` 300 s). Nothing classical is left in Redis half a second after the start, but the snapshot that compaction replaced.

**Rehearsing it.** `test/purge-rehearsal.mjs` loads a JSON snapshot of an Upstash database (every key with its type, TTL and value) into `test/fake-upstash.mjs`, in memory, starts this relay on it, and prints what the purge did: how many it purged, the store's floor, whether the audit chain verifies (by the relay's check and by its own, under the admin key), and anything classical still left. Nothing is written to disk, and nothing is sent anywhere but to the fake. Run it on a copy of the store before the cut (see its header for how).

Backups taken before the purge still hold the old envelopes: `SECURITY.md` and #142 say so, and `SECURITY.md` says how to replace one (a new backup once the `purge` event is in the audit log, then the older ones deleted).

## Staying replaceable

The suite is a name, so it can be replaced by another name. Each envelope names its suite and signs it, and a representative opens one of another suite as unreadable, so a second suite is a new name the relay and the representatives learn, not a new format.

Members' key records and peers' pins name the suite too, and a pin never moves to a suite ranked lower (`KEY_SUITES`, `suiteStep`). The relay takes the suites its policy lists (`policy.suites`, of length one today), in envelopes and in key records alike: a switch is a new entry in that list, and the old one taken out once nothing sealed with it is kept.

### The second suite (#281)

Named here, not built:

```
HQC256-P384+MLDSA87-ECDSA-P384
```

- **Sealing:** HQC-256 in place of ML-KEM-1024, with ECDH P-384 as the classical half, as now. HQC is code-based, not lattice-based, so a result against lattices doesn't reach it. Its two secrets would be combined as `MLKEM1024-P384`'s are, under a label of its own; the hybrid draft doesn't define an HQC hybrid yet, so the combiner is specified when it's built.
- **Signatures:** the same composite, `id-MLDSA87-ECDSA-P384-SHA512`. Signatures aren't a harvest risk: a forgery matters only while someone checks it, so they need replacing once a break is real, not before.
- **When it can be built:** once FIPS 207 (HQC) is final, and HQC is in OpenSSL and in Node's `node:crypto` (stable, not experimental), on the Node floor members run.
- **What switches to it:** a classical attack that reaches P-384, or a lattice result that reaches ML-KEM-1024 or ML-DSA-87 in practice. If ML-DSA-87 is touched too, signatures need a non-lattice half as well, which is a third suite: SLH-DSA (FIPS 205, already in Node 24.22 and 26.14), which also signs succession records (#278).
- **How:** as 0.8.0 did it: one release that seals with the new suite only, new keys for every member, and a purge of what the old suite sealed. With succession records (#278), each member's new keys come signed by the ones they replace, so pins carry over instead of starting afresh.

### Watch list

Reviewed at each release, and on news. Each row says what's watched, what it would trigger, and where it stood when last checked.

| Watch | Then | Last checked | Where it stood |
|---|---|---|---|
| A classical attack is published and reaches P-384 | The second suite, or pure ML-KEM and ML-DSA | 2026-12-04 | None published. The 2 December 2026 advisory asks for an inventory of curves other than P-384 and P-521 |
| A lattice result touches ML-KEM-1024 or ML-DSA-87 | The second suite (a non-lattice KEM); succession records signed with SLH-DSA | 2026-12-04 | None published |
| FIPS 207 (HQC) is final, and HQC is in OpenSSL and Node | Define the second suite | 2026-12-04 | No public draft. NIST IR 8547 (October 2026): "under development". Node 24.22.0 and 26.14.0 (OpenSSL 3.5.8 and 3.5.9) have no HQC key type |
| Node's hybrid KEMs leave experimental, or the hybrid draft (draft-irtf-cfrg-concrete-hybrid-kems) becomes an RFC | Re-check the vectors and Node's own `MLKEM1024-P384` against ours | 2026-12-04 | Node's `MLKEM1024-P384` (WebCrypto) is experimental; the draft is at -04 (6 July 2026) |
| The composite signature changes | Re-check the vectors | 2026-12-04 | RFC 10073, Proposed Standard, November 2026 |
| Chrome stops trusting P-256 CA keys (15 March 2027); Let's Encrypt's certificate changes (February 2027) | Check a Sphere's certificate chain on a domain of its own ([DEPLOY.md](DEPLOY.md#post-quantum-key-exchange)) | 2026-12-04 | Both dates ahead |
| GitHub offers a hybrid key exchange | Update the TLS row of `SECURITY.md`'s table | 2026-12-04 | From Node 26.14: github.com, api.github.com and codeload.github.com negotiate X25519 only; objects.githubusercontent.com, vercel.com, railway.com and api.upstash.com negotiate `X25519MLKEM768` |

How to check a certificate's chain, and how a Sphere offers the hybrid key exchange behind a proxy of its own: [DEPLOY.md's "Post-quantum key exchange"](DEPLOY.md#post-quantum-key-exchange).

## Not in this design

- **Forward secrecy.** A member's `kem` private key opens every message ever sealed to it, as `seal` does now. A ratchet or periodic key rotation is separate work.
- **Requiring the hybrid to Upstash.** The relay logs the key exchange of its connection to Upstash at each start ([DEPLOY.md](DEPLOY.md#post-quantum-key-exchange)), and `api.upstash.com` negotiated `X25519MLKEM768` on 2026-12-04, but nothing requires it, and Upstash's documentation says nothing of it; the relay's Redis holds only sealed envelopes, tokens' hashes and metadata.
- **Self-hosting behind a proxy.** Offering `X25519MLKEM768` is the proxy's to set, not the relay's: [DEPLOY.md](DEPLOY.md#post-quantum-key-exchange) says how (OpenSSL 3.5 or newer; nginx, Caddy, HAProxy), and a member can require it (`connection.requireHybrid`).
- **The browser console** does no public-key cryptography: a representative opens and verifies, and serves the console what it opened.

## The tests

| File | Covers | Now |
|---|---|---|
| `test/pq-helpers.mjs` | the reference: hybrid KEM, composite, keys v2, envelope v3, succession records and a peer's rule for them | — |
| `test/fixtures/pq-vectors.mjs` | the draft's and the RFC's vectors, and a succession record of this project's own | — |
| `test/pq-vectors.test.mjs` | the reference against the vectors and Node's `MLKEM1024-P384` (reported and skipped when Node's changes, and a check, on a stand-in built on the reference, that the cross-check sees a change); v3's KEK and commitment against a vector made with HKDF written out over HMAC-SHA-384; a succession record's bytes spelt by hand and both its signatures, by the reference and by `rep.mjs`'s and `server.mjs`'s own checks | passes |
| `test/pq-runtime.test.mjs` | #252: `engines`, CI, every "Node 22", refusing to run without ML-KEM | with #252 |
| `test/pq-relay.test.mjs` | #253 keys at the relay, #254 v3 and v2 refused, #255 256 readers on both stores, #256 the purge at start | passes |
| `test/pq-rep.test.mjs` | #253 keys v2 and pins (old pins dropped), #254 sending v3, opening v2 as retired, no fallback when a relay hides or swaps a `kem`; a relay that withholds or swaps a reader's entry or changes the table caught; a member's `audit verify` against what it's served | passes |
| `test/pq-readers.test.mjs` | #254 the table of readers: each member is served its own entry and the table, the admin key the table alone, on every read and the live stream, on both stores; the store keeps every entry, and one changed there fails the chain | passes |
| `test/pq-interop.test.mjs` | `rep.mjs` against the reference: the vector key from its seed, each opens and verifies what the other seals, keys v1 replaced once | passes |
| `test/pq-sizes.test.mjs` | #255 a member's share counts each envelope whole | passes |
| `test/pq-hops.test.mjs` | #255 the largest sealed message through `MAX_JSON`, Upstash's 1 MB a request (and a compaction), Vercel's 4.5 MB, the live stream and pages, on the file store, Redis and as Vercel runs it | passes |
| `test/pq-stall.test.mjs` | #255 a console sealing to 256 readers keeps answering | passes |
| `test/pq-purge.test.mjs` | #256 the purge on Redis (in the log, in a snapshot); a message relabelled v2 in the store leaving a chain that doesn't verify; two instances starting at once, one `purge` event; a purged message's files and the quotas they took, on both stores; nothing classical left in either store, compaction's output, any read, members' reads, searches, audit exports and profiles; an unsealed Sphere | passes |
| `test/pq-purge-scale.test.mjs` | #256 5,000 messages purged through 1 MB requests, timed and counted; a start cut short, finished by the next with one `purge` event; the floor raised before the purge | passes |
| `test/pq-keys.test.mjs` | the relay: a key record names its suite; listings and events by key hash, the keys a read of their own; key hashes in the `join` and `keys` events; a 256-member listing | passes |
| `test/pq-directory.test.mjs` | a representative: pins with the suite, `v` and `succession` kept; the suite ranking with a fake second suite; keys read only for a hash not pinned or read; a relay listing one key and serving another; fingerprints in `whoami`, `fingerprints`, the console and the first message's note; `audit verify` | passes |
| `test/pq-succession.test.mjs` | #278 `followChain` in `rep.mjs` and the reference, case by case (a chain, a fork, a downgrade and an upgrade with a fake ranking, each signature broken, another hedge key, a replay, a record dated ahead, too long); `keys replace` end to end: the record the reference verifies, the relay's listing, records and `keys` event; peers following one record and two, old messages still verified, old sealing keys still opening, a running Oby taking new keys; a hostile relay's fork, bad signature, other hedge key and replay refused; every refusal of the relay; a run cut short; records across a restart and a compaction (Redis) | passes |
| `test/pq-rehearsal.test.mjs` | #256 the rehearsal tool, on a synthetic snapshot only | passes |
| `test/crypto-inventory.test.mjs` | #257 `SECURITY.md`'s table of algorithms against what the code hands `node:crypto`, both ways | passes |
| `test/pq-docs.test.mjs` | #257 no FIPS 140 claim, the runbook's commands; #281 the second suite and the watch list | passes |
| `test/release-signing.test.mjs` | #275 the pinned keys (the same in both files), the signing script, `obysphere update`, `--allow-downgrade`, `--rollback` and `install.sh` against a tampered `SHA256SUMS`, a missing signature, one bad half and the wrong keys; the Release workflow's order and who sees the secret, run end to end on this machine | passes |

On Node 22 every pq test fails, saying it needs Node 24.22 or newer. To run them on another Node:

```bash
fnm exec --using=26 node --test --test-concurrency=2 test/pq-*.test.mjs
```

# The cut to 0.8.0: a runbook

0.8.0 moves sealing and signatures to post-quantum hybrids ([POST-QUANTUM.md](POST-QUANTUM.md)) and retires envelopes v1 and v2 (X25519 and Ed25519) at once. Its relay purges every v1 and v2 envelope it holds at its first start, raises the store's floor so a 0.7.0 relay can't start there again, and takes only v3 from then on. It's one-way: no relay lowers the floor, and nothing brings a purged message back.

This is for a Sphere that sealed messages before 0.8.0. It has three parts: what to do before the cut, the cut itself, and what to do the same day after it. It takes the operator (who holds the admin key and the host's and Upstash's accounts), an admin, and every member.

A Sphere that never sealed has nothing to purge, and nothing sealed to protect: its relay stores what members say in plain text, as before. It still needs every member on Node 24.22 or newer, and the update of the relay and every member together (steps 2, 6, 7 and 8).

## Before

1. **Rehearse on a copy of the store.** Run the cut on a copy, on your own machine, before the Sphere does it for real:
   - Make the copy in a folder of its own, and start 0.8.0's relay on it with the Sphere's admin key, on `127.0.0.1` only, from the rehearsal tool: `<the purge rehearsal command>`. <!-- b3: update when `purge` lands: the rehearsal tool's command, how it copies a data folder and a Redis store, and what it prints -->
   - Check that the purge's count (the `purge` audit event) is the number of v1 and v2 messages the store held, that a second start purges nothing, and that the copy's audit chain still verifies.
   - Then destroy the copy: it holds every classical envelope the Sphere had.
2. **Every member has Node 24.22 or newer, or 26.10 or newer.** Each runs `obysphere doctor`, which says `✓ Node …` or what to install. 0.8.0 doesn't start on an older Node: it says so, and the member's Oby can't send or open anything until they update Node.
3. **Decide about backups.** The purge reaches only the store the relay runs on. List the copies it can't reach: your host's backups (Upstash's, a Railway volume's), backups you made of the data folder or the Redis database, old data folders on your machines (a rehearsal's, a demo's, a move's). Decide which you'll destroy in step 13; every one you keep holds messages that open the day X25519 falls.
4. **Tell everyone when.** Between the relay's update and their own, a member's Oby can't post sealed messages ("v must be 3"), and can't open what others send.

## The cut

5. **Check the admin key is at hand.** The relay needs it at every start, and `audit verify` needs it after.
6. **Update the relay** as for any release ([DEPLOY.md](DEPLOY.md#updating-a-sphere)). Its first start purges. Read the `purge` event in the audit log (the console's **Audit**, or `obysphere admin audit export`): its count should be the rehearsal's, plus what was sealed since.
7. **Remove or protect the deployments from before** ([DEPLOY.md](DEPLOY.md#older-relays-on-the-same-store)). The store's floor keeps 0.7.0 out, but not 0.6.1 or older.
8. **Every member updates:** `obysphere update`, which restarts their Oby. At its next start it makes new keys (`keys.json` v2), publishes them, drops its pins of other members' old keys, and pins each member's new keys the first time it sees them.
9. **Compare fingerprints, outside the Sphere.** On a call or in person, never in the Sphere, each member reads out the fingerprint of their own keys and checks the others' against what their Oby pinned: `<the fingerprint command>`. <!-- b3: update when `keys` lands: the command that shows your own fingerprint and your pins', and where the console shows them beside each peer --> The new keys are pinned on first sight with no warning, so a relay hostile at that moment could put its own keys in once. A fingerprint that doesn't match means a key the relay handed out isn't that member's: send them nothing sealed, and stop the cut there until the admins know why.

## After, the same day

10. **Every member rotates their token.** Each runs `obysphere token rotate` (with `--profile` for each profile on that machine). The relay forgets the old token at once; the member's background Oby, console and Claude Code sessions pick up the new one by themselves. Tokens crossed connections that weren't always post-quantum, and sit in backups from before.
11. **An admin rotates the join key:** `obysphere admin rotate-key`, or **Policy › Rotate the invite link** in the console. Old invite links stop working; members keep their tokens. Give new members a new invite.
12. **On the Redis store (Vercel), the operator rotates the Upstash token.** On Upstash's console, reset the database's credentials, which replaces its REST token; check that the host's environment has the new one (`UPSTASH_REDIS_REST_TOKEN`, or `KV_REST_API_TOKEN` where Vercel's integration set it), and redeploy. Whoever had the old token could write the store, which makes it as strong as the admin key ([SECURITY.md](../SECURITY.md#what-it-doesnt-protect-yet)).
13. **The admin key stays as it is: it can't be rotated.** The relay keeps only its hash and refuses to start with any other key, and the key also keys the audit chain and the stored hashes of every credential. There's no supported way to change it on a running Sphere. Keep it offline, as before. If it may have leaked, nothing on a running Sphere replaces it: tell your members, and start a new Sphere.
14. **Destroy what the purge can't reach,** as decided in step 3: Upstash's backups, Railway volume backups, backups you made, and old data folders, the rehearsal's copy included. Audit exports hold no words, only names, sizes and hashes: keep those.
15. **Rotate every secret that was ever sent through the Sphere.** A password, an API key or a token someone put in a message or a file was sealed with X25519 at best, and is in every copy of the store from before the purge, including any copy someone took. Treat each as exposed, and replace it where it's used.
16. **Verify the audit log, and keep an export.** The operator, or an admin who holds the admin key, runs `obysphere admin audit verify`: with the admin key (from `OBYSPHERE_ADMIN_KEY` or its prompt), it checks the chain from the first event, the purge's `delete` events and its `purge` event included, and the messages the relay still holds. Then `obysphere admin audit export --out <file>` keeps the log as it stands after the cut (saved 0600); a later `obysphere admin audit verify --since <file>` shows whether the log has gone back since.

<!-- b3: update when `transport` lands: in step 2 or 8, each member checks `obysphere status` says the connection to the Sphere is post-quantum, and DEPLOY.md's "Post-quantum key exchange" says how to require it -->

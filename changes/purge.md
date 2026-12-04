### Sealing

- **The purge at start is audited once, with its whole count, however the start goes.** It goes 200 messages a commit, and each instance counted only the commits it wrote: on Vercel, instances starting at once shared the work and each wrote a `purge` event with its part (two events, 250 and 200, for 450 messages), and a start cut short in the middle (a function past its time, a crash) left the next to audit only what it purged itself, or, cut short after its last deletion, no `purge` event at all. The store now counts what's purged so far (`purging` in the Sphere's record), and the commit of the last ones writes the `purge` event with the whole count. ([#256](https://github.com/obi-ai-bot/oby-sphere/issues/256))

### Tests

- **`test/pq-purge.test.mjs`** also has two relays starting at once on one Redis store, each with an address of its own on one database so their commits are held in turn (each message deleted once, one `purge` event saying 450).
- **`test/pq-purge-scale.test.mjs`.** A start cut short after its first commit, or after its last deletion, finished by the next start with one `purge` event saying how many in all, the floor raised before the purge.
- **`test/fake-upstash.mjs`** can share its database with another fake (two addresses, one store), drop a command a test holds (a start killed mid-request), and say the largest request it took.

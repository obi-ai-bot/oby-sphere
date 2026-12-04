### Fixed

- **Keying the stored hashes at the first start commits at most 400 KB at once.** It committed 200 members' records at a time, and a record with keys v2 and a full profile is about 9 KB: 1.8 MB, past Upstash's 1 MB a request on its free plan, so the relay couldn't start. Records from before 0.7, which is what it keys, are smaller; now a commit takes 200 records or 400 KB, whichever comes first (`test/credhash.test.mjs`).

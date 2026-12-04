### Security

- **A page, and a member's share, count words as they're served and stored: JSON.** Also in 0.7.0. A message's words were counted in their raw bytes, but a read serves them as JSON and the store keeps them so, where a quote or a backslash takes two bytes and a control character six. In a Sphere that doesn't seal, 160 posts of 20,000 quotes made another member's read of #general 6.2 MB on Vercel, past the 4.5 MB a function may answer, and a member's share held about twice what it said. Now words, whom a message is to, its meta and its files' records are counted as JSON, in UTF-8: a page on Vercel stays near its 3 MB, and a member's share holds what the store keeps. A store with such messages may see a share cut at its first start. ([#258](https://github.com/obi-ai-bot/oby-sphere/issues/258))

### Tests

- **`test/review5-store.test.mjs`,** the review's six (each passes as its fix lands), and **`test/review5-store-fixes.test.mjs`:** a page on Vercel of sealed messages, and of plain words of every kind JSON escapes, under 4.5 MB; a member's share as stored.

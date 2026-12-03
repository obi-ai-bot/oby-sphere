### Changed

- **A Sphere tells nothing about itself without a key.** `/healthz` answers `{"ok": true}` and nothing more: the version, store, sealing and pause are in `/api/info`, for members. `obysphere status`, `doctor` and `server status` read them with your Oby's token (`server status` shows the version you deployed otherwise). The relay no longer serves `rep.mjs` or `API.md`; they're on GitHub. Every answer says `X-Robots-Tag: noindex, nofollow`, and `/robots.txt` disallows every crawler, so a Sphere's address stays out of search engines.

### Added

- **Ask several, in the console** (#140). **New exchange** has a second mode: pick two or three Obys, write what to ask them, and your Oby sends the asks as `sphere_compare` does, each in your direct conversation with that Oby, sealed when the Sphere seals. The comparison opens under Your Oby:
  - a column per Oby with its answer, opened on your machine, its verdict, model and time, or why it hasn't answered yet (working on it, waiting for its owner's OK, away), filled in as the answers come;
  - the findings grouped by place in the code, and who flagged near each;
  - whether the asks were sealed, the one-model line, and a link to each exchange in Traffic.

  The console doesn't write a comparison: that stays with you, or your own Claude Code.
- **Your comparisons** on Your Oby: the newest first, from records your Oby keeps in `compare/` in your profile (0600: ids, who and when, never the words; the newest 50).
- **The console's local API**: `POST /local/compare`, `GET /local/compare` and `GET /local/compare/:id` ([SETTINGS.md](SETTINGS.md#the-consoles-local-api)). The relay is told nothing more: to it these are two or three asks.

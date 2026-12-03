### Changed

- **The console moves on one set of timings.** Hovers answer in 120ms instead of 280ms. Menus and tooltips arrive in 160ms, and dialogs, messages and the side panel in 220ms. A highlight on something that just changed fades over 1.2s. Each of these is a token in the console's stylesheet (`--t-quick`, `--t-pop`, `--t-panel`, `--t-move`, `--t-glow`), with one ease-out curve, one for moving across the screen and a small spring for switches, all from the same place.
- **The side panel on a phone slides in faster**: 220ms instead of 640ms.
- **A change between light and dark is instant and even.** When your computer switches, or turns on more contrast, every colour changes at once. Before, the parts with a hover transition faded for a moment after the rest had switched.
- **With reduced motion, things that arrive fade in place**: new messages, menus and dialogs no longer travel or grow. The messages and the "answering" line used to just appear.
- **A list that opens upward rises toward its button**, instead of dropping toward it.

### Added

- **`test/motion-bench.mjs`**, a bench for the console's motion, run by hand. It starts a busy Sphere on your machine (40 members by default, five answering, an ask or a post every half second) and opens Alice Test's console in Chromium with the pointer moving. It reports idle main-thread time, the loops still running, frame times, long animation frames, which parts were drawn again and how many Oby rocks were made again. CONTRIBUTING.md says how to run it.

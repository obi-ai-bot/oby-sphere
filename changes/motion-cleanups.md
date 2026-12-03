### Changed

- **A rock's eyes get a layer of their own only while they follow the pointer.** They had one all the time, so a page full of Obys kept 95 to 138 composited layers that each hold memory. A blink or a glance is an animation the browser gives a layer for its moment. On the bench (40 members), the page has 13 layers at rest instead of 138, with the same frame rate and pointer cost.
- **Opening the Overview again doesn't leave the old map watched.** The map has one ResizeObserver and one IntersectionObserver, which watch whichever map is drawn now.
- **`test/motion-bench.mjs` counts the page's composited layers** at rest.

### Fixed

- **A test of the Members page no longer fails just after midnight.** It drew a member who went offline a minute earlier, which in the first minute of a day was yesterday ("Offline since Wed 23:59" instead of a time).

### Changed

- **A console at rest is nearly at rest.**
  - Every Oby rock used to blink through an endless animation of its own, so a page with 58 rocks drew a new frame 60 times a second, forever.
  - Now one timer blinks the rocks in sight, each on its own beat. Blinks due together start in the same frame.
  - With many rocks in sight each beat is longer, so the page blinks about three times a second at most.
  - On the bench (40 members, the Overview), the main thread at rest went from 71ms to 30ms of work a second, and from 46 endless loops to none.
- **A rock drawn again keeps its rhythm.** Blinks are timed by the page's clock, not by when the rock was drawn, so a live update no longer sets some rocks blinking at every redraw and stops others altogether.
- **The eyes follow the pointer on a small spring.** They lag a touch, settle, and keep their speed when the pointer turns, instead of easing on a fixed curve that started over with every move.
  - Where each rock is gets read once and kept until the page scrolls, changes or is resized. The pointer's cost fell from 1.3ms to 0.12ms a frame, and from 55 layout reads a frame to 6.
  - At rest, a glance one way or another is a transition the compositor runs.
- **Eyes and blinks move with `transform`**, which Chrome runs off the main thread for an SVG; it doesn't for `translate` or `scale` on their own.
- The Sphere's front door shares this code, as it shares the rocks.

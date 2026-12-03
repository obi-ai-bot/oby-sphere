### Changed

- **A live update changes only what changed.**
  - The console used to draw a part again whole with each event: the map, the side panel's pages, Recent asks, the "answering" lines, Your Oby's waiting cards, a running exchange's trace and the conversation after a delete.
  - Now the new markup is patched in: what is the same element before and after stays as it is.
  - On a busy Sphere this means:
    - the rocks on the map keep looking at your pointer and blinking on their beat, instead of snapping back each time;
    - the "working" ring, the busy arrows and the shimmer on "Working" run their whole loop instead of starting over;
    - an "answering" line stays put instead of sliding in again with every message;
    - a waiting card stays put when another arrives;
    - the control you're on keeps the focus.
  - On the bench (40 members, the Overview, 15 seconds of traffic), the rocks made again went from 1457 to 28: only those in new rows.
- **The same Oby rock is kept, never drawn again.** Each rock says which rock it is (`data-rock`), and the redraw check no longer counts its freshly numbered SVG ids as a change. The side panel's page list stays as it is when nothing in it changed.
- **The map moves at most once a frame**, however many Obys change at once or however often the window is resized.

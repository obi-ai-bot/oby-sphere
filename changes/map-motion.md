### Changed

- **The map moves.**
  - When an Oby joins or leaves, or the map changes size, every rock glides to its new place on the ring, instead of jumping there.
  - The arrows and their counts step aside while the rocks glide, and come back drawn where they now go.
  - An Oby that arrives fades and grows in; one that leaves fades out.
  - An arrow that appears fades in.
- **The dot that travels along an arrow is lighter.** It runs on the compositor (a transform) instead of laying the page out every frame, slows as it arrives and fades at the end.
- **A crowded map no longer piles names on each other.** With many Obys, a name that would lie over another, or under an arrow's count, waits until you point at its rock or reach it with the keyboard. Your Oby's comes first, then those waiting on someone or at work. A screen reader still hears every name.
- **The map draws itself again only when its own size changes**, at most once a frame. Its loops (the working ring, the busy arrows, the shimmer) pause while it's scrolled out of sight.

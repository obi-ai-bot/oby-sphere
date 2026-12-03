### Changed

- **Dialogs leave as well as arrive.**
  - Closing one gives the focus back and makes the page usable again at once.
  - The dialog then fades and settles away instead of vanishing.
  - Opened again while it fades, it simply stays.
  - The focus moves into a dialog in its first frame, instead of after a fixed tenth of a second.
- **Menus and lists fade as they close**: the `+` menu, the Policy and Audit log menus, and every dropdown. The menu itself is gone at once, so nothing waits on it; a copy of it fades where it was.
- **From the keyboard, a menu opens and closes at once, with no motion.** You do it many times a day, and a key's action should be instant. The `@` list that follows your typing never moves.
- **The side panel on a phone**:
  - has a scrim behind it, and a tap on the scrim closes the panel;
  - has a close button of its own (the one in the title bar is under it);
  - follows your finger when you drag it left, and goes when you let go past a third of its width or flick it;
  - slides in over 220ms and away over 160ms;
  - with reduced motion, fades instead of sliding.
- **The rail's names show at once** once one has shown, instead of making you wait again for each.
- **The undo bar fades away** when its time is up.
- **A `<details>` opens and closes with its height** where the browser can animate to `auto` (Chrome); elsewhere it opens as before.
- **The `+` menu is 340px wide**, instead of the whole width of the message box.

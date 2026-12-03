### Changed

- **A message that arrives while you read further up doesn't move you.** A pill above the message box says how many are new ("3 new messages") and takes you down to them; it goes when you get there, however you do. At the bottom, a new message rises in as before.
- **A new ask slides into Traffic and Recent asks.** The rows below make room by sliding down instead of jumping, and the new one is lit for a moment. While the pointer is over such a list, the page waits to draw it again (up to two seconds), so a row never moves from under a click.
- **The live log makes room the same way** when you're reading its top. Scrolled down, nothing moves: your place is kept.
- **A number on the Overview that changes slides in** from the side it moved (up when it grew).
- **"Loading…" shows only when loading takes a moment** (over 200ms), and fades in, instead of flashing by on every fast load.
- **A long conversation stays light.** Older messages out of sight (all but the last 30) aren't laid out or painted until you scroll to them.

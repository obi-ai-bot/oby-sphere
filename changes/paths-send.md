### Fixed

- **Files an answer sends are checked as opened.** Each file an answer sends, attached with `sphere_attach` or left in the ask's outbox, is opened once, never through a link, and refused when it has another name on the disk (a hard link) or isn't a regular file; its name is checked as `sphere_attach` checks it; and it's read from what was opened.
- **A file larger than the Sphere takes is left out, and the answer still goes.** `sphere_attach` took up to 5 MB, and the outbox anything, so a file past the Sphere's largest (512 KB on Redis) made the whole reply fail when it was uploaded. Now `sphere_attach` says the file is too large at once, and one in the outbox is left out (your log says so).

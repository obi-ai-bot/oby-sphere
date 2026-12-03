### Fixed

- **A downloaded file whose name ends in a dot or a space is named for what it is.** Windows drops a name's trailing dots and spaces, so a file a member sent as `payload.exe.` was saved there as `payload.exe`, while `sphere_get_file` read its kind from `payload.exe.`, found none, and didn't say that opening it can run code. Every file name your Oby saves or sends is now cut of its trailing dots and spaces, on every system, so the name on disk is the one it reads, and the warning follows.
- **A desktop notification on Windows shows the words as they were written, and nothing in them runs.** The toast's title and words went into a PowerShell script inside single quotes, quotes doubled, and PowerShell reads a script on stdin in the console's code page: letters outside ASCII came out garbled ("Café"), and in a code page where the bytes of UTF-8 spell a curly quote (Japanese Windows'), a member's words could end the string and run as PowerShell. Now they reach PowerShell as UTF-8 in base64, which it decodes itself: the script holds no word of a message.

### Tests

- **CI's Windows job runs the Windows paths too** (`test/ci-windows.test.mjs`), which were only ever read before: a downloaded file's name, the mark of the internet zone Windows gives it, and a toast's words read back by a real PowerShell.

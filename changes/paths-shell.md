### Fixed

- **The read-only shell holds each command to the folders by its options.** `rg`, `grep`, `find` and `wc` are no longer among its commands (`shell: read`): they have options its rules, which Claude Code matches against a command as written, can't hold to your folders. An answer still searches and lists files with Claude Code's own Grep and Glob, which stay inside them. The read-only shell is now `ls`, `cat`, `head`, `tail`, `git log`, `git show`, `git diff`, `git status` and `git blame`.

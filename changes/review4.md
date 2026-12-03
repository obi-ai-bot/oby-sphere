### Security

- **The plugin's guard reads a profiles folder by the shell spellings it missed** (#220). The shell read these as `~/.obysphere`, and the guard let them through, to a profile's token too:
  - an escape inside `$'…'` quotes (`~/$'\056obysphere'`), or the console's `/local` written the same way;
  - zsh's own glob syntax (zsh is macOS's shell): a group in a word (`~/.obyspher(e)`, `(e|x)`), a `(D)` qualifier that lets `*` match dot folders, and `extendedglob`'s `#`, `^`, `~` and `(#…)` flags; bash's extglob too (`@(e)`);
  - a `*` or `?` after an option set in the same command lets it match dot folders: bash's `shopt -s dotglob`, `GLOBIGNORE` or `BASHOPTS`, ksh's `FIGNORE`, zsh's `setopt globdots` in any of its spellings, `set -4` or `options[globdots]`;
  - a class by name in a bracket expression (`.[[:alpha:]]bysphere`), and a brace sequence of characters (`{-..0}obysphere`: `{-..0}` is `-`, `.`, `/` and `0`) or zsh's `braceccl` (`{-.}`).

  Now `$'…'` is decoded as bash and zsh decode it, zsh's and bash's glob syntax is read as widely as a shell reads it, and where the command sets a dot-matching option, a glob's `*` and `?` are read against the folders on disk, dot folders included (a `**` from a folder that holds a profiles folder is refused). Ordinary commands with `$'\n'`, subshells, `$(…)`, arrays, zsh qualifiers and other shell options pass as before. An option set in your shell's own startup files is still beyond what the guard sees.

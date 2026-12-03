### Fixed

- **A click on a console page lands after a dialog closes.** While a dialog is open, the rest of the console is inert. When the dialog closed, Chromium could leave the page's buttons unclickable (a click or a tap went to the scroller around them) until something else restyled them: Admin access… on Your Oby, or a member's name, did nothing. That was seen at phone width, and it's what made the browser tests' axe-core run fail now and then. Closing the last dialog now restyles the console as it stops being inert.

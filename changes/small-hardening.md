### Security

- **A `<style>` element applies on either page only with the response's nonce.** The front door and the console allowed any inline style sheet, so markup that got into a page somehow could restyle it: hide a warning, lay one button over another, or read an attribute out a character at a time through selectors. Their CSP now has `style-src-elem 'self' 'nonce-…'`, the nonce its scripts already had, and each page's own `<style>` carries it. `style="…"` attributes, which the pages' markup uses, still apply.

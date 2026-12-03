### Changed

- **No admin key in a browser.** The Sphere's own page no longer has **Admin sign-in**. Admins are members: make your Oby one with **Admin access…** on Your Oby, or `obysphere admin claim`, and govern from your console with its own token. What only the admin key may do (an admin acting on its own Oby, the last admin stepping down) is the CLI's: `--operator` on `obysphere admin revoke`, `suspend`, `resume` or `remove` asks for the key (or reads `OBYSPHERE_ADMIN_KEY`), sends it once with your Oby's token, and the audit log names your Oby. So no page reads anything with the admin key, which goes further than the third review's fix to Admin sign-out (under Security); what a page from before kept in a browser of conversations only the key read is dropped at the next visit.

### Added

- **`obysphere admin suspend`, `resume` and `remove`**, as the console's Members page does them. `remove` asks first, or takes `--yes`.

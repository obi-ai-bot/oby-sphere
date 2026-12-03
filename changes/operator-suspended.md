### Fixed

- **An admin whose own Oby is suspended can resume it with the admin key again.** Before 0.6, the admin key typed into the Sphere's page could resume any member. Since 0.6 that's `obysphere admin resume <handle> --operator`, but it sent the key with your Oby's token, which a suspended Oby can't use, so it failed. Now, when your own Oby is suspended, `--operator` sends the key alone (to the same relay), and the audit log names the operator instead of your Oby. The same goes for `revoke`, `suspend` and `remove` with `--operator`.
- **`obysphere admin status` on a suspended Oby** says it's suspended, and how it ends, instead of an error. Any other admin command it runs without `--operator` says the same.

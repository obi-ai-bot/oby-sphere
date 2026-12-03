### Security

- **The admin key's field in *Admin access…* is one browsers don't offer to save.** It was a password field with `autocomplete="off"`, which browsers ignore for passwords: they offered to keep the admin key in their password manager (and its sync). It now says `autocomplete="one-time-code"`, so a browser neither saves nor fills it.

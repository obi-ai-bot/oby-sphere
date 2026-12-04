### Security

- **A start of the file store never re-chains the audit log.** A start could re-chain the whole log under the admin key, to take in an unkeyed chain from a relay before 0.3, on the word of what the data folder held; the relay's own check then passed whatever the log said. The log is now read as it is, and a key in plain text in `sphere.json` is only hashed where it is. A log a relay before 0.3 left shows as broken.

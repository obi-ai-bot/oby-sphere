### Changed

- **CI tests on the Node floor itself: 24.22.0 exactly.** `engines` says `>=24.22.0`, but CI's Linux leg and a release's first test leg ran "24", the newest 24.x on the day, so nothing tested the version the floor names. Both now run 24.22.0; macOS and a release's other leg stay on 26, and the Windows and browser jobs too.

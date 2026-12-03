#!/bin/sh
# Take the data folder (a volume may be mounted as root), then drop to `node`: Node takes that
# user's groups, its group and then the user, and sets HOME, before it loads the relay (as su-exec
# did, with no package of its own to install).
set -e
DATA="${SPHERE_DATA:-/data}"
mkdir -p "$DATA"
if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA"
  chmod 700 "$DATA"
  exec node -e 'process.initgroups("node", "node"); process.setgid("node"); process.setuid("node"); process.env.HOME = require("os").userInfo().homedir; process.argv.splice(1, 0, "/app/server.mjs"); import("/app/server.mjs");' -- "$@"
fi
exec node /app/server.mjs "$@"

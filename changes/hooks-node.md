<!-- The pending changelog for #273's node lookups: the release commit folds it into CHANGELOG.md. -->

### Upgrading

- **The plugin's MCP server comes as a bundle** (#273). Update the plugin with `claude plugin update obysphere@obysphere`, then `/reload-plugins` or restart Claude Code. Its server, which answers the guard, is now `obysphere.mcpb`, which Claude Code unpacks into a folder of its own. If you set `CLAUDE_CODE_SKIP_PLUGIN_MCP_BUNDLES`, Claude Code starts no plugin's bundle: the plugin then has no tools, and the guard refuses every tool call it would judge, until you unset it.

### Security: the plugin's guard

- **The plugin's MCP server never runs the open project's `node`** (#273). Claude Code started it as `node`, found on your PATH in the folder you have open: on macOS and Linux, a PATH entry that isn't a full path (`.`, `node_modules/.bin`, an empty one) let a project put its own `node` first, and that `node` ran the server, and with it the guard, as you. The server now comes as an MCP bundle whose manifest starts `/bin/sh` with the bundle's `node.sh` on macOS and Linux, which runs the server with the first `node` in your PATH's full folders only (the entries that start with `/`), and `node` on Windows, where Claude Code 2.1.334 or newer already takes it from PATH and never from the open folder. Its name is the same, so the guard's hook and the channel reach it as before. The bundle is built from `plugins/obysphere/mcpb/`, the same bytes every time (`node plugins/obysphere/mcpb/build.mjs`), and a test fails while the committed bundle isn't what those files build. The session-start hook still runs `node` by name once a session (Claude Code has no `mcp_tool` hooks at session start): keep PATH entries that aren't full paths off your PATH.

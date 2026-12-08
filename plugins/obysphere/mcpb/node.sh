# The plugin's MCP server on macOS and Linux starts here. Claude Code runs it as
# `/bin/sh node.sh <the server's script> [arguments]` (the bundle's manifest.json, its "darwin"
# and "linux" commands), and this runs that script with the first node in your PATH's full
# folders. Claude Code starts the server in the folder it has open, which is anyone's project, and
# a PATH entry that isn't a full path (`.`, `node_modules/.bin`, an empty one) names a folder
# inside it: a `node` there would run as you, and run the plugin's guard. So this looks only in
# the entries that start with /, in their order, as obysphere, rep.mjs and install.sh do. Windows
# has no /bin/sh: there the bundle runs `node` itself, and Claude Code (2.1.334 and newer) won't
# take one from the open folder or a relative PATH entry.
set -f
IFS=:
for dir in $PATH; do
  case $dir in
    /*) if [ -f "$dir/node" ] && [ -x "$dir/node" ]; then exec "$dir/node" "$@"; fi ;;
  esac
done
echo "Obysphere's plugin found no node in your PATH's full folders (the ones that start with /), and it never takes one from a folder named any other way: it needs Node 24.22 or newer, or 26.10 or newer." >&2
exit 1

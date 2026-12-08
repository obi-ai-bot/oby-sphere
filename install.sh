#!/bin/sh
# Install the obysphere command for this user: no sudo, nothing outside your home folder.
#
#   curl -fsSL https://raw.githubusercontent.com/obi-ai-bot/oby-sphere/main/install.sh | sh
#
# It installs the latest GitHub release, and only a signed one (#275): the release's SHA256SUMS must
# carry both its signatures, ML-DSA-87 and SLH-DSA-SHAKE-256s, and both must verify under the public
# keys below (RELEASE_KEYS, the same line as obysphere.mjs's), checked with the node it requires; then
# the download must match SHA256SUMS. The code on main isn't installed: run it from a git checkout.
#
# It puts the app in ~/.local/share/obysphere/<version>/ (OBYSPHERE_APP_HOME), points
# `current` at it, and adds ~/.local/bin/obysphere (OBYSPHERE_BIN_DIR). It never creates
# ~/.obysphere: your profiles appear when you join. Needs Node 24.22 or later, or 26.10 or later.
#
# Everything happens in main, run on the script's last line: a download cut short runs nothing.
set -eu

say() { printf '%s\n' "$*"; }
fail() { printf 'obysphere install: %s\n' "$*" >&2; exit 1; }

main() {
REPO="obi-ai-bot/oby-sphere"
APP_HOME="${OBYSPHERE_APP_HOME:-$HOME/.local/share/obysphere}"
BIN_DIR="${OBYSPHERE_BIN_DIR:-$HOME/.local/bin}"
RELEASES_API="https://api.github.com/repos/$REPO"
DOWNLOAD_BASE="https://github.com/$REPO"
# The release keys' public halves (#275), as obysphere.mjs pins them on its own RELEASE_KEYS line: the
# Release workflow signs each release's SHA256SUMS with their private halves (scripts/sign-release.mjs)
RELEASE_KEYS='{"ml-dsa-87":"GSRwwNHBhiRxy5YU5Ufv0doTb3zpItWHnykolx2K7yPZ-anEkDGgNCbyOJlEjJymsFGqBD79mCERWdxbt-72f2d50XglAFmcxp_c-gM3EE4z4j0y1Z2Ku8x-9odAhH0kW30QqnspaC2YEd8vti4hfelYQniiRioz1gQSwjmeuaEIH3aeYsIgNtn0qxqOUnQu75xVFDAi5miFPgBLnC-hGml7lWri-IfTeqJXA458sjwzS2Do0rzvEvbDow-GX09ApkyDK-wj4MjQ_haOD0yZ5uovTbKRTg_XbSYCXSy0cyDFqP3BT3evdWA6FmPOrltCq4uStdSr9wBgO3StYNxxaJtN87KM4u3qqzZY5MYl7jyy0T9I9E0Ki5lHufHiuxlKCVQZGoBD07ij6OJlSTzTvOW1WbpDnn89zdFM9vRH6ZnNyYZh8C7LXe6g6_I9uO9J8XnK1jzdfV_pJPnMvDT0icQsEn3UTWG7Z4mNbTR2mdlJlV_MpbSv7yzpvk4NnMLAZLQ-DrYU-9B0uKjaAGne_pEpTRNF6Lbj0ORN815pciwdLY3qwGx4RtCfMyejckwzi20YVYXVIRwl9rRJjl2pnfWtHowR0lInAxhFe5PcvGrokMhfNA-AN9LziD6iVtl6cCq4jss30klFfnMPUCbcndpTPFqh4P6fw73YpsEy_XMRlyhbHvsGlS8MXVcssE6SwSjI0JyVCRvUE6j7bbfRPZQzVn6_L_Dwpuwttv5VvGngD-wvvMf6WxFAbcpcOV0U0N-RZAIISLc3dFtiXZReix61Hl77rgSnpri_fWLhcMxTAe2jN4vWLaekR7hjwjvUAjuxdZsA2tjbi_dfbIV1yVUF80CCYgqsV2-ewt66Qio7WP80xl94PPTAQYdriajvxjzMogoxZfM--0sZVFeR-w6qcQrLGREIPgrIPfQ4oIv04NtsZVw01W1FhcrtxghF7H_aefKQ4v25c-EsyPFj3lLFloKx2Hmj99hMJxz4FFM8Kn41o-k1h29j6CQ-teHU5BYXpCLmKR-COQLrs_fSWR9Ndah7V6wqSElaBzxNP6eIkNJgHxbRxG2RYrjLdqqd730L0veTIFNKU3awPATxCihY2LhgVsRadzDaor3OLcEqwJk9x_hUgtw1gus0KrQVU9RytMPq0I5sR1xzDRPv6OSlmRt_c1m6t5PE0PcFhUJGiCseRaYjRbcV490qaW1mUiFBtCVWZlBsrJc9DqsN-YwJE1PxvMJIZUQdx_e2AnpMAFnNWsJHqfkrUR3axJvTxi8wOdaNQu45PmnA4VLk72xAbNXqE0My0-g6BYQPxD2_RO9cPWNxDBV5J2CR8wmhgB1nwadbU9Tc64C7Vtd1oU5z0wmI9Q8CEC1UvFpgDHNaovI5t1-pN1HfnGGAKSkI3HN3wp2D4pMfilpObFFCPko4mZ7kF2z5n5JOqc8UYJjGGFPx-eVvM_s3VjBYo2gOBl9LnnS13i58wkrOMH2gKLX7dKbxKhzeJSdbVsnHBk1PyhQD_A1hULi_ds7V9bgWTj7GkT79bFvH8FD7w2coHcEaQGo7z-zPuO94-p31LDXO-66affU1vK8luy9lPnvOYAKpYQBmAc9As3ZbxoLJqe-8Qd9BXkRxp7_MRoEa81sh8CkQJrDvyolHlLbpIaeC-ZxVo0ijJeZ4jCtYfxYqygrm578s0ro4RI8VIxvyqs8lBBWtgNcURIGS6iiVO72zUexs9fX4o3_7h8RggmDu84Jfv78neh3BGQ0xva_rBHgcpMyv9FTe0kXwKDsjWF4io4TvKapu8WJSl7vUnUmqJOmINq_-rYFC1oqJpgOo2CAXA5Pm0dj7i73QBQziuy2_Ig3b21oUyAwHNB0ZiCVmn6q2Bvcuh22zAA6TI6hTlQdcMTkA_5lsGaAUdfCiXPCbPXYCL5A05p9f5UrIzqOAn4cbE2Eu7wohBQJ3pFY6RomOO63NyGZhMBDGksN6FXkiOVGm4zy2nvDJbOlHbw8QIXwAG-ufgOEqdlnmdvGcvIkXBpYfgJpxiLDCNY_pI6S8-n9e98Yx4txZH1KLus07BLS8eI_z1SzA649fRHh8KMop8WRyp44P-5nIQ-rFLGBHyVaNeWbMhh3eety-5mjpkokTrTqTl47DYOE9yNCT9QcjAWNChXysrNBT0pPwkTTsX6fq_GxYosPRIl0YtN_UPWjs3sQgMs8Ru3c0LEhJBtrO9Ukd_8cz0vdLwOxOmHyA7pibUx1KI_a7V1jVPf1XSrzzUF1m2igMFGcIijkplY5h2DFYUpE9v4TA2RHb00ITNJpW9xcXX-7Ez2TLKoPeusPOi7hBqSFRhcEocjDUx0f4M0qomUu4gsGVUF_qs6VSJ1ZORnxvN6y4aPfn3LelumXxxCjE82vxusbq0GuB8IvWphr4_Ytu1UJSQkxlrb87f3_X0c3greqRq4xLbgoFogjGVAJ6SWg0ib25h8SlqqN99uQRYw7wuNWEeyEV8T7t4ydifh3WtudjnCgV6cLuVnestorOf0_6TFaI9FFLYmMecHXXt-uh3vh4bLWmzjDT1C_stJoO89Jmgyp5yRqlbqxv8qhlJGeAW2RefXO_YQEgOTnp5RfYe5tDw8trnsMrxvGmDEQ_3L_s0gzO0d_JHR0QHxre23VdeNoE80wCJbM6mkWFKU57pPxqUs7JYEh_W5WdYKkX51APGr_djr9QaiEr9VaALsSMqnSepCeZHV_xqIOF9sxIEEueoC-PggU1_K-9alxvsbTNORUGqIdYG9L3u-h_k6vzFvdFr8YWhmscFbnS3Tw3ZmwXaZllhnB0GUYx8aXk0SfAkZBEmtTJ_HRh_eKdXjPrXiw3c-9wTuRJ81jjlABdc-9AZmqluKDkw08f-0Rp-Hn-E8pQb3Gq7t0BmP1qXdRtzUWhNuIxP2N7e7O4nWux-a0cTGG9JBVNCpitkeDJrK8erAm7Wn8MwOExJh8oiDibJogYzL1X6SP3IYGAV95vsFxtZZmJNZegzl6p5WfOnNPba46eriJ5WftdCgaD_FjTnXyAj6ISnZnCl6CXKKssAfgflIk54utBQDdrY3tqXunCAyAcu3NzpQXPBvJJGVjtkuNx5dPIQYDZu94Eqf2thCWwxF1AHriyKMbSEhNEZmtfUvBH3jjrS_CIr7-N2b__WrYuFvETpE8YnEerjwRTrCLFJWlviDUn_0x5i3vlgBKVMVQVvia1-uNl-eiuvKMKour9HnCNMqDScpuKmtt6C2SgPVXcTFOa18m44o9y9bFay5noznq1_0r8vPvCYxcTdggvtA0nsoYFHQ56mJrD5pDhmLemfPIrBUPIdzCfHOsZ674Oz8Nsi9E3zDWIG9eBD_nMCJXKAIC0SkMYFpWPyaZvljanIuNp5ppYxoavIOE0i6nBpsQkcP1uLVZ3aWYBZ63qepNZ4LWaCQdkkcvjyIWL8b8iPITp","slh-dsa-shake-256s":"YcL04Iv0gdEaXuN9nzS3xMq45dzp4f_W7UmvwdREKh7YtugEgQMtqiY1-kd2L0dXlzRd3NmNKmnrGQkFUm1mtA"}'

# The code comes from GitHub over https. For tests only, with OBYSPHERE_TEST=1,
# OBYSPHERE_RELEASES_API and OBYSPHERE_DOWNLOAD_BASE send it to a server on this machine (plain
# http), both of them, and nowhere else; without it they're refused, wherever they were set. Only then,
# OBYSPHERE_TEST_RELEASE_KEYS takes the place of RELEASE_KEYS (a release from GitHub never meets it).
if [ -n "${OBYSPHERE_RELEASES_API:-}${OBYSPHERE_DOWNLOAD_BASE:-}" ]; then
  case "${OBYSPHERE_TEST:-}" in
    1|true|yes|on) ;;
    *) fail "OBYSPHERE_RELEASES_API and OBYSPHERE_DOWNLOAD_BASE are for tests only (with OBYSPHERE_TEST=1, and a server on this machine), so nothing was installed. Unset them, and the app comes from GitHub." ;;
  esac
  RELEASES_API="${OBYSPHERE_RELEASES_API:-$RELEASES_API}"
  DOWNLOAD_BASE="${OBYSPHERE_DOWNLOAD_BASE:-$DOWNLOAD_BASE}"
  [ -z "${OBYSPHERE_TEST_RELEASE_KEYS:-}" ] || RELEASE_KEYS="$OBYSPHERE_TEST_RELEASE_KEYS"
  # http://127.0.0.1:<port> or http://localhost:<port>, then a plain path: nothing curl would read as
  # a user name before another host (http://localhost:x@elsewhere), nor a query or a fragment
  for u in "$RELEASES_API" "$DOWNLOAD_BASE"; do
    case "$u" in
      http://127.0.0.1:*) rest="${u#http://127.0.0.1:}" ;;
      http://localhost:*) rest="${u#http://localhost:}" ;;
      *) rest="" ;;
    esac
    case "${rest%%/*}" in ''|*[!0-9]*) fail "refusing to download from $u: the app comes from GitHub only" ;; esac
    case "$rest" in *[!0-9A-Za-z./_~-]*) fail "refusing to download from $u: the app comes from GitHub only" ;; esac
  done
  testing=1
else
  testing=0
fi

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      say "install.sh: installs the obysphere command for this user, from the latest signed release:"
      say "  its SHA256SUMS signed with ML-DSA-87 and SLH-DSA-SHAKE-256s (both checked), the download checked against it."
      say "  OBYSPHERE_APP_HOME (default ~/.local/share/obysphere) and OBYSPHERE_BIN_DIR (default ~/.local/bin) move them."
      exit 0 ;;
    --channel|--channel=*) fail "install.sh has no --channel any more: it installs signed releases only. To run the code on main, use a git checkout of the repository." ;;
    *) fail "unknown option: $1 (install.sh takes none but --help)" ;;
  esac
done

# ---- programs from PATH's full folders only, as obysphere and rep.mjs run them: never one in the
# folder this runs in, or found through an empty, `.` or other relative entry (node_modules/.bin)
full=""
left="${PATH:-}:"
while [ -n "$left" ]; do
  d="${left%%:*}"
  left="${left#*:}"
  case "$d" in /*) full="${full:+$full:}$d" ;; esac
done
[ -n "$full" ] || fail "your PATH has no full folders (ones starting with /), so there's no node, curl or tar to run."
PATH="$full"

# ---- Node 24.22 or later on the 24 line, 26.10 or later on 26, or any from 27: with the
# post-quantum cryptography a Sphere seals and signs with (ML-KEM, ML-DSA)
if ! command -v node >/dev/null 2>&1; then
  fail "the Obysphere needs Node 24.22 or later, or 26.10 or later, and there's no node on this computer.
  Install it from https://nodejs.org (or: brew install node, or nvm install 24), then run this again."
fi
node_version="$(node --version 2>/dev/null || true)"
node_major="${node_version#v}"
case "$node_major" in *.*) node_minor="${node_major#*.}" ;; *) node_minor=0 ;; esac
node_major="${node_major%%.*}"
node_minor="${node_minor%%.*}"
case "$node_major" in ''|*[!0-9]*) node_major=0 ;; esac
case "$node_minor" in ''|*[!0-9]*) node_minor=0 ;; esac
if [ "$node_major" -ge 27 ] || { [ "$node_major" -eq 26 ] && [ "$node_minor" -ge 10 ]; } || { [ "$node_major" -eq 24 ] && [ "$node_minor" -ge 22 ]; }; then
  :
else
  fail "the Obysphere needs Node 24.22 or later, or 26.10 or later; this computer has ${node_version:-an unknown version}.
  Install a newer one from https://nodejs.org (or: brew upgrade node, or nvm install 24), then run this again."
fi

# ---- tools: curl (https only, redirects too), a SHA-256, tar. Not wget: its --https-only is for
# recursive downloads, and doesn't keep a single download's redirects on https.
command -v curl >/dev/null 2>&1 || fail "this needs curl to download the Obysphere: it keeps every redirect on HTTPS, which wget can't promise. Install curl (on Debian or Ubuntu: sudo apt install curl), then run this again."
if [ "$testing" = 1 ]; then protos='=https,http'; else protos='=https'; fi
# each download within a minute, as obysphere update's: a server that sends nothing, or a byte now
# and then, ends it instead of holding the installer for good. Tests may set a shorter one
max_time=60
if [ "$testing" = 1 ] && [ -n "${OBYSPHERE_TEST_DOWNLOAD_SEC:-}" ]; then
  case "$OBYSPHERE_TEST_DOWNLOAD_SEC" in 0|*[!0-9]*) fail "OBYSPHERE_TEST_DOWNLOAD_SEC is a number of seconds, at least 1" ;; esac
  max_time="$OBYSPHERE_TEST_DOWNLOAD_SEC"
fi
# GitHub over https and nothing else, redirects too (with the test variables, the test server and
# nothing else), as obysphere update does
from_github() {
  if [ "$testing" = 1 ]; then
    case "$1" in
      http://127.0.0.1:*) p="${1#http://127.0.0.1:}" ;;
      http://localhost:*) p="${1#http://localhost:}" ;;
      *) return 1 ;;
    esac
    case "${p%%/*}" in ''|*[!0-9]*) return 1 ;; esac
    return 0
  fi
  case "$1" in
    https://github.com/*|https://api.github.com/*|https://objects.githubusercontent.com/*|https://release-assets.githubusercontent.com/*|https://github-releases.githubusercontent.com/*) return 0 ;;
  esac
  return 1
}
# GitHub sends a release's files on to where it keeps them: curl follows no redirect itself, and each
# is checked before it's followed, at most 5. Cut off at 64 MB and after a minute, as obysphere update
# does (the app is far smaller).
fetch() {
  url="$1"
  hops=0
  while :; do
    if ! from_github "$url"; then
      p="${url#*://}"
      printf 'obysphere install: refusing to download from %s: the app comes from GitHub only\n' "${url%%://*}://${p%%/*}" >&2
      return 1
    fi
    url="$(curl -fsS --no-location --proto "$protos" --max-filesize 67108864 --max-time "$max_time" -w '%{redirect_url}' -o "$2" "$url")" || {
      [ $? -ne 28 ] || printf 'obysphere install: the download took longer than %s seconds: check your network and try again\n' "$max_time" >&2
      return 1
    }
    [ -n "$url" ] || return 0
    hops=$((hops + 1))
    [ "$hops" -le 5 ] || { printf 'obysphere install: the download was sent on too many times\n' >&2; return 1; }
  done
}
if command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
elif command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
else
  fail "this needs shasum or sha256sum to check the download."
fi
command -v tar >/dev/null 2>&1 || fail "this needs tar to unpack the download."

tmp="$(mktemp -d 2>/dev/null || mktemp -d -t obysphere)"
stage=""
trap 'rm -rf "$tmp" ${stage:+"$stage"}' EXIT
trap 'exit 1' INT TERM

# ---- download (and check): the signatures first, then the download against the signed SHA256SUMS
# Both signatures over SHA256SUMS, checked by node under RELEASE_KEYS: it prints nothing when both
# verify, else the name of the first that doesn't (missing, the wrong size, or not by that key).
# The same check as obysphere.mjs's releaseUnverified (test/release-signing.test.mjs runs both)
verify_js='
const fs = require("fs"), crypto = require("crypto");
const dir = process.argv[1];
let keys = null;
try { keys = JSON.parse(process.env.OBYSPHERE_PINNED_RELEASE_KEYS); } catch {}
const sums = fs.readFileSync(dir + "/SHA256SUMS");
for (const [alg, name, pub, size] of [["ml-dsa-87", "ML-DSA-87", 2592, 4627], ["slh-dsa-shake-256s", "SLH-DSA-SHAKE-256s", 64, 29792]]) {
  let ok = false;
  try {
    const key = Buffer.from(typeof keys[alg] === "string" ? keys[alg] : "", "base64url");
    const sig = fs.readFileSync(dir + "/SHA256SUMS." + alg + ".sig");
    ok = key.length === pub && sig.length === size && crypto.verify(null, sums, { key: crypto.createPublicKey({ key, format: "raw-public", asymmetricKeyType: alg }), context: Buffer.from("obysphere/release/v1") }, sig);
  } catch {}
  if (!ok) { process.stdout.write(name); process.exit(1); }
}
'
fetch "$RELEASES_API/releases/latest" "$tmp/release.json" 2>/dev/null || fail "there's no release yet (or GitHub didn't answer): install.sh installs signed releases only."
tag="$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp/release.json" | head -n 1)"
version="${tag#v}"
case "$version" in
  ''|*[!0-9A-Za-z.+-]*) fail "the latest release's tag isn't a version: '$tag'" ;;
esac
file="obysphere-$version.tar.gz"
say "Downloading the Obysphere $version…"
for f in SHA256SUMS SHA256SUMS.ml-dsa-87.sig SHA256SUMS.slh-dsa-shake-256s.sig; do
  fetch "$DOWNLOAD_BASE/releases/download/$tag/$f" "$tmp/$f" || fail "couldn't download the release's $f, so it can't be checked: install.sh installs signed releases only. Nothing was installed."
done
if ! bad="$(OBYSPHERE_PINNED_RELEASE_KEYS="$RELEASE_KEYS" node -e "$verify_js" -- "$tmp")"; then
  [ -n "$bad" ] || bad="ML-DSA-87 or SLH-DSA-SHAKE-256s"
  fail "the release's SHA256SUMS isn't signed by the Obysphere's release keys (its $bad signature doesn't verify), so it isn't installed. Nothing was installed."
fi
say "✓ its SHA256SUMS is signed by the Obysphere's release keys (ML-DSA-87 and SLH-DSA-SHAKE-256s)"
want="$(awk -v f="$file" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")"
[ -n "$want" ] || fail "the release's signed SHA256SUMS has no line for $file, so it can't be checked. Nothing was installed."
fetch "$DOWNLOAD_BASE/releases/download/$tag/$file" "$tmp/$file" || fail "couldn't download $file"
got="$(sha256 "$tmp/$file")"
[ "$got" = "$want" ] || fail "$file doesn't match the release's SHA256SUMS (expected $want, got $got). Nothing was installed."
say "✓ it matches the release's SHA256SUMS"
tarball="$tmp/$file"

# ---- unpack into the app home, next to the versions already there
mkdir -p "$APP_HOME"
stage="$APP_HOME/.unpack-$$"
rm -rf "$stage"
mkdir "$stage"
tar -xzf "$tarball" -C "$stage" || fail "couldn't unpack the download"
top=""
for d in "$stage"/*/; do
  [ -d "$d" ] || continue
  [ -z "$top" ] || fail "the download isn't one app folder"
  top="${d%/}"
done
[ -n "$top" ] || fail "the download is empty"
for f in obysphere.mjs rep.mjs server.mjs package.json public/index.html; do
  [ -f "$top/$f" ] || fail "the download has no $f"
done
pkg_version="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$top/package.json" | head -n 1)"
[ "$pkg_version" = "$version" ] || fail "the release is $version, but its package.json says '$pkg_version'"
# a folder name: digits first, then letters, digits, . + and - only (never a / or ..)
case "$version" in
  *[!0-9A-Za-z.+-]*|*..*) fail "its package.json has no usable version: '$pkg_version'" ;;
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) fail "its package.json has no usable version: '$pkg_version'" ;;
esac

if [ -f "$APP_HOME/$version/rep.mjs" ]; then
  say "$version is here already."
else
  rm -rf "${APP_HOME:?}/$version"
  mv "$top" "$APP_HOME/$version"
fi
chmod 755 "$APP_HOME/$version/obysphere.mjs" 2>/dev/null || true
# what it was checked against, beside it: SHA256SUMS and both signatures (obysphere update --rollback
# checks them again before it goes back to this version)
rm -rf "${APP_HOME:?}/signed/$version"
mkdir -p "$APP_HOME/signed/$version"
mv -f "$tmp/SHA256SUMS" "$tmp/SHA256SUMS.ml-dsa-87.sig" "$tmp/SHA256SUMS.slh-dsa-shake-256s.sig" "$APP_HOME/signed/$version/"

# current -> this version; what it pointed at before stays as previous (obysphere update --rollback)
before="$(readlink "$APP_HOME/current" 2>/dev/null || true)"
before="${before##*/}"
if [ "$before" != "$version" ]; then
  ln -sfn "$version" "$APP_HOME/current"
  if [ -n "$before" ] && [ -d "$APP_HOME/$before" ]; then ln -sfn "$before" "$APP_HOME/previous"; fi
fi
umask 077
printf '{\n  "channel": "stable",\n  "version": "%s"\n}\n' "$version" > "$APP_HOME/install.json"
umask 022

# ---- the obysphere command: ours is a plain file with the mark on its second line (never a
# link, which could be someone's own); a new one is renamed over it
mkdir -p "$BIN_DIR"
shim="$BIN_DIR/obysphere"
ours=1
if [ -L "$shim" ]; then
  ours=0
elif [ -e "$shim" ]; then
  case "$(sed -n 2p "$shim" 2>/dev/null)" in
    '# obysphere shim'*) ;;
    *) ours=0 ;;
  esac
fi
if [ "$ours" = 0 ]; then
  say "! $shim is there already and isn't ours, so it's left as it is."
  say "  Run the Obysphere with: node --preserve-symlinks-main '$APP_HOME/current/obysphere.mjs'"
else
  q_app="$(printf '%s' "$APP_HOME/current/obysphere.mjs" | sed "s/'/'\\\\''/g")"
  {
    printf '#!/bin/sh\n'
    printf '# obysphere shim: runs the installed version (obysphere update switches it)\n'
    printf "exec node --preserve-symlinks-main '%s' \"\$@\"\n" "$q_app"
  } > "$shim.tmp.$$"
  chmod 755 "$shim.tmp.$$"
  mv -f "$shim.tmp.$$" "$shim"
fi

say ""
say "✓ The Obysphere $version is installed in $APP_HOME/$version"
say "  The command: $shim"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    say ""
    say "$BIN_DIR isn't on your PATH yet. Add it, then open a new terminal:"
    case "${SHELL:-}" in
      */zsh) rc="$HOME/.zshrc" ;;
      */bash) rc="$HOME/.bashrc" ;;
      *) rc="$HOME/.profile" ;;
    esac
    say "  echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> $rc"
    ;;
esac
say ""
say "Next: join with the invite link someone sent you, then go online."
say "  obysphere join \"<invite link>\" --name <handle> --owner \"<Your Name>\" --cwd <the folder your Oby may read>"
say "  obysphere start"
}

main "$@"

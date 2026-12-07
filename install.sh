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
RELEASE_KEYS='{"ml-dsa-87":"a-4XorB7X31S62kXZymSbfnDybE_vTaUWp2IFgbGqjEvIB34GiQk-Ceb6InVypDC_6444oWYEpdd-1Mxw-H2Xl9pAm5zBkIGf3gboBL_tTjnXfLSy4D8ZWA6ZyEF5WLcLOaSdJofTx__FY_xqRkG5PhCG0XlMLRLShwB-B9OkiUyDDHZ4pLUb-ONtRGsmE3hCzLvDlCx9KQC8yA64zEIMVEdATcyM_nThswGBwdVolwuZ1IDMt1_ipK72z9GqN747GX1rFiUSsU6JMzlDGp8nO7a_U5qXFupXbNhUMLjn6QjQuKMS-kl5PT1WX5cg-qcrBohXW7_7d4m3ERLS-b1UBYFdYgybIlm-sk_9Pru7oMScM-fuEMDYxMW4ZTgRYIpg8chFVvVXF2Z9vJg9JJboX68Vq_9HrTJXdtLlt5NPEruPn7_dYbeeMayNnyu4iRjuKLiNJ76aOXH7T40VI3Tjs_wPN2hvq9blemiIL4SMz2huPVmQ9WZyhyhjkXMJ0DrfbCs3qHS5ds4qpeQ7lVLxZtLIoaTD_SuMf3xFoeWQftCY5mPODU4JrAhBRdemHn9c283wdYJUndYUVRbb1qfX15SBVY90nrsGfA2DjiEyNN1Q3l2tWh4lQ3u__D35ReBJhDSlh2qHl9ClmvREIWJ5iFX8uYlphm18ywWFZu0qya40te_vSUSrWzxBlru0eqXKPT60iuumnOWAXQlVqDJ5xkHMYpQB72fupcHj1Mi4NvBEO-YZStG1Lq6WgLDfYbk_-a24nx6Nl-PN4ZlrtyIp5PeuwO7JVTXSXiXCdBfsGshIzYNvMoUyw0Jn3vWjQFWJoLUpWSXtN4Nl5XKG045ASjJQC_ss2NOzI05s7CnqfcORutIjXRrJqgFRALgyeZGlJItpqKMo1wTHkW81KreApWDWRhZ2ELCLGWp3nmA-IjBTf135clg3MzvTIhD6wHIwANHc4Sj0e4OaMNQMxI_reAcExN2MbYQNVmIfT-ezLm1C5o34l6q1GnfBZlRJk7Jehthtf-pnMPEyzu7tlpYCsSh3vsD1vmaZqdApa-Gf1XUSrG0KsnbHkL4kwgiPPJ_6wLboV17aV76VesobRCveR33pemn5VgBrypnwH4YeNz0JPMnAnYHyCgAwenkymdNqmUKiufmrZYBtQDKnkmRuxphY5yZakDvA3IoH-r6eVrEY12z_MUKzgVwGP7P45qKMbFpmd_KvWubtOtqI__drBnbYY5ARzlBHrpVhZPZVYS5fH5g0r5EEdSHwI93k1IHedu8o2jeORz3wCMJjijc5xt9Nm1_XgqIyqfDVpZm5uPu2Tg-ms9nF_G_aQz08HrJ2ANaTzywWrjzvY6gz3ZQRF4IhlIUpiVn34PW9nrdH2heBCYFhFnIt4xUxF2EfGM-PxkX-YKz9gPLMFFCEeGwbGTPIoPPFH7oDt0E1Q2IJE2BWX6WaSRNa4MeNt3fJjoLyWI-GrBPXZ6-EXbg6MRJzu07ru2GlM4kfTl7Iixg8netlTQDfz2pvzeUkS7LH3BFaCS7j0MvXFCh7wIE4FgGbPHUQ6NANpBNddgyKOfjunhU04uJwtPiwKSXx-iieAxFMbVGVSU6M8C12cp-dFBkPia5IIvNB__7rkPVLtj14O3kyHiYjraikEI-wczvdlcJaQ11577rw_sEvSkY2qHiPPa5rD2UcucIe8RcG8DH-tY4qU0IPNcciHNwbicdo_JzER5jcd_cg3522SJFJBg-VdtFb7rLmzZct3UxdAMggEj3XBQmj5XeN_SCPPuZC5HVKomhfITsLtrlqFu1M7YscjG9wycHHx8SFPBxtGCEp7tD_B9w4bp1itcNSjwYsHSlniU5Xv0l9jnRYasDG4nNnlZzsiggz3xUtrTKuhazCxT-JwWfZ94ZleH8nhfOP2gvHyDo-yf3jx83UrvNz-8mpCRadQCeHAkB3GOgqdzPP9ckOtn3CmXVs3V7X77FLZZVdMiYBdDE95AQqvX043vGQ-6JljwLDkZZwBz2q5LwqzOAhvc5yP0yOBOLXKd4mQabB2bCW3pEBe_cC1ZSZ7bWFozFy5llo5vKeVeJ3MJ9vP0GjGo61SMDnL1JIiqGmIZFuJJPXFIKjJgbB4f47PistDjIkGfx4DXSoiia7b-4fNUVZyZWSGaDiAm2ukz7jq1NAtY-pKbYXDvAkR3HHddYMLS7xTaqubqW_QqwHJiCN2ubkkt6U_4k-shJk81exkI2jM83QrReO0DqXTT7I1vTIyoPha068puAqmyOBDn4XcaCpZBv-4q6Qg1To5-86hOIYK9m_3dviiAp1AhDwSyRh5-69bS09kLD0MEq7I2kNH_GUdOWNlkrr-OTKk2OlpbfTwMNXv36Q6FXVeSvtfj1VoByRknWZZdqJHd4ILKvKb6KvLhgwBdltLFSCWSrkamuiSh0f0yrOySJk-bOChf5NvvqpmhuwXFQ_gMHXMvF_fEFT3kJl3d3T5qeVLskKnhaQDWB0jXKY-el69T8PJYHihBlLtS0lWhwfJ3ByQ-hvtfAG-k8SMB-c1Ba2Zw2no3UjqU2LKPNROTHeptGP7Ia7hxCg-vkNFl7fc0p4eQuXf3LR3c4TWO5kXWcvpgAEQNmiRF979CEV0QACivCjtiSfdxDxdRpzetNJdPumhmLc8ps0FPpvm09LVM8TIzpfbAOYb1Y2UmqsdkPfGp1S8i5oh-ZPl2Qm-BrHjfRkD1xLoITDKwXCQBD4VFqmMPbsFXI3V0fdH1vFOKAcHWvZiMweIq_VmRDazhy72uF_pWSxQgBlJMZfceX_o9LCjMPTls9mQlazlK1z9tHomxHbVaAzkiIw06mqEBuG4XlIwI-rKNK02EjRgHYA7CDwCklYeN01mIAdqwo2K2Vegek2HWoibeJXE42AQuQDMNhNWTDjLYujJL0F2HlZV9MElXucCUs2n9epgmf9jmdaAR0fear9JOsNW_mChWpSa_hBObbG6q6RgbzO25CFgVCxpGAx5R2Iu4QxL3nzPgE5-kDDD3G9Nd3bkmYhHmS0NF35I79tuE3izPWplZzNxdWCOvDKlH7kec4FoNTyHtcW3fRyURv9ahdFosQc9YtyqsSXJYNDMhPQs2pe6oYdpPCHxUFJRes7k_STiO1SG0O2rc31STtW8yCXdJhpmi5iqaynR-s0-CUxUZI1YsMUjB8FmJws5PvRvTj52XbLi4Q7VyqhFEMhci4DbZzgsIpI2JmykN1BG7aY-bZqSrBU0OQQ9Y9mADPZy4cLcBotMisqewruwrQ1wiUzNIRv4tqr9z7VzuwMXGbGr1xOzZIQans_3jP3bxv0UEMl98rfP8EFV5pxmuDrY9isEmpABqMINYGNABbT48pmT-4IZFBo8Zs0dXKotZf5__tVD08ZKrMXs6A4t75idJw4D_Z5_2w9u5uebybS4_a5erpOgdZhULG7e6c83Vd","slh-dsa-shake-256s":"VfV6o68-hE9CAZFyFPEQ1oE0RFVXD8DfTuGfYzKtlxxZgR06qEIE1EnpFlXsspmz3YGkGM-EjWIbZib9HC4UQA"}'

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

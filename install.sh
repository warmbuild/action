#!/bin/sh
# Installs (or updates) the Warmbuild cache for local Xcode builds, in one command:
#   curl -fsSL https://warmbuild.dev/install.sh | sh
# 1. Downloads the warmbuild binary for this Mac (Apple silicon or Intel; it carries its own
#    Node.js, so none is needed) from a pinned release of warmbuild/action (or, while that release
#    is not published yet, the latest one), checks it against the SHA-256 published beside it, and
#    installs it to ~/.warmbuild/bin. No sudo.
# 2. Links ~/.local/bin/warmbuild to it, the user command folder most shells already have on PATH.
#    Only when that folder is not on PATH, it adds it to your shell profile: asks first in a
#    terminal, otherwise only prints the line (--add-to-path adds it without asking,
#    --no-modify-path never does).
# 3. Signs in with a GitHub device code when there is no token yet (in a terminal; otherwise it
#    prints the step).
# 4. Runs `warmbuild start` when run inside a git repository, or when the cache is already set up
#    (an update): the LaunchAgent keeps the cache running across reboots, and sets
#    XCODE_XCCONFIG_FILE in launchd for Xcode. For xcodebuild in new shells, start offers one line
#    in the same profile: it asks first in a terminal, and follows --add-to-path and
#    --no-modify-path as for PATH. Otherwise it prints the step.
# Run it again to update: it replaces the CLI and restarts the cache on the new version.
set -eu

version="1.14.2"
repo="warmbuild/action"
base="${WARMBUILD_DOWNLOAD_URL:-https://github.com/$repo/releases/download/v$version}"
latest="${WARMBUILD_LATEST_URL:-https://github.com/$repo/releases/latest/download}"
home="${WARMBUILD_HOME:-$HOME/.warmbuild}"
bin="$home/bin"
# Where the command is linked: the XDG folder for user commands, as Claude Code and uv use.
link_dir="${WARMBUILD_LINK_DIR:-$HOME/.local/bin}"
tty="${WARMBUILD_TTY:-/dev/tty}"

fail() {
  printf 'warmbuild install: %s\n' "$1" >&2
  exit 1
}

path_choice=ask
# Everything from here runs inside main, called on the last line: a download cut short
# (`curl | sh`) then runs nothing instead of half the script.
main() {
for arg in "$@"; do
  case "$arg" in
    --add-to-path) path_choice=yes ;;
    --no-modify-path) path_choice=no ;;
    *) fail "unknown option $arg (--add-to-path or --no-modify-path)" ;;
  esac
done

# Someone at a terminal: stdout is one and the terminal can be read (stdin is curl's pipe).
interactive=0
if [ "${WARMBUILD_INTERACTIVE:-}" = "1" ]; then
  interactive=1
elif [ "${WARMBUILD_INTERACTIVE:-}" != "0" ] && [ -t 1 ] && { : < "$tty"; } 2> /dev/null; then
  interactive=1
fi

# Asks a yes/no question on the terminal; the default is yes.
ask() {
  printf '%s [Y/n] ' "$1"
  answer=""
  read -r answer < "$tty" || answer=n
  case "$answer" in
    "" | [Yy] | [Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$(uname -s)" != "Darwin" ] && [ "${WARMBUILD_ANY_OS:-}" != "1" ]; then
  fail "Warmbuild's local cache is for macOS with Xcode 26 or newer; this is $(uname -s)."
fi

case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64) arch=x64 ;;
  *) fail "no warmbuild binary for $(uname -m)" ;;
esac
# A shell under Rosetta reports x86_64 on Apple silicon; the native binary runs faster.
if [ "$arch" = "x64" ] && [ "$(sysctl -n sysctl.proc_translated 2> /dev/null || echo 0)" = "1" ]; then
  arch=arm64
fi
asset="warmbuild-darwin-$arch.gz"

command -v curl > /dev/null 2>&1 || fail "curl is required."
command -v gzip > /dev/null 2>&1 || fail "gzip is required."
if command -v shasum > /dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
elif command -v sha256sum > /dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{print $1}'; }
else
  fail "shasum or sha256sum is required to check the download."
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

printf 'Downloading warmbuild %s…\n' "$version"
# The binary and its checksum always come from the same release.
pinned=1
if ! curl -fsSL --retry 3 -o "$tmp/$asset.sha256" "$base/$asset.sha256"; then
  printf 'warmbuild %s is not published yet; installing the latest release\n' "$version"
  base="$latest"
  version="(latest release)"
  pinned=0
  curl -fsSL --retry 3 -o "$tmp/$asset.sha256" "$base/$asset.sha256" || fail "could not download $base/$asset.sha256"
fi
curl -fsSL --retry 3 -o "$tmp/$asset" "$base/$asset" || fail "could not download $base/$asset"
expected="$(awk '{print $1}' "$tmp/$asset.sha256")"
actual="$(sha256 "$tmp/$asset")"
case "$expected" in
  *[!0-9a-f]* | "") fail "the published checksum is not a SHA-256" ;;
esac
[ ${#expected} -eq 64 ] || fail "the published checksum is not a SHA-256"
[ "$expected" = "$actual" ] || fail "checksum mismatch for $asset (expected $expected, got $actual); nothing was installed"
gzip -dc "$tmp/$asset" > "$tmp/warmbuild" || fail "could not unpack $asset; nothing was installed"
chmod 755 "$tmp/warmbuild"

# Set up before this run: the cache was started here once (an update restarts it).
was_set_up=0
if [ -f "$home/warmbuild.pid" ] || [ -f "$home/repos.json" ] || [ -f "$HOME/Library/LaunchAgents/com.warmbuild.cache.plist" ]; then
  was_set_up=1
fi

mkdir -p "$bin"
# The home holds the compiled results of private source: this user's only.
chmod 700 "$home" 2> /dev/null || true
# Replace atomically: a running server keeps its open file until `warmbuild start` restarts it.
# The binary replaces the node wrapper of an older install, and that install's bundle goes.
cp "$tmp/warmbuild" "$bin/warmbuild.new"
mv -f "$bin/warmbuild.new" "$bin/warmbuild"
rm -f "$bin/warmbuild.mjs"
printf 'Installed warmbuild %s (sha256 %s) to %s/warmbuild\n' "$version" "$actual" "$bin"

# A link, not a copy: updates replace the files in $bin, and the link keeps pointing at them.
mkdir -p "$link_dir"
ln -sfn "$bin/warmbuild" "$link_dir/warmbuild"

# PATH, in the profile of the login shell, only when the link folder isn't on it yet.
path_line="export PATH=\"$link_dir:\$PATH\""
case "${SHELL:-}" in
  */bash) profile="$HOME/.bash_profile" ;;
  *) profile="$HOME/.zshrc" ;;
esac
new_shell=0
# How the next steps name the command: plainly once it is on PATH.
shown="$link_dir/warmbuild"
case ":$PATH:" in
  *":$link_dir:"*) shown=warmbuild ;;
  *)
    if grep -qsF "$link_dir" "$profile"; then
      new_shell=1
    else
      add=0
      if [ "$path_choice" = "yes" ]; then
        add=1
      elif [ "$path_choice" = "ask" ] && [ "$interactive" = "1" ] && ask "Add $link_dir to PATH in $profile?"; then
        add=1
      fi
      if [ "$add" = "1" ]; then
        printf '\n# Warmbuild\n%s\n' "$path_line" >> "$profile"
        printf 'Added %s to PATH in %s.\n' "$link_dir" "$profile"
        new_shell=1
      else
        printf '\nTo call it as warmbuild, add it to PATH (in %s):\n  %s\n' "$profile" "$path_line"
      fi
    fi
    ;;
esac

wb="$bin/warmbuild"
if [ "$pinned" = "0" ]; then
  # An older release than this installer expects: set up by hand.
  printf '\nNext:\n  %s login                  # once, GitHub device code\n  cd <your repository> && %s start\n' "$shown" "$shown"
  exit 0
fi

# Sign in once. The device code needs someone at a browser, so only in a terminal.
if "$wb" login --check > /dev/null 2>&1; then
  :
elif [ "$interactive" = "1" ]; then
  printf '\nSigning in with GitHub (once):\n'
  "$wb" login < "$tty" || printf 'Not signed in; builds use only this Mac'"'"'s cache until you run: warmbuild login\n'
else
  printf '\nNot signed in. Run once (it shows a GitHub device code):\n  %s login\n' "$shown"
fi

in_repo=0
if command -v git > /dev/null 2>&1 && git rev-parse --show-toplevel > /dev/null 2>&1; then
  in_repo=1
fi
# The same answer for the profile's XCODE_XCCONFIG_FILE line as for its PATH line.
case "$path_choice" in
  yes) profile_flag="--add-to-profile" ;;
  no) profile_flag="--no-modify-profile" ;;
  *) profile_flag="" ;;
esac
if [ "$in_repo" = "1" ] || [ "$was_set_up" = "1" ]; then
  printf '\n'
  if [ "$interactive" = "1" ]; then
    "$wb" start $profile_flag < "$tty" || printf 'warmbuild start did not finish; see %s/warmbuild.log and run it again in your repository.\n' "$home"
  else
    "$wb" start $profile_flag < /dev/null || printf 'warmbuild start did not finish; see %s/warmbuild.log and run it again in your repository.\n' "$home"
  fi
else
  printf '\nNext, in your repository (the cache then also starts at every login):\n  cd <your repository> && %s start\n' "$shown"
fi
if [ "$new_shell" = "1" ]; then
  printf '\nOpen a new terminal (or run: exec %s) to call it as warmbuild.\n' "$(basename "${SHELL:-zsh}")"
fi
}

main "$@"

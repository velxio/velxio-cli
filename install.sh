#!/bin/sh
# Installs velxio-cli from the GitHub release assets.
#
#   curl -fsSL https://velxio.dev/ci/install.sh | sh
#   curl -fsSL https://velxio.dev/ci/install.sh | sh -s -- --modify-path
#   VELXIO_CLI_VERSION=v0.1.0 sh install.sh      # pin a version
#
# Detects the OS and CPU, downloads the bare binary for it and checks it
# against the release's SHA256SUMS. The release also carries zips of the same
# binaries; this script does not use them, because a slim CI image usually has
# curl and no unzip.
#
# Where it goes: ~/.velxio/bin, always (VELXIO_CLI_BIN_DIR to choose another
# directory), so a pipeline that runs ~/.velxio/bin/velxio-cli keeps working.
# When that directory is not on PATH, the first of ~/.local/bin, ~/bin and
# /usr/local/bin that is on PATH and writable gets a link to the binary, so
# `velxio-cli` works on the next line (a velxio-cli of your own that is
# already there is never replaced). When none is, the one export line to
# run is printed. Other writable PATH entries are left alone: they are often
# a Python virtualenv or one version of a language toolchain.
#
# --modify-path (or VELXIO_CLI_MODIFY_PATH=1) writes that export line to the
# profile of your shell when neither the directory nor a link is on PATH:
# ~/.zshrc; ~/.bashrc plus the file a login bash reads (the first that exists
# of ~/.bash_profile and ~/.bash_login; on macOS else ~/.profile); fish's
# config.fish; else ~/.profile. csh and tcsh get the setenv line printed and
# no file written. Without it no shell profile is ever written.
#
# The latest version is read from the redirect of
# https://github.com/velxio/velxio-cli/releases/latest, never from the GitHub
# API, whose anonymous limit (60 calls an hour per address) one classroom
# uses up.
#
# Everything runs inside main, called on the last line: a download cut short
# runs nothing.
set -eu

REPO="velxio/velxio-cli"

say() { printf '%s\n' "$*" >&2; }
die() { say "install.sh: $*"; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || die "needs $1"; }

usage() {
  say "usage: install.sh [--modify-path]"
  say ""
  say "  --modify-path   when the install directory is not on PATH, add it in the"
  say "                  profile of your shell, so every new terminal finds velxio-cli"
  say ""
  say "environment:"
  say "  VELXIO_CLI_VERSION       install this version (v1.2.3) instead of the latest"
  say "  VELXIO_CLI_BIN_DIR       install into this directory"
  say "  VELXIO_CLI_MODIFY_PATH   1 is the same as --modify-path"
}

fetch() {
  # fetch <url> <out>
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$1" -O "$2"
  else
    die "needs curl or wget"
  fi
}

# on_path <dir>: is it an entry of PATH (with or without a trailing slash)?
on_path() {
  case ":$PATH:" in
    *":$1:"*|*":$1/:"*) return 0 ;;
  esac
  return 1
}

# link_on_path: sets LINKED to a velxio-cli on PATH that is a link to the
# binary just installed, or to nothing. See the header for the order.
link_on_path() {
  LINKED=""
  [ -n "${HOME:-}" ] || return 0
  for cand in "$HOME/.local/bin" "$HOME/bin" "/usr/local/bin"; do
    on_path "$cand" || continue
    if [ -d "$cand" ]; then
      [ -w "$cand" ] || continue
    else
      # On PATH but not there yet (a fresh account): ours to create only
      # under HOME.
      case "$cand" in
        "$HOME"/*) mkdir -p "$cand" 2>/dev/null || continue ;;
        *) continue ;;
      esac
    fi
    if [ -L "$cand/velxio-cli" ] && [ "$(readlink "$cand/velxio-cli" 2>/dev/null || :)" = "$BIN_DIR/velxio-cli" ]; then
      # Our own link from an earlier install: it already points at the new binary.
      LINKED="$cand/velxio-cli"
      return 0
    fi
    if [ -e "$cand/velxio-cli" ] || [ -L "$cand/velxio-cli" ]; then
      # Anything else of that name is the person's own (a copy, a link to a
      # development build): it stays, and the next candidate is tried.
      say "$cand/velxio-cli is not this installer's link: left as it is"
      continue
    fi
    if ln -s "$BIN_DIR/velxio-cli" "$cand/velxio-cli" 2>/dev/null; then
      LINKED="$cand/velxio-cli"
      return 0
    fi
  done
  return 0
}

# Can <dir> stand inside double quotes on a profile line, and in PATH, as it
# is? Not with a quote, a dollar, a backtick, a backslash, a colon or a line
# break in it: the line would mean something else when a shell reads it.
plain_dir() {
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    *[\"\$\`\\:]*) return 1 ;;
    *"
"*) return 1 ;;
  esac
  return 0
}

shell_name() {
  sn="${SHELL:-}"
  printf '%s' "${sn##*/}"
}

# The line that puts <dir> first on PATH, for the person's shell.
path_line() {
  case "$(shell_name)" in
    fish) printf 'set -gx PATH "%s" $PATH' "$1" ;;
    csh|tcsh) printf 'setenv PATH "%s:$PATH"' "$1" ;;
    *) printf 'export PATH="%s:$PATH"' "$1" ;;
  esac
}

# add_to_profile <file> <line>: appended once; what the file holds stays.
# A file that cannot be written is said so: the install itself worked.
add_to_profile() {
  if [ -f "$1" ] && grep -Fqx -- "$2" "$1" 2>/dev/null; then
    say "$1 already adds it to PATH"
    return 0
  fi
  if [ -e "$1" ] && [ ! -w "$1" ]; then
    say "cannot write $1: add the line below to it yourself"
    return 0
  fi
  if mkdir -p "$(dirname "$1")" 2>/dev/null && { printf '\n# added by the velxio-cli installer\n%s\n' "$2" >> "$1"; } 2>/dev/null; then
    say "added it to PATH in $1 (every new terminal)"
  else
    say "cannot write $1: add the line below to it yourself"
  fi
  return 0
}

modify_path() {
  if [ -z "${HOME:-}" ]; then
    say "HOME is not set, so there is no shell profile to write: add the line below to yours"
    return 0
  fi
  line=$(path_line "$BIN_DIR")
  case "$(shell_name)" in
    zsh) add_to_profile "${ZDOTDIR:-$HOME}/.zshrc" "$line" ;;
    bash)
      add_to_profile "$HOME/.bashrc" "$line"
      # A login bash (every Terminal window on macOS) does not read
      # ~/.bashrc. It reads the first that exists of ~/.bash_profile,
      # ~/.bash_login and ~/.profile, so that one gets the line. Never a new
      # ~/.bash_profile: creating it would stop bash reading the ~/.profile
      # the person already has.
      if [ -f "$HOME/.bash_profile" ]; then
        add_to_profile "$HOME/.bash_profile" "$line"
      elif [ -f "$HOME/.bash_login" ]; then
        add_to_profile "$HOME/.bash_login" "$line"
      elif [ "$OS" = "macOS" ]; then
        add_to_profile "$HOME/.profile" "$line"
      fi
      ;;
    fish) add_to_profile "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish" "$line" ;;
    csh|tcsh) say "csh and tcsh: no file is written; add the line below to your ~/.cshrc or ~/.tcshrc" ;;
    *) add_to_profile "$HOME/.profile" "$line" ;;
  esac
}

main() {
  MODIFY_PATH=no
  case "${VELXIO_CLI_MODIFY_PATH:-}" in
    1|true|yes) MODIFY_PATH=yes ;;
  esac
  while [ $# -gt 0 ]; do
    case "$1" in
      --modify-path) MODIFY_PATH=yes ;;
      --no-modify-path) MODIFY_PATH=no ;;
      -h|--help) usage; exit 0 ;;
      *) usage; die "unknown option: $1" ;;
    esac
    shift
  done

  VERSION="${VELXIO_CLI_VERSION:-}"
  need uname

  case "$(uname -s)" in
    Linux)  OS="Linux" ;;
    Darwin) OS="macOS" ;;
    MINGW*|MSYS*|CYGWIN*) die "on Windows use install.ps1" ;;
    *) die "unsupported OS: $(uname -s)" ;;
  esac

  case "$(uname -m)" in
    x86_64|amd64)  ARCH="64bit" ;;
    arm64|aarch64) ARCH="ARM64" ;;
    *) die "unsupported CPU: $(uname -m)" ;;
  esac

  if [ -z "$VERSION" ]; then
    # The latest release redirects to /releases/tag/<tag>. Not the API: see
    # the header.
    command -v curl >/dev/null 2>&1 || die "needs curl to find the latest release (or set VELXIO_CLI_VERSION=v1.2.3)"
    # One HEAD request, not followed: "<status> <where it redirects to>".
    LATEST_URL="https://github.com/$REPO/releases/latest"
    rc=0
    answer=$(curl -sSI -o /dev/null -w '%{http_code} %{redirect_url}' "$LATEST_URL") || rc=$?
    [ "$rc" -eq 0 ] || die "cannot find the latest release: github.com did not answer (curl exit code $rc). Check the connection, or name a version: VELXIO_CLI_VERSION=v1.2.3"
    status="${answer%% *}"
    target="${answer#* }"
    case "$target" in
      */releases/tag/*) VERSION="${target##*/releases/tag/}" ;;
      *) die "cannot find the latest release: $LATEST_URL answered HTTP $status instead of a redirect to a release (429 is too many requests from your address: wait a few minutes). Or name a version: VELXIO_CLI_VERSION=v1.2.3" ;;
    esac
  fi
  case "$VERSION" in v*) ;; *) VERSION="v$VERSION" ;; esac
  # Digits and dots only: the version is part of the download URL, and a "/"
  # or ".." in it would point the download, SHA256SUMS included, elsewhere.
  case "${VERSION#v}" in
    ''|*[!0-9.]*) die "the version must look like v1.2.3 (VELXIO_CLI_VERSION or the latest release)" ;;
  esac

  ASSET="velxio-cli_${VERSION}_${OS}_${ARCH}"
  # VELXIO_CLI_DOWNLOAD_BASE stands in for https://github.com/$REPO/releases/download,
  # for the release smoke and the installer tests only: they install from a
  # loopback server. SHA256SUMS comes from the same place as the binary, so
  # the checksum proves nothing about a base someone else chose: anything but
  # http://127.0.0.1:<port>[/<path>] is refused (scripts/smoke-compiled.ts and
  # test/install.test.ts check that).
  DOWNLOAD_BASE="https://github.com/$REPO/releases/download"
  if [ -n "${VELXIO_CLI_DOWNLOAD_BASE:-}" ]; then
    case "$VELXIO_CLI_DOWNLOAD_BASE" in
      # A newline, "@" or anything else outside a plain URL; then the form itself.
      *[!A-Za-z0-9._~:/-]*) loopback=no ;;
      *)
        if printf '%s' "$VELXIO_CLI_DOWNLOAD_BASE" | LC_ALL=C grep -Eq '^http://127\.0\.0\.1:[0-9]+(/[A-Za-z0-9._~/-]*)?$'; then
          loopback=yes
        else
          loopback=no
        fi
        ;;
    esac
    [ "$loopback" = yes ] || die "VELXIO_CLI_DOWNLOAD_BASE is only for the release smoke and must be http://127.0.0.1:<port>/<path>; unset it to install from GitHub"
    DOWNLOAD_BASE="$VELXIO_CLI_DOWNLOAD_BASE"
  fi
  BASE="$DOWNLOAD_BASE/$VERSION"

  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT

  say "downloading $ASSET"
  fetch "$BASE/$ASSET" "$TMP/$ASSET"
  fetch "$BASE/SHA256SUMS" "$TMP/SHA256SUMS"

  EXPECTED=$(grep " $ASSET\$" "$TMP/SHA256SUMS" | awk '{print $1}')
  [ -n "$EXPECTED" ] || die "$ASSET is not listed in SHA256SUMS"
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL=$(sha256sum "$TMP/$ASSET" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL=$(shasum -a 256 "$TMP/$ASSET" | awk '{print $1}')
  else
    die "needs sha256sum or shasum"
  fi
  [ "$EXPECTED" = "$ACTUAL" ] || die "SHA256 mismatch for $ASSET (expected $EXPECTED, got $ACTUAL)"

  # Only now, with a verified binary in hand, is anything outside TMP touched.
  CHOSEN=no
  if [ -n "${VELXIO_CLI_BIN_DIR:-}" ]; then
    BIN_DIR="$VELXIO_CLI_BIN_DIR"
    CHOSEN=yes
  else
    [ -n "${HOME:-}" ] || die "HOME is not set; set VELXIO_CLI_BIN_DIR to the directory to install into"
    BIN_DIR="$HOME/.velxio/bin"
  fi
  mkdir -p "$BIN_DIR"
  # Under a second name first: it must start before it takes the place of an
  # earlier install. (Started from here and not from TMP, which may be
  # mounted noexec.)
  NEW="$BIN_DIR/velxio-cli.new.$$"
  install -m 0755 "$TMP/$ASSET" "$NEW"
  rc=0
  SAYS=$("$NEW" version 2>/dev/null) || rc=$?
  if [ "$rc" -ne 0 ] || [ -z "$SAYS" ]; then
    rm -f "$NEW"
    hint=""
    [ "$OS" = "Linux" ] && hint=" The Linux build needs glibc: Alpine and other musl systems cannot run it."
    die "$ASSET does not start on this system (exit code $rc).$hint Nothing was installed or changed."
  fi
  mv -f "$NEW" "$BIN_DIR/velxio-cli"

  say "installed $SAYS to $BIN_DIR/velxio-cli"

  # A directory the person chose is theirs to put on PATH: no link elsewhere.
  LINKED=""
  if ! on_path "$BIN_DIR" && [ "$CHOSEN" = no ]; then
    link_on_path
    [ -z "$LINKED" ] || say "linked from $LINKED, which is on your PATH"
  fi

  if on_path "$BIN_DIR" || [ -n "$LINKED" ]; then
    # On PATH, but does this copy come first?
    first=$(command -v velxio-cli 2>/dev/null || :)
    case "$first" in
      "$BIN_DIR/velxio-cli"|"$BIN_DIR//velxio-cli"|"$LINKED"|"") ;;
      *) say "note: another velxio-cli comes first on your PATH: $first (remove it, or run $BIN_DIR/velxio-cli)" ;;
    esac
  elif plain_dir "$BIN_DIR"; then
    say ""
    if [ "$MODIFY_PATH" = yes ]; then
      modify_path
      say "the line (run it in this terminal too):"
    else
      say "$BIN_DIR is not on your PATH. Run this line, and add it to your shell profile"
      say "(or run the installer again with --modify-path, which adds it for you):"
    fi
    say "  $(path_line "$BIN_DIR")"
  else
    say ""
    say "$BIN_DIR is not on your PATH: add it by hand (its name cannot be written to a profile as it is)"
  fi
  say "next: velxio-cli login"
}

main "$@"

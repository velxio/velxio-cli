#!/bin/sh
# Tests install.sh the way a person runs it: piped into sh, under a throwaway
# HOME and a PATH built here. Nothing of the real account is read or written.
#
#   sh scripts/test-install.sh
#       The first install asks github.com for the latest release (the
#       /releases/latest redirect, then the asset and SHA256SUMS: no API
#       call). The other cases reinstall that same binary from a loopback
#       server, so the release is downloaded once.
#   sh scripts/test-install.sh --binary <file> --version vX.Y.Z
#       No network: every case installs <file> from the loopback server, and
#       the "latest" case is skipped.
#
# VELXIO_TEST_SH names the shell the installer is piped into (default: sh),
# for a pass under another one: VELXIO_TEST_SH="busybox sh".
#
# Needs python3 (the loopback server) besides what install.sh needs. Runs on
# Linux and macOS; scripts/test-install.ps1 is the Windows twin.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
INSTALLER="$ROOT/install.sh"
# Unquoted where it is used, on purpose: "busybox sh" is two words.
TEST_SH="${VELXIO_TEST_SH:-sh}"

BINARY=""
VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --binary) BINARY="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    *) echo "usage: test-install.sh [--binary <file> --version vX.Y.Z]" >&2; exit 2 ;;
  esac
done
if [ -n "$BINARY" ] && [ -z "$VERSION" ]; then echo "test-install.sh: --binary needs --version" >&2; exit 2; fi

command -v python3 >/dev/null 2>&1 || { echo "test-install.sh: needs python3" >&2; exit 2; }
REAL_CURL=$(command -v curl) || { echo "test-install.sh: needs curl" >&2; exit 2; }

T=$(mktemp -d)
T=$(cd "$T" && pwd -P)
SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || :
  chmod -R u+w "$T" 2>/dev/null || :
  rm -rf "$T"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

FAILED=0
CASE=""
N=0
fail() { FAILED=$((FAILED + 1)); echo "  FAIL [$CASE] $*"; }
ok() { echo "  ok   [$CASE] $*"; }
begin() { CASE="$1"; N=$((N + 1)); H="$T/home-$N"; mkdir -p "$H"; : > "$T/curl.log"; rm -f "$T/curl-latest.fake"; echo "$CASE"; }

# A curl that writes down every argument, then runs the real one: the tests
# read the log to see which addresses the installer asked.
SHIM="$T/shim"
mkdir -p "$SHIM"
{
  echo '#!/bin/sh'
  echo "for a in \"\$@\"; do printf '%s\\n' \"\$a\" >> '$T/curl.log'; done"
  # A case that needs github.com to misbehave writes "<exit code> <output>"
  # to curl-latest.fake: the request for /releases/latest then gets that.
  echo "if [ -f '$T/curl-latest.fake' ]; then case \" \$* \" in *releases/latest*) read -r rc out < '$T/curl-latest.fake'; printf '%s' \"\$out\"; exit \"\$rc\" ;; esac; fi"
  echo "exec '$REAL_CURL' \"\$@\""
} > "$SHIM/curl"
chmod 0755 "$SHIM/curl"

# The system directories every case keeps on PATH. A normal user cannot write
# to them, so the installer's choice depends only on what a case adds.
SYS="/usr/bin:/bin"

# A PATH entry whose uname says Darwin: the macOS branches of the installer,
# on any system. The loopback release carries the binary under the macOS
# name too.
DARWIN="$T/darwin"
mkdir -p "$DARWIN"
REAL_UNAME=$(command -v uname)
{
  echo '#!/bin/sh'
  echo "case \"\${1:-}\" in -s) echo Darwin ;; *) exec '$REAL_UNAME' \"\$@\" ;; esac"
} > "$DARWIN/uname"
chmod 0755 "$DARWIN/uname"

# run_install <PATH> <SHELL> [NAME=value ...] [-- installer args]
# Runs `cat install.sh | sh -s -- args` with nothing in the environment but
# HOME, PATH, SHELL and the given variables. Output lands in $OUT, the exit
# code in $CODE.
OUT="$T/out.txt"
CODE=0
run_install() {
  ri_path="$1"; ri_shell="$2"; shift 2
  set -- "HOME=$H" "PATH=$SHIM:$ri_path" "SHELL=$ri_shell" "$@"
  ri_n=$#
  ri_seen_sep=no
  # Split "VAR=... -- args" into env words (before --) and installer args.
  for ri_a in "$@"; do
    if [ "$ri_seen_sep" = no ] && [ "$ri_a" = "--" ]; then ri_seen_sep=yes; set -- "$@" $TEST_SH -s --; continue; fi
    set -- "$@" "$ri_a"
  done
  [ "$ri_seen_sep" = yes ] || set -- "$@" $TEST_SH -s --
  shift "$ri_n"
  CODE=0
  (cd "$H" && env -i "$@" < "$INSTALLER") > "$OUT" 2>&1 || CODE=$?
}

# as_user <PATH> <command line>: what the person types next, in a shell that
# has only that PATH.
as_user() { (cd "$H" && env -i "HOME=$H" "PATH=$1" sh -c "$2") 2>&1; }

show() { sed 's/^/      | /' "$OUT"; }
expect_code() { if [ "$CODE" -eq "$1" ]; then ok "exit code $CODE"; else fail "exit code $CODE, wanted $1"; show; fi; }
expect_fail() { if [ "$CODE" -ne 0 ]; then ok "refused (exit code $CODE)"; else fail "exit code 0, wanted a failure"; show; fi; }
expect_out() { if grep -Fq -- "$1" "$OUT"; then ok "says: $1"; else fail "the output lacks: $1"; show; fi; }
expect_no_out() { if grep -Fq -- "$1" "$OUT"; then fail "the output has: $1"; show; else ok "does not say: $1"; fi; }
expect_file() { if [ -f "$1" ]; then ok "wrote ${1#"$T"/}"; else fail "missing ${1#"$T"/}"; show; fi; }
expect_link() { if [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; then ok "${1#"$T"/} is a link to the binary"; else fail "${1#"$T"/} is not a link to ${2#"$T"/}"; show; fi; }
# Pipelines written from the docs call the binary by this path.
expect_documented_path() {
  dp=$(as_user "$SYS" '~/.velxio/bin/velxio-cli version' || :)
  case "$dp" in
    "velxio-cli "[0-9]*) ok "~/.velxio/bin/velxio-cli version answers: $dp" ;;
    *) fail "~/.velxio/bin/velxio-cli version answered: $dp" ;;
  esac
}
expect_no_file() { if [ -e "$1" ]; then fail "${1#"$T"/} exists"; else ok "no ${1#"$T"/}"; fi; }
expect_version() {
  # expect_version <PATH> [<line to run first>]
  ev=$(as_user "$1" "${2:+$2; }velxio-cli version" || :)
  case "$ev" in
    "velxio-cli ${VERSION#v}") ok "velxio-cli version answers: $ev" ;;
    *) fail "velxio-cli version answered: $ev (wanted velxio-cli ${VERSION#v})" ;;
  esac
}
# No shell profile may appear in HOME unless the case asked for one.
expect_no_profiles() {
  np=$(cd "$H" && find . \( -name '.profile' -o -name '.bashrc' -o -name '.bash_profile' -o -name '.zshrc' -o -name '.zshenv' -o -name 'config.fish' \) -print | tr '\n' ' ')
  if [ -z "$np" ]; then ok "no shell profile was written"; else fail "shell profiles were written: $np"; fi
}
count_lines() { if [ -f "$2" ]; then grep -Fc -- "$1" "$2" || :; else echo 0; fi; }

case "$(uname -s)" in Linux) OS="Linux" ;; Darwin) OS="macOS" ;; *) echo "test-install.sh: Linux and macOS only" >&2; exit 2 ;; esac
case "$(uname -m)" in x86_64|amd64) ARCH="64bit" ;; arm64|aarch64) ARCH="ARM64" ;; *) echo "test-install.sh: unsupported CPU" >&2; exit 2 ;; esac

# ---------------------------------------------------------------------------
begin "static: no GitHub API, no eval, the whole script inside main"
for f in install.sh install.ps1; do
  if grep -q 'api\.github\.com' "$ROOT/$f"; then fail "$f names api.github.com"; else ok "$f never names api.github.com"; fi
done
if grep -Eq '(^|[^A-Za-z_])eval([^A-Za-z_]|$)' "$INSTALLER"; then fail "install.sh uses eval"; else ok "install.sh has no eval"; fi
if [ "$(tail -n 1 "$INSTALLER")" = 'main "$@"' ]; then ok "the last line is the call of main (a cut download runs nothing)"; else fail "the last line of install.sh is not: main \"\$@\""; fi

# ---------------------------------------------------------------------------
if [ -z "$BINARY" ]; then
  begin "latest release, ~/.local/bin on PATH: works at once"
  mkdir -p "$H/.local/bin"
  P="$H/.local/bin:$SYS"
  run_install "$P" /bin/bash
  expect_code 0
  expect_file "$H/.velxio/bin/velxio-cli"
  expect_link "$H/.local/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
  expect_out "linked from $H/.local/bin/velxio-cli"
  expect_no_out "export PATH"
  expect_out "next: velxio-cli login"
  expect_no_profiles
  expect_documented_path
  if grep -Fq "https://github.com/velxio/velxio-cli/releases/latest" "$T/curl.log"; then ok "asked the releases redirect"; else fail "never asked /releases/latest"; fi
  if grep -q 'api\.github\.com' "$T/curl.log"; then fail "asked api.github.com"; else ok "no request to api.github.com"; fi
  got=$(as_user "$P" "velxio-cli version" || :)
  case "$got" in
    "velxio-cli "[0-9]*) ok "velxio-cli version answers: $got"; VERSION="v${got#velxio-cli }"; BINARY="$H/.velxio/bin/velxio-cli" ;;
    *) fail "velxio-cli version answered: $got"; echo "cannot go on without a binary"; exit 1 ;;
  esac
else
  echo "latest release: skipped (--binary given)"
fi

# The loopback release: the binary and its SHA256SUMS, as the release has them.
ASSET="velxio-cli_${VERSION}_${OS}_${ARCH}"
REL="$T/release"
mkdir -p "$REL/download/$VERSION" "$REL/bad/$VERSION"
cp "$BINARY" "$REL/download/$VERSION/$ASSET"
cp "$BINARY" "$REL/bad/$VERSION/$ASSET"
if command -v sha256sum >/dev/null 2>&1; then SUM=$(sha256sum "$REL/download/$VERSION/$ASSET" | awk '{print $1}'); else SUM=$(shasum -a 256 "$REL/download/$VERSION/$ASSET" | awk '{print $1}'); fi
printf '%s  %s\n' "$SUM" "$ASSET" > "$REL/download/$VERSION/SHA256SUMS"
MAC_ASSET="velxio-cli_${VERSION}_macOS_${ARCH}"
if [ "$MAC_ASSET" != "$ASSET" ]; then
  cp "$BINARY" "$REL/download/$VERSION/$MAC_ASSET"
  printf '%s  %s\n' "$SUM" "$MAC_ASSET" >> "$REL/download/$VERSION/SHA256SUMS"
fi
# A release whose binary does not start here (what Alpine makes of ours).
mkdir -p "$REL/broken/$VERSION"
printf '#!/bin/sh\necho "cannot run" >&2\nexit 1\n' > "$REL/broken/$VERSION/$ASSET"
if command -v sha256sum >/dev/null 2>&1; then BSUM=$(sha256sum "$REL/broken/$VERSION/$ASSET" | awk '{print $1}'); else BSUM=$(shasum -a 256 "$REL/broken/$VERSION/$ASSET" | awk '{print $1}'); fi
printf '%s  %s\n' "$BSUM" "$ASSET" > "$REL/broken/$VERSION/SHA256SUMS"
printf '%s  %s\n' "0000000000000000000000000000000000000000000000000000000000000000" "$ASSET" > "$REL/bad/$VERSION/SHA256SUMS"

python3 -I -c '
import http.server, functools, sys
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[1])
httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
with open(sys.argv[2], "w") as f:
    f.write(str(httpd.server_address[1]))
httpd.serve_forever()
' "$REL" "$T/port.tmp" > "$T/server.log" 2>&1 &
SERVER_PID=$!
# A cold python3 on a busy hosted runner can take well over 10 s to come up
# (the macOS leg once did), so wait up to a minute, and stop at once if the
# server process has died.
i=0
while [ ! -s "$T/port.tmp" ]; do
  i=$((i + 1))
  kill -0 "$SERVER_PID" 2>/dev/null || { echo "test-install.sh: the loopback server exited before it listened"; cat "$T/server.log"; exit 1; }
  [ "$i" -le 600 ] || { echo "test-install.sh: the loopback server did not start within 60 s"; cat "$T/server.log"; exit 1; }
  sleep 0.1
done
PORT=$(cat "$T/port.tmp")
BASE="VELXIO_CLI_DOWNLOAD_BASE=http://127.0.0.1:$PORT/download"
PIN="VELXIO_CLI_VERSION=$VERSION"

# ---------------------------------------------------------------------------
begin "~/.local/bin on PATH: linked from there, works at once, also after an upgrade"
mkdir -p "$H/.local/bin"
P="$H/.local/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_file "$H/.velxio/bin/velxio-cli"
expect_link "$H/.local/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_out "linked from $H/.local/bin/velxio-cli"
expect_no_out "export PATH"
expect_out "next: velxio-cli login"
expect_version "$P"
expect_documented_path
expect_no_profiles
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_link "$H/.local/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_no_out "note: another velxio-cli"
expect_version "$P"
if grep -q 'api\.github\.com' "$T/curl.log"; then fail "asked api.github.com"; else ok "no request to api.github.com"; fi
if [ -e "$SHIM/velxio-cli" ]; then fail "installed into a directory that is no install place ($SHIM)"; else ok "a writable PATH entry that is nobody's bin directory was left alone"; fi

begin "~/.local/bin on PATH but not created yet: created and used"
P="$H/.local/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_link "$H/.local/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_no_out "export PATH"
expect_version "$P"

begin "~/.velxio/bin already on PATH: no link anywhere"
mkdir -p "$H/.local/bin" "$H/.velxio/bin"
P="$H/.local/bin:$H/.velxio/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_file "$H/.velxio/bin/velxio-cli"
expect_no_file "$H/.local/bin/velxio-cli"
expect_no_out "export PATH"
expect_no_out "linked from"
expect_version "$P"

begin "~/bin on PATH, with a trailing slash in the PATH entry"
mkdir -p "$H/bin"
P="$H/bin/:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_link "$H/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_no_out "export PATH"
expect_version "$P"

begin "no install place on PATH: ~/.velxio/bin and the one export line"
P="$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_file "$H/.velxio/bin/velxio-cli"
LINE="export PATH=\"$H/.velxio/bin:\$PATH\""
n=$(grep -c 'export PATH=' "$OUT" || :)
if [ "$n" -eq 1 ] && grep -Fq -- "  $LINE" "$OUT"; then ok "prints exactly one export line: $LINE"; else fail "wanted exactly one line '  $LINE', found $n export lines"; show; fi
expect_out "next: velxio-cli login"
expect_version "$P" "$LINE"
expect_documented_path
expect_no_profiles

if [ "$(id -u)" -ne 0 ]; then
  begin "~/.local/bin on PATH but not writable: falls back to ~/.velxio/bin"
  mkdir -p "$H/.local/bin"
  chmod 0555 "$H/.local/bin"
  P="$H/.local/bin:$SYS"
  run_install "$P" /bin/bash "$BASE" "$PIN"
  expect_code 0
  expect_file "$H/.velxio/bin/velxio-cli"
  expect_out "export PATH=\"$H/.velxio/bin:\$PATH\""
  expect_no_file "$H/.local/bin/velxio-cli"
fi

begin "a velxio-cli of your own in ~/.local/bin is not replaced"
mkdir -p "$H/.local/bin"
printf '#!/bin/sh\necho mine\n' > "$H/.local/bin/velxio-cli"
chmod 0755 "$H/.local/bin/velxio-cli"
P="$H/.local/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_file "$H/.velxio/bin/velxio-cli"
if [ ! -L "$H/.local/bin/velxio-cli" ] && [ "$(as_user "$P" "velxio-cli")" = "mine" ]; then ok "the file is as it was"; else fail "the file in ~/.local/bin was replaced"; fi
expect_out "$H/.local/bin/velxio-cli is not this installer's link"
expect_out "export PATH=\"$H/.velxio/bin:\$PATH\""

begin "VELXIO_CLI_BIN_DIR decides, and gets no link elsewhere"
mkdir -p "$H/.local/bin"
P="$H/.local/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN" "VELXIO_CLI_BIN_DIR=$H/tools dir/bin"
expect_code 0
expect_file "$H/tools dir/bin/velxio-cli"
expect_no_file "$H/.local/bin/velxio-cli"
expect_no_file "$H/.velxio"
LINE="export PATH=\"$H/tools dir/bin:\$PATH\""
expect_out "  $LINE"
expect_version "$P" "$LINE"

begin "--modify-path with bash: ~/.bashrc gets the line once, also after a second install"
P="$SYS"
LINE="export PATH=\"$H/.velxio/bin:\$PATH\""
run_install "$P" /bin/bash "$BASE" "$PIN" -- --modify-path
expect_code 0
expect_file "$H/.velxio/bin/velxio-cli"
expect_file "$H/.bashrc"
expect_out "$H/.bashrc"
expect_out "  $LINE"
run_install "$P" /bin/bash "$BASE" "$PIN" -- --modify-path
expect_code 0
n=$(count_lines "$LINE" "$H/.bashrc")
if [ "$n" -eq 1 ]; then ok "the line is in ~/.bashrc once after two installs"; else fail "the line is in ~/.bashrc $n times"; cat "$H/.bashrc"; fi
expect_version "$P" ". \"$H/.bashrc\""

begin "--modify-path keeps what the profile already holds"
P="$SYS"
printf '%s\n' '# mine' 'alias ll="ls -l"' > "$H/.zshrc"
run_install "$P" /bin/zsh "$BASE" "$PIN" -- --modify-path
expect_code 0
if [ "$(sed -n 1p "$H/.zshrc")" = '# mine' ] && [ "$(sed -n 2p "$H/.zshrc")" = 'alias ll="ls -l"' ]; then ok "the first lines of ~/.zshrc are untouched"; else fail "~/.zshrc was rewritten"; cat "$H/.zshrc"; fi
n=$(count_lines "export PATH=\"$H/.velxio/bin:\$PATH\"" "$H/.zshrc")
if [ "$n" -eq 1 ]; then ok "zsh: the line is in ~/.zshrc"; else fail "zsh: the line is in ~/.zshrc $n times"; fi
expect_no_file "$H/.bashrc"
expect_no_file "$H/.profile"

begin "--modify-path with another shell: ~/.profile"
P="$SYS"
run_install "$P" /bin/dash "$BASE" "$PIN" -- --modify-path
expect_code 0
expect_file "$H/.profile"
expect_version "$P" ". \"$H/.profile\""

begin "VELXIO_CLI_MODIFY_PATH=1 is the same switch for a pipe that takes no arguments"
P="$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN" "VELXIO_CLI_MODIFY_PATH=1"
expect_code 0
expect_file "$H/.bashrc"

begin "--modify-path when a link already puts it on PATH: no profile is touched"
mkdir -p "$H/.local/bin"
P="$H/.local/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN" -- --modify-path
expect_code 0
expect_link "$H/.local/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_no_profiles

begin "a directory whose name a profile line cannot hold is never written to a profile"
P="$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN" "VELXIO_CLI_BIN_DIR=$H/a\$(touch pwned)\`touch pwned2\`/bin" -- --modify-path
expect_code 0
expect_no_profiles
expect_no_out "export PATH"
expect_no_file "$H/pwned"
expect_no_file "$H/pwned2"

begin "another velxio-cli earlier on PATH is named"
mkdir -p "$H/.local/bin" "$H/old"
printf '#!/bin/sh\necho velxio-cli 0.0.1\n' > "$H/old/velxio-cli"
chmod 0755 "$H/old/velxio-cli"
P="$H/old:$H/.local/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_link "$H/.local/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_out "note: another velxio-cli comes first on your PATH: $H/old/velxio-cli"

begin "your own file in ~/.local/bin stays, is named, and ~/bin gets the link"
mkdir -p "$H/.local/bin" "$H/bin"
printf '#!/bin/sh\necho mine\n' > "$H/.local/bin/velxio-cli"
chmod 0755 "$H/.local/bin/velxio-cli"
P="$H/bin:$H/.local/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
if [ ! -L "$H/.local/bin/velxio-cli" ] && [ "$("$H/.local/bin/velxio-cli")" = "mine" ]; then ok "the file is as it was"; else fail "the file in ~/.local/bin was replaced"; fi
expect_out "$H/.local/bin/velxio-cli is not this installer's link"
expect_link "$H/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_no_out "export PATH"
expect_version "$P"

begin "your own link in ~/.local/bin (a development build) stays, is named, and ~/bin gets the link"
mkdir -p "$H/.local/bin" "$H/bin" "$H/dev"
printf '#!/bin/sh\necho dev build\n' > "$H/dev/velxio-cli"
chmod 0755 "$H/dev/velxio-cli"
ln -s "$H/dev/velxio-cli" "$H/.local/bin/velxio-cli"
P="$H/.local/bin:$H/bin:$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN"
expect_code 0
expect_link "$H/.local/bin/velxio-cli" "$H/dev/velxio-cli"
expect_out "$H/.local/bin/velxio-cli is not this installer's link"
expect_link "$H/bin/velxio-cli" "$H/.velxio/bin/velxio-cli"
expect_out "note: another velxio-cli comes first on your PATH: $H/.local/bin/velxio-cli"

begin "a binary that does not start: said plainly, no link, an earlier install kept"
mkdir -p "$H/.local/bin" "$H/.velxio/bin"
printf '#!/bin/sh\necho velxio-cli 0.0.1\n' > "$H/.velxio/bin/velxio-cli"
chmod 0755 "$H/.velxio/bin/velxio-cli"
P="$H/.local/bin:$SYS"
run_install "$P" /bin/bash "VELXIO_CLI_DOWNLOAD_BASE=http://127.0.0.1:$PORT/broken" "$PIN"
expect_fail
expect_out "does not start on this system"
expect_no_out "installed velxio-cli"
expect_no_out "next: velxio-cli login"
expect_no_file "$H/.local/bin/velxio-cli"
if [ "$("$H/.velxio/bin/velxio-cli")" = "velxio-cli 0.0.1" ]; then ok "the earlier install still answers"; else fail "the earlier install was replaced by a binary that does not start"; fi
if [ "$(ls "$H/.velxio/bin" | wc -l | tr -d ' ')" = 1 ]; then ok "nothing else is left in ~/.velxio/bin"; else fail "leftovers in ~/.velxio/bin: $(ls "$H/.velxio/bin" | tr '\n' ' ')"; fi

# A shell that answers uname itself (busybox sh runs its own applet) never
# sees the stub: the case that needs it is then left out, and said.
if [ "$(env -i "PATH=$DARWIN:$SYS" $TEST_SH -c 'uname -s' 2>/dev/null || :)" = "Darwin" ]; then
  begin "macOS, bash, no ~/.bash_profile: ~/.profile gets the line and no ~/.bash_profile appears"
  printf '%s\n' 'FROM_PROFILE=1' > "$H/.profile"
  P="$DARWIN:$SYS"
  LINE="export PATH=\"$H/.velxio/bin:\$PATH\""
  run_install "$P" /bin/bash "$BASE" "$PIN" -- --modify-path
  expect_code 0
  expect_no_file "$H/.bash_profile"
  expect_no_file "$H/.bash_login"
  if [ "$(sed -n 1p "$H/.profile")" = 'FROM_PROFILE=1' ] && [ "$(count_lines "$LINE" "$H/.profile")" -eq 1 ]; then ok "~/.profile keeps its first line and has the PATH line once"; else fail "~/.profile is not as wanted"; cat "$H/.profile"; fi
  if [ "$(count_lines "$LINE" "$H/.bashrc")" -eq 1 ]; then ok "~/.bashrc has the line too"; else fail "~/.bashrc lacks the line"; fi
else
  echo "macOS, bash, no ~/.bash_profile: skipped ($TEST_SH does not take uname from PATH)"
fi

begin "macOS, bash, ~/.bash_login exists: it gets the line (bash reads it before ~/.profile)"
printf '%s\n' 'FROM_PROFILE=1' > "$H/.profile"
printf '%s\n' '# login' > "$H/.bash_login"
P="$DARWIN:$SYS"
LINE="export PATH=\"$H/.velxio/bin:\$PATH\""
run_install "$P" /bin/bash "$BASE" "$PIN" -- --modify-path
expect_code 0
expect_no_file "$H/.bash_profile"
if [ "$(count_lines "$LINE" "$H/.bash_login")" -eq 1 ]; then ok "~/.bash_login has the line"; else fail "~/.bash_login lacks the line"; fi
if [ "$(count_lines "$LINE" "$H/.profile")" -eq 0 ]; then ok "~/.profile is untouched"; else fail "~/.profile was changed"; fi

begin "macOS, bash, ~/.bash_profile exists: it gets the line"
printf '%s\n' '# mine' > "$H/.bash_profile"
P="$DARWIN:$SYS"
LINE="export PATH=\"$H/.velxio/bin:\$PATH\""
run_install "$P" /bin/bash "$BASE" "$PIN" -- --modify-path
expect_code 0
if [ "$(count_lines "$LINE" "$H/.bash_profile")" -eq 1 ]; then ok "~/.bash_profile has the line"; else fail "~/.bash_profile lacks the line"; fi
expect_no_file "$H/.profile"

if [ "$(id -u)" -ne 0 ]; then
  begin "--modify-path with a profile that cannot be written: the install stands, the line is given"
  printf '%s\n' '# mine' > "$H/.zshrc"
  chmod 0444 "$H/.zshrc"
  P="$SYS"
  run_install "$P" /bin/zsh "$BASE" "$PIN" -- --modify-path
  expect_code 0
  expect_file "$H/.velxio/bin/velxio-cli"
  expect_out "cannot write $H/.zshrc"
  expect_out "  export PATH=\"$H/.velxio/bin:\$PATH\""
  expect_no_out "cannot create"
  expect_no_out "Permission denied"
  expect_out "next: velxio-cli login"
fi

begin "--modify-path with csh or tcsh: the setenv line, and no profile is written"
P="$SYS"
run_install "$P" /bin/tcsh "$BASE" "$PIN" -- --modify-path
expect_code 0
expect_out "  setenv PATH \"$H/.velxio/bin:\$PATH\""
expect_no_out "export PATH"
expect_no_profiles
expect_no_file "$H/.cshrc"
expect_no_file "$H/.tcshrc"

begin "--modify-path without HOME (VELXIO_CLI_BIN_DIR set): installed, no profile, no shell error"
P="$SYS"
D="$T/nohome-bin"
ri_h="$H"
CODE=0
(cd "$ri_h" && env -i "PATH=$SHIM:$P" "SHELL=/bin/bash" "$BASE" "$PIN" "VELXIO_CLI_BIN_DIR=$D" $TEST_SH -s -- --modify-path < "$INSTALLER") > "$OUT" 2>&1 || CODE=$?
expect_code 0
expect_file "$D/velxio-cli"
expect_out "HOME is not set"
expect_no_out "parameter not set"
expect_no_out "unbound variable"
expect_out "  export PATH=\"$D:\$PATH\""

begin "the latest release cannot be found: the reason is said, nothing is downloaded"
P="$SYS"
echo "0 429 " > "$T/curl-latest.fake"
run_install "$P" /bin/bash
expect_fail
expect_out "cannot find the latest release"
expect_out "HTTP 429"
expect_no_out "the version must look like"
expect_no_file "$H/.velxio"
echo "6 000 " > "$T/curl-latest.fake"
run_install "$P" /bin/bash
expect_fail
expect_out "cannot find the latest release"
expect_no_out "the version must look like"
echo "0 302 https://github.com/velxio/velxio-cli/releases/tag/v1/../x" > "$T/curl-latest.fake"
run_install "$P" /bin/bash
expect_fail
expect_out "the version must look like"
expect_no_file "$H/.velxio"
if grep -q "releases/download" "$T/curl.log"; then fail "a download was asked for"; else ok "no download was asked for"; fi
rm -f "$T/curl-latest.fake"

begin "a wrong checksum installs nothing"
mkdir -p "$H/.local/bin"
P="$H/.local/bin:$SYS"
run_install "$P" /bin/bash "VELXIO_CLI_DOWNLOAD_BASE=http://127.0.0.1:$PORT/bad" "$PIN"
expect_fail
expect_out "SHA256 mismatch"
expect_no_file "$H/.local/bin/velxio-cli"
expect_no_file "$H/.velxio"

begin "an unknown option installs nothing; --help prints the usage"
P="$SYS"
run_install "$P" /bin/bash "$BASE" "$PIN" -- --modfy-path
expect_fail
expect_out "unknown option"
expect_no_file "$H/.velxio"
run_install "$P" /bin/bash "$BASE" "$PIN" -- --help
expect_code 0
expect_out "--modify-path"
expect_no_file "$H/.velxio"

echo
if [ "$FAILED" -eq 0 ]; then
  echo "test-install.sh: all checks passed"
else
  echo "test-install.sh: $FAILED check(s) failed"
  exit 1
fi

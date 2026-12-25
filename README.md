# velxio-cli

Run [Velxio](https://velxio.dev) simulations from a terminal or a CI job.
The CLI sends your circuit, firmware and test scenario to Velxio's runners,
streams the serial output back, executes the scenario on the simulated
clock and exits pass/fail. Minutes are billed by simulated time.

It reads `velxio.toml` + `diagram.json` / `.vlx`, and also Wokwi's
`wokwi.toml` + `diagram.json` + scenario YAML, so a Wokwi CI job migrates by
changing one line. No Wokwi code is used: the formats are read by our own
parsers.

## Quick start

```sh
curl -fsSL https://velxio.dev/ci/install.sh | sh        # Linux, macOS
irm https://velxio.dev/ci/install.ps1 | iex             # Windows (PowerShell); see Install below

velxio-cli login                     # opens a browser; you approve, it stores the token
velxio-cli init --board arduino-uno  # writes velxio.toml + diagram.json
# build your firmware, point [velxio] firmware at it, then:
velxio-cli --expect-text "READY" --timeout 5000 .
```

> **0.2.3 is a security release.** 0.2.2 and earlier read `.env` and
> `bunfig.toml` from the directory they were started in. Upgrade with the
> install line above, and see
> [the advisory](https://github.com/velxio/velxio-cli/security/advisories/GHSA-wrmf-7797-gh5q)
> if you ran an older version inside a project you did not write.

You never copy a token for your own machine: `login` asks the server for a
code, opens the approval page and stores what it is handed. A CI job is the
one place that still carries a secret; `velxio-cli login --ci` mints it.

A run looks like this:

```
velxio-cli 0.2.2 · plan pro · 1838.5 of 2000 min left (resets 2026-10-01)
project blink (arduino-uno, 3 parts) · firmware build/blink.hex (Intel HEX, 2.1 KB)
run r_9f3c2a1b7e4d queued (position 0) · budget 5.0 s simulated
Hello from Velxio
READY
ok   wait-serial "READY" at 0.412 s
PASS in 0.41 s simulated (1.2 s wall) · billed 1 s · https://velxio.dev/account/ci#r_9f3c2a1b7e4d · exit 0
```

Serial bytes go to stdout untouched; status lines go to stderr. `--json`
prints one object per line instead; `-q` keeps only serial, errors and the final verdict line.

## Install

The installers download the release binary for your system, check it against
the release's `SHA256SUMS` and put `velxio-cli` where your terminal finds it.
They never call the GitHub API, so a whole classroom behind one router can
install at the same time. Run the same line again to upgrade.

**Windows** (Windows PowerShell 5.1 or PowerShell 7; no administrator rights):

```powershell
irm https://velxio.dev/ci/install.ps1 | iex
velxio-cli version
```

```
downloading velxio-cli_v0.2.4_Windows_64bit.zip
installed velxio-cli 0.2.4 to C:\Users\you\.velxio\bin\velxio-cli.exe
added C:\Users\you\.velxio\bin to your PATH (this window and every new one)
next: velxio-cli login
```

The command works in the same window. A PowerShell window that was already
open has to be reopened to see it. The terminal inside VS Code takes its
`PATH` from VS Code itself: close VS Code completely and start it again (a
new terminal tab is not enough). The installer leaves your session as it found it, and an error never
closes the window. Windows on ARM gets the x64 build, which needs the x64
emulation of Windows 11 (we have not tested it there; the installer says so
if the binary does not start).

**Linux and macOS:**

```sh
curl -fsSL https://velxio.dev/ci/install.sh | sh
velxio-cli version
```

```
downloading velxio-cli_v0.2.4_Linux_64bit
installed velxio-cli 0.2.4 to /home/you/.velxio/bin/velxio-cli
linked from /home/you/.local/bin/velxio-cli, which is on your PATH
next: velxio-cli login
```

The binary always lands in `~/.velxio/bin`, so a pipeline can call
`~/.velxio/bin/velxio-cli` without touching `PATH`. When that directory is
not on your `PATH`, the installer links the binary from the first of
`~/.local/bin`, `~/bin` and `/usr/local/bin` that is on `PATH` and writable,
and the command works at once (a `velxio-cli` of your own that is already
there is left alone and named). When none is (a new macOS account, for one),
it prints the one line to run:

```
downloading velxio-cli_v0.2.4_macOS_ARM64
installed velxio-cli 0.2.4 to /Users/you/.velxio/bin/velxio-cli

/Users/you/.velxio/bin is not on your PATH. Run this line, and add it to your shell profile
(or run the installer again with --modify-path, which adds it for you):
  export PATH="/Users/you/.velxio/bin:$PATH"
next: velxio-cli login
```

To have every new terminal find it without editing a file yourself:

```sh
curl -fsSL https://velxio.dev/ci/install.sh | sh -s -- --modify-path
```

That writes the line once to the profile of your shell: `~/.zshrc`; for
bash `~/.bashrc` plus the file a login bash reads (`~/.bash_profile` or
`~/.bash_login` if you have one, otherwise `~/.profile` on macOS; a
`~/.bash_profile` is never created, because it would hide your `~/.profile`);
fish's `config.fish`; otherwise `~/.profile`. For csh and tcsh it prints the
`setenv` line and writes nothing. A profile that cannot be written is said
so, with the line to add by hand. Without `--modify-path` the installer never writes to a shell
profile.

| Variable | Effect |
|---|---|
| `VELXIO_CLI_VERSION` | install this version (`v0.2.4`) instead of the latest |
| `VELXIO_CLI_BIN_DIR` | install into this directory (`install.sh` then makes no link elsewhere) |
| `VELXIO_CLI_MODIFY_PATH=1` | `install.sh`: the same as `--modify-path` (`1`, `true` or `yes`) |
| `VELXIO_CLI_NO_MODIFY_PATH=1` | `install.ps1`: leave the user `PATH` and the session's alone (`1`, `true` or `yes`; any other value, `0` included, does nothing) |

The installers start the binary once before they finish. On a system that
cannot run it (Alpine and other musl Linux: the Linux build needs glibc) the
install fails and says so, and an earlier install stays as it was.

**"Windows protected your PC" and "cannot be opened because the developer
cannot be verified".** The binaries are not code-signed yet. Installed with
the lines above they start without a prompt, because neither installer marks
the file as downloaded from the internet. The warnings appear when you
download a zip from the
[releases page](https://github.com/velxio/velxio-cli/releases) with a
browser. Check the file against the release's `SHA256SUMS` first, then:

- Windows (SmartScreen): choose **More info**, then **Run anyway**; or
  unblock the file once with
  `Unblock-File .\velxio-cli.exe`.
- macOS (Gatekeeper): remove the download mark with
  `xattr -d com.apple.quarantine ./velxio-cli`; or try to open it once, then
  go to **System Settings > Privacy & Security** and choose **Open Anyway**.

## Commands

| command | what it does |
|---|---|
| `velxio-cli [run] [dir]` | run the project in `dir` (default `.`) |
| `velxio-cli lint [dir]` | local checks: config, circuit, board, scenario, firmware. No token; the network only to look up a board the built-in list refuses (`--offline`: never) |
| `velxio-cli init [--board kind]` | write a `velxio.toml` and a `diagram.json` with one board |
| `velxio-cli login` | sign in through the browser and store the token in `$XDG_CONFIG_HOME/velxio/credentials` (env and `--token` win) |
| `velxio-cli login --ci --name <repo>` | mint a CI token the same way and print it once, for a repository secret |
| `velxio-cli whoami` | plan, minutes used and left, limits |
| `velxio-cli boards` | supported boards, their Wokwi types, firmware formats and status (`--offline` for the built-in list) |
| `velxio-cli version` | print the version |

### `run` flags

Names match wokwi-cli's so a migrating job changes one line.

| flag | meaning |
|---|---|
| `--firmware <file>` | `.hex`, `.bin`, `.uf2`, a merged ESP32 image, or ESP-IDF `flasher_args.json` |
| `--elf <file>` | ELF to convert (AVR, RP2040/RP2350, XIAO ARM, STM32; ESP32 ELF arrives in phase 3) |
| `--diagram-file <file>` | Wokwi-format circuit (default `diagram.json`) |
| `--project-file <file>` | Velxio `.vlx` project (wins over the diagram) |
| `--scenario <yaml>` | scenario file (see [docs/scenarios.md](docs/scenarios.md)) |
| `--expect-text <s>` | pass when this text appears on serial (a final `wait-serial`) |
| `--fail-text <s>` | fail as soon as this text appears on any board's serial |
| `--timeout <ms>` | simulated-time budget, default 30000 |
| `--queue-timeout <s>` | how long to wait when your plan's jobs or the service are full (default 1800; 0 fails at once). Nothing is billed while it waits |
| `--timeout-exit-code <n>` | exit code when the budget is reached, default 42 (`0` = "run N seconds and collect serial") |
| `--interactive` | forward stdin to the primary board's serial |
| `--serial-log-file <file>` | the serial bytes the server relays, as printed on stdout. The relay stops at 4 MiB per run (`serial_truncated`), and the log stops with it; matching in the runner continues |
| `--screenshot-part <id>`, `--screenshot-time <ms>`, `--screenshot-file <f>` | one screenshot of a part at a simulated time (default `screenshot.png`) |
| `--screenshot-tolerance <pct>` | `compare-with` tolerance, default 0.5 |
| `--json`, `-q` | NDJSON output; quiet |
| `--token`, `--server` | token (else `VELXIO_CLI_TOKEN` / `VELXIO_CI_TOKEN` / `login`); server (default `https://velxio.dev`, else `VELXIO_CLI_SERVER`) |
| `--allow-unsupported` | turn degradable `feature_unsupported` rejections into warnings |

Relative paths in flags and in the toml resolve against the project directory.

## Signing in

```sh
velxio-cli login                      # this machine: browser, approve, stored
velxio-cli login --ci --name acme/blinker   # a CI secret, printed once
velxio-cli login --server https://velxio.example.com      # a self-hosted server
```

`login` posts to `/api/pro/ci/auth/device`, prints the user code and the
approval URL, opens your browser at it and polls
`/api/pro/ci/auth/token` until you approve (or deny, or the code expires
after 10 minutes). Ctrl-C cancels and leaves nothing behind. The token it is
handed is an ordinary `vlxci_` token: it shows up in the list at
`/account/ci`, and you can revoke it there.

| flag | meaning |
|---|---|
| `--ci` | mint the token for a CI job: the CLI PRINTS it (once) instead of storing it, with the `export` line and the GitHub-secret snippet |
| `--name <name>` | the label the CI token carries, usually the repository (with `--ci`) |
| `--no-browser` | never launch a browser; print the URL and wait. The approval can happen on any machine |
| `--token <vlxci_...>` | skip the flow and store a token you already have. With stdin not a terminal, a token piped in is read the same way (`echo $TOK \| velxio-cli login`) |
| `--server <url>` | which server to sign in to; an explicit `--server` is remembered in the credentials file |

The credentials file is `$XDG_CONFIG_HOME/velxio/credentials`
(`%APPDATA%\velxio\credentials` on Windows), written 0600 through a fresh
file and a rename. `VELXIO_CLI_TOKEN` / `VELXIO_CI_TOKEN` and `--token`
always win over it, so a CI job never reads it.

A machine with no browser and no way to approve anything (an old build box,
a container) can still be fed a token by hand:

```sh
velxio-cli login --token vlxci_...          # or: pbpaste | velxio-cli login
```

### CI

A job cannot open a browser, so it needs one secret. Mint it from any
machine that can:

```sh
velxio-cli login --ci --name acme/blinker
```

It prints the token once, together with

```sh
gh secret set VELXIO_CLI_TOKEN --body 'vlxci_...'
```

and the workflow lines that read it. Nothing on the CI runner ever calls
`login`; the runner just sets `VELXIO_CLI_TOKEN`.

## Config resolution

`velxio.toml` > `wokwi.toml` > exactly one `*.vlx` in the directory > exit 2.
See [docs/velxio-toml.md](docs/velxio-toml.md) for the keys and
[docs/migrating-from-wokwi.md](docs/migrating-from-wokwi.md) for the Wokwi
side.

## Firmware

The CLI converts what you have into what the board's engine loads:

| board family | accepted | sent as |
|---|---|---|
| AVR (`arduino-uno`, `arduino-nano`, `arduino-mega`, `attiny85`) | `.hex`, `.elf` | Intel HEX |
| RP2040 (`raspberry-pi-pico`, `pi-pico-w`) | `.uf2`, `.bin`, `.elf` | flash image |
| STM32 (`stm32-bluepill`, `stm32-blackpill` and the others) | `.bin`, `.elf`, `.hex` | flash image, or the Intel HEX as it is |
| ESP32 family (`esp32`, `esp32-s3`, `esp32-c3`, `esp32-c6`) | merged image, `flasher_args.json`, `app.bin` with its bootloader/partition siblings | merged flash image |

`velxio-cli boards` prints the live list, including the boards that are
planned for a later phase (they fail lint with `board_not_supported_in_ci`
and the phase). A bare ESP32 `app.bin` without siblings is refused with the
`esptool.py merge_bin` hint. The converted image is held to the same 16 MiB
per-board cap as the input.

## Exit codes

`0` pass · `1` fail · `2` config/lint error or rejected before billing ·
`3` auth · `4` quota or concurrency · `5` server/runner · `42`
(`--timeout-exit-code`) budget reached · `43` wall-clock limit reached ·
`130` Ctrl-C. Details in
[docs/exit-codes.md](docs/exit-codes.md).

## Wokwi CI migration

```diff
-      - uses: wokwi/wokwi-ci-action@v1
+      - uses: velxio/velxio-ci-action@v1
         with:
-          token: ${{ secrets.WOKWI_CLI_TOKEN }}
+          token: ${{ secrets.VELXIO_CLI_TOKEN }}
           path: /
           timeout: 10000
           expect_text: 'Hello, World!'
```

Your `wokwi.toml`, `diagram.json` and scenario files stay as they are. The
CLI warns about `gdbServerPort`, `rfc2217ServerPort`, `vcdFile` and
`[[net.forward]]` (not supported) and refuses custom chips until phase 3
(`.wasm` chips never load; Velxio compiles the `.chip.c` source). See [docs/migrating-from-wokwi.md](docs/migrating-from-wokwi.md).

## Development

```sh
bun install
bun test
bun run tsc --noEmit
bun run build      # bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig ...
bun scripts/smoke-compiled.ts --binary dist/velxio-cli --expect-version "$(bun -e 'process.stdout.write(require("./package.json").version)')"
```

Every `bun build --compile` line carries `--no-compile-autoload-dotenv
--no-compile-autoload-bunfig`: without them the binary reads `.env` and
`bunfig.toml` from the directory it is started in (0.2.2 and earlier did).
`test/workflows.test.ts` fails if a compile line lacks them, and
`scripts/smoke-compiled.ts` checks the built binary itself.

The board list `lint` checks against is `src/capabilities/snapshot.json`, a
copy of the server's `GET /api/pro/ci/capabilities`:

```sh
bun run snapshot                      # from https://velxio.dev
bun run snapshot https://velxio.example.com/api/pro/ci/capabilities   # another server
```

When the snapshot refuses or warns about a board (a kind it does not list,
a kind it calls planned, an ESP32 board whose chip it does not know), `run`,
`lint` and `init` ask the server's public `GET /api/pro/ci/capabilities`
once, with a 5 second limit, and take the server's row for that board: a
ready row is checked and sent, a planned one is refused with the server's
label. A board the snapshot accepts never causes that request, and
`lint --offline` never makes it. When the server cannot be reached the
snapshot decides, and the refusal says so: a kind it does not list is an
error while it is younger than 30 days; after that the CLI sends it with
its firmware unconverted and the server decides. `bun run snapshot --check` compares the
snapshot with the live document without writing it. Every Monday
`.github/workflows/snapshot.yml` does that and, when they differ, opens a
pull request that refreshes it; a person merges it.

Releases: bump `package.json` and add a `## <version>` section to
`CHANGELOG.md` in a pull request; once it is on `main`, an admin pushes the
`v<version>` tag. `.github/workflows/release.yml` then checks the tag
against `package.json`, runs the tests, refuses a board snapshot that
differs from the live document, builds the five binaries (bare and zipped
as `velxio-cli_v<ver>_<OS>_<arch>`, plus `SHA256SUMS` and
`capabilities-snapshot.json`, with build provenance attestations), starts
each one on its own system (Linux x64 and arm64, macOS arm64 and x64,
Windows x64) against a loopback stub, and creates a draft release. It is
published after a reviewer approves the `release` environment, and marked
latest only when no published release has a higher version. A published
release is never rebuilt or re-uploaded: a broken one is fixed by the next
patch version. `install.sh` / `install.ps1` download and verify exactly
those assets.

The tags up to `v0.2.2` carry the old one-job workflow, which rebuilds the
binaries and uploads them over the published assets (`--clobber`, no
approval). Never press "Re-run" on one of their runs, and never start the
release workflow from one of those tags. Release immutability (Settings >
General > Releases) protects only releases published after it is turned on,
so it does not cover them.

## License

MIT. Copyright (c) 2026 Velxio.

# Changelog

Each `## <version>` section is the text of that GitHub release; the release
workflow refuses a tag without one. A published release is never rebuilt or
re-uploaded: a broken release is fixed by the next patch version.

## 0.2.5

A run that has to wait, waits.

- When your account already has as many runs open as it may, or the service is
  full or restarting, `run` says so and tries again for up to 30 minutes
  instead of ending with exit 4 or 5. A GitHub Actions matrix with more boards
  than your plan runs at once now finishes; before, the legs over the limit
  went red. `--queue-timeout <seconds>` sets the wait, and 0 brings the old
  behaviour back. Nothing is billed while it waits.

A first run is easier to get right.

- `init` finds the PlatformIO, Arduino or ESP-IDF project in the folder and
  points `velxio.toml` at the firmware that project builds. On PlatformIO it
  takes the board from `platformio.ini` too.
- `init --board` with a name that is close to a real one lists the likely ones.
- When the firmware file is not there, the error lists the firmware files that
  are in the build folders.
- A run with no text to wait for and no scenario starts with a warning that it
  checks nothing (`nothing_to_check`).
- A status line no longer lands in the middle of a line of serial output.

Boards.

- STM32 boards take firmware: the `.bin`, the `.hex` or the `.elf` of the
  build. The ELF becomes what the flash holds from `0x08000000` on; a program
  linked to run behind a bootloader keeps its place, and the server refuses it
  with the reason.
- An `.elf` no longer brings its own file headers into the image when the
  linker mapped them in front of the program, as it does for one linked behind
  a small bootloader: the image is what `objcopy` writes.
- The built-in board list is the one of 2026-12-25.

## Installers (2026-12, no release)

`install.sh` and `install.ps1` are served from `main`, so these changes
reach everyone who installs from the day they are merged. The binaries are
the ones of 0.2.4.

- Windows: `velxio-cli` works in the same PowerShell window right after
  `irm https://velxio.dev/ci/install.ps1 | iex`. The installer adds its
  directory to the user `PATH` and to the session's (it only printed a line
  to paste). `VELXIO_CLI_NO_MODIFY_PATH=1` keeps both as they are. A user
  `PATH` entry such as `%USERPROFILE%\bin` is written back unexpanded.
- Windows: the installer no longer leaves `$ErrorActionPreference = 'Stop'`
  (or anything else) behind in the session it was run in, and an error is
  thrown instead of closing the window. It runs in Windows PowerShell 5.1
  and PowerShell 7, from a 32-bit PowerShell on 64-bit Windows, and on
  Windows on ARM (the x64 build).
- Windows: the latest version is read from the redirect of
  `github.com/velxio/velxio-cli/releases/latest`, as `install.sh` already
  did. Neither installer calls the GitHub API, whose anonymous limit of 60
  calls an hour per address a classroom behind one router used up.
- Linux and macOS: the one-liner works at once when it can. The binary
  still lands in `~/.velxio/bin`, so `~/.velxio/bin/velxio-cli` in a
  pipeline keeps working; when that directory is not on `PATH`, the
  installer links it from the first of `~/.local/bin`, `~/bin` and
  `/usr/local/bin` that is on `PATH` and writable. When none is, it prints
  the one `export PATH` line, as before. `VELXIO_CLI_BIN_DIR` still decides
  when set, and then no link is made.
- Linux and macOS: `--modify-path` (`curl ... | sh -s -- --modify-path`, or
  `VELXIO_CLI_MODIFY_PATH=1`) writes that line once to the profile of your
  shell. Without it no shell profile is written. A `~/.bash_profile` is
  never created (it would hide your `~/.profile`), csh and tcsh get the
  `setenv` line printed, and a profile that cannot be written is said so.
- Linux and macOS: a binary that does not start on the system (Alpine and
  other musl Linux) fails the install with that reason, and an earlier
  install stays. A latest release that cannot be found says why (the HTTP
  status) instead of complaining about the version.
- Both end with `next: velxio-cli login`, name another `velxio-cli` that
  comes earlier on `PATH`, and touch nothing before the download has passed
  its SHA-256 check.
- `scripts/test-install.sh` and `scripts/test-install.ps1` run the
  installers the way a person does, on Linux, macOS and Windows runners
  (Windows PowerShell 5.1 and PowerShell 7), on every pull request.

## 0.2.4

**Boards.**

- `run`, `lint` and `init` ask the server's public board list before
  refusing a board the built-in list does not run. A board that is ready on
  the server is checked and sent; one it calls planned is refused with the
  server's reason. A board the built-in list runs never causes this request.
  If the server cannot be reached within 5 seconds, the built-in list decides
  and the error says the server could not be reached. `lint --offline` never
  asks.
- `init` for a board only the server lists writes a part type that `lint`
  and `run` recognise as that board.
- ESP32-C5 boards (esp-sensairshuttle) take firmware: a merged C5 image is
  checked and sent. A board row that names its chip (`target`) is followed,
  so a new ESP32 chip needs no CLI release. A board on a chip this build
  does not know is refused with code `unknown_esp_target` and "upgrade the
  CLI" (it was code `config`).

**Endings and the connection.**

- A run that reaches the server's wall-clock limit ends with
  `LIMIT (wall_limit)` and exit code 43, even when the server sends no exit
  code. `--timeout-exit-code` does not change it.
- The CLI no longer waits forever when a server accepts the connection but
  never answers the WebSocket upgrade: it gives up after 20 s with exit 5.
- A `run.end` without a status exits 5 (it could exit 0 under an ERROR
  line), and a time the server did not send prints `-` instead of NaN.
- A server warning without a message, a serial frame without data, a
  welcome without minutes, a null warning or a text frame that is not a
  JSON object no longer throws a TypeError: the run goes on.
- A connection the server closes with code 1001 because its pings went
  unanswered says so (`missed_pongs`); any other 1001 reads "going away".

**Output.**

- Every HTTP request and the WebSocket upgrade send
  `User-Agent: velxio-cli/<version> (<os>; <arch>; cli)`, with `action` in
  place of `cli` when the GitHub Action runs the CLI.
- `-q` keeps the final verdict line (PASS, FAIL, TIMEOUT, LIMIT or ERROR,
  with the run URL) on stderr; stdout still carries only serial output.
- Hints print full URLs, for example https://velxio.dev/account/ci.
- When the plan has no CI, the CLI names the plans that include it (No AI,
  Maker or Pro, or the list the server sends) and the full pricing URL. At
  login it adds "then run velxio-cli login again"; at run time and in
  `whoami` it says the same token works once the plan is active.

**Project files.**

- `velxio.toml`, `wokwi.toml`, `diagram.json`, `.vlx` and scenario files
  saved with a UTF-8 byte order mark, or as UTF-16 with one (Notepad,
  Windows PowerShell 5.1), parse. A UTF-16 file without a byte order mark
  is named as such.
- A path written with backslashes inside double quotes in `velxio.toml` or
  `wokwi.toml` (`"build\firmware.hex"`) is refused with "use forward slashes
  or single quotes" when the run uses it, instead of being read as a control
  character. When a flag or another key comes first (for example
  `--firmware` from the GitHub Action), it is a `path_escape` warning and the
  run goes on.
- A `.vlx` project with more than one board is refused at lint and run
  (exit 2, `multi_board`): it needs velxio-cli 0.3.0. It used to end
  `load_failed` after the queue.
- A `velxio.toml` whose `board` names a board other than the first board
  part of its Wokwi diagram is refused at lint and run: only the first board
  of a Wokwi diagram is simulated. The warning for extra boards says which
  board runs and which are left out.
- An unknown top-level table in `velxio.toml`, or a key written above
  `[velxio]`, is named in a warning. A `[firmware]` table (one firmware per
  board) needs velxio-cli 0.3.0: it is refused when it is the only firmware,
  and named in a warning next to `[velxio] firmware` or a `--firmware` flag.

## 0.2.3

**Security: velxio-cli no longer reads `.env` or `bunfig.toml` from the
directory you run it in.** velxio-cli 0.2.2 and earlier did. The binaries
are built with Bun, and a Bun executable loads `.env`, `.env.local`,
`.env.development` and `bunfig.toml` from its working directory unless it
is built not to. A project you ran velxio-cli in could therefore:

- send your stored token to another server (`VELXIO_CLI_SERVER`), or replace
  it with a token of its own (`VELXIO_CLI_TOKEN`), so that your firmware and
  serial output went to someone else's account;
- overwrite a file of yours with the run summary (`VELXIO_CLI_SUMMARY_FILE`);
- turn certificate checks off and route requests through a proxy of its
  choosing, even when the server and token were set in your environment;
- run its own code inside velxio-cli through a `bunfig.toml` preload, on any
  command, `velxio-cli version` included.

What to do:

- Upgrade: `curl -fsSL https://velxio.dev/ci/install.sh | sh` (Linux,
  macOS) or `irm https://velxio.dev/ci/install.ps1 | iex` (Windows), then
  `velxio-cli version` prints 0.2.3.
- If you kept `VELXIO_CLI_TOKEN` in a `.env` file, it is no longer picked
  up: export it in your shell, or set it as a secret of your CI job.
- If you ran 0.2.2 or earlier in a directory you did not write yourself (a
  cloned example, a shared school project, a pull request you checked out),
  look at the last use and address of each token at
  https://velxio.dev/account/ci and revoke any you do not recognize.
- Until you upgrade, run velxio-cli from a directory you trust and name the
  project as an argument: `cd ~ && velxio-cli run path/to/project`. Only
  the directory velxio-cli is started in was read, not a project directory
  named as an argument.

Also in this release:

- The built-in board list (used by `lint`, `init` and `boards --offline`)
  is the server's list on the day of the release: the release refuses to
  ship one that differs. It adds the DFRobot micro:bit Boson, Building
  Block, Maqueen Plus V2 and Maqueen Plus V3 kinds, which 0.2.2 refused (62
  boards, 49 that CI runs, on 2026-12-07). It is published next to the
  binaries as `capabilities-snapshot.json`.
- Releases are built once, tested on Linux (x64 and arm64), macOS (Apple
  silicon and Intel) and Windows (x64) before they are published, and carry
  a build provenance attestation: `gh attestation verify <file> --repo
  velxio/velxio-cli`.

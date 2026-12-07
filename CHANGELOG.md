# Changelog

Each `## <version>` section is the text of that GitHub release; the release
workflow refuses a tag without one. A published release is never rebuilt or
re-uploaded: a broken release is fixed by the next patch version.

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

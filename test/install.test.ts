import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * install.sh and install.ps1 take VELXIO_CLI_DOWNLOAD_BASE for the release
 * smoke, which installs the assets it is about to publish from a loopback
 * server. SHA256SUMS comes from the same base as the binary, so a base
 * anyone else can set (a direnv .envrc, a CI env block, a Makefile that
 * exports .env) would make the checksum worthless: only
 * http://127.0.0.1:<port>[/<path>] is accepted. The version is part of the
 * URL too, so it is digits and dots only.
 *
 * install.sh runs here for real against a loopback catcher that counts the
 * requests. install.ps1 cannot run on this host (no pwsh); its two patterns
 * are checked here, and the Windows leg of the release smoke runs the script
 * itself, the refusal included (scripts/smoke-compiled.ts, checkInstaller).
 *
 * Where the binary lands, PATH, the shell profile and what install.ps1
 * leaves in a PowerShell session are tested by running the installers as a
 * person does: scripts/test-install.sh and scripts/test-install.ps1, on
 * Linux, macOS and Windows runners (the installers job of ci.yml). What can
 * be read off the text is also checked here, so `bun test` on any system
 * catches it.
 */

const ROOT = path.join(import.meta.dir, '..');
const REFUSED = 'VELXIO_CLI_DOWNLOAD_BASE is only for the release smoke';

let seen: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let port = 0;
let dir = '';

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      seen.push(new URL(req.url).pathname);
      return new Response('not here', { status: 404 });
    },
  });
  port = server.port!;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-install-'));
});

afterAll(() => {
  server.stop(true);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** Hostile bases, each one that a prefix or line-by-line check would let through to the catcher or elsewhere. */
function hostileBases(): string[] {
  return [
    `http://127.0.0.1:${port}@127.0.0.1:${port}/download`, // userinfo: looks loopback, any host after the @
    `http://localhost:${port}/download`,
    `http://127.0.0.1:${port}.example.invalid/download`,
    `http://127.0.0.1:${port}/download\nhttps://example.invalid/download`,
    `https://127.0.0.1:${port}/download`,
    'https://example.invalid/download',
    `http://127.0.0.1:${port}/download?x=1`,
    `http://127.0.0.1:${port}/download#x`,
  ];
}

async function installSh(env: Record<string, string>) {
  seen = [];
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  const proc = Bun.spawn(['sh', path.join(ROOT, 'install.sh')], {
    cwd: home,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, VELXIO_CLI_BIN_DIR: path.join(home, 'bin'), ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr, requests: [...seen] };
}

const shSkip = process.platform === 'win32';

describe('install.sh', () => {
  test.skipIf(shSkip)('a loopback base is used: the catcher gets the asset request', async () => {
    const r = await installSh({ VELXIO_CLI_VERSION: 'v0.2.3', VELXIO_CLI_DOWNLOAD_BASE: `http://127.0.0.1:${port}/download` });
    // The catcher answers 404, so the install itself fails after the request.
    expect(r.code).not.toBe(0);
    expect(r.stderr).not.toContain(REFUSED);
    expect(r.requests.length).toBeGreaterThanOrEqual(1);
    expect(r.requests[0]).toMatch(/^\/download\/v0\.2\.3\/velxio-cli_v0\.2\.3_(Linux|macOS)_(64bit|ARM64)$/);
  });

  test.skipIf(shSkip)('any other base is refused before a single download', async () => {
    for (const base of hostileBases()) {
      const r = await installSh({ VELXIO_CLI_VERSION: 'v0.2.3', VELXIO_CLI_DOWNLOAD_BASE: base });
      expect({ base, code: r.code === 0 ? 0 : 'failed', refused: r.stderr.includes(REFUSED), requests: r.requests }).toEqual({
        base,
        code: 'failed',
        refused: true,
        requests: [],
      });
    }
  });

  test.skipIf(shSkip)('a version with anything but digits and dots is refused before a single download', async () => {
    for (const version of ['v0.2.2/../../../../attacker/repo/releases/download/v1', '0.2.3/x', 'v', 'latest', 'v0.2.3\nv1']) {
      const r = await installSh({ VELXIO_CLI_VERSION: version, VELXIO_CLI_DOWNLOAD_BASE: `http://127.0.0.1:${port}/download` });
      expect({ version, code: r.code === 0 ? 0 : 'failed', refused: r.stderr.includes('the version must look like v1.2.3'), requests: r.requests }).toEqual({
        version,
        code: 'failed',
        refused: true,
        requests: [],
      });
    }
  });
});

describe('install.ps1', () => {
  const ps1 = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');

  /** A .NET pattern of install.ps1 as a JavaScript RegExp: \A and \z are ^ and $ (no m flag: $ is the very end). */
  function dotnetPattern(re: RegExp): RegExp {
    const m = ps1.match(re);
    expect(m).not.toBeNull();
    const src = m![1]!;
    expect(src.startsWith('\\A')).toBe(true);
    expect(src.endsWith('\\z')).toBe(true);
    return new RegExp('^' + src.slice(2, -2) + '$');
  }

  test('the download base must be http://127.0.0.1:<port>[/<path>], case-sensitive, checked before any download', () => {
    const re = dotnetPattern(/\$env:VELXIO_CLI_DOWNLOAD_BASE -cnotmatch '([^']+)'/);
    expect(re.test(`http://127.0.0.1:${port}/download`)).toBe(true);
    expect(re.test(`http://127.0.0.1:${port}`)).toBe(true);
    for (const base of hostileBases()) expect({ base, accepted: re.test(base) }).toEqual({ base, accepted: false });
    // The refusal throws before the first Invoke-WebRequest of an asset.
    expect(ps1.indexOf('-cnotmatch')).toBeLessThan(ps1.indexOf('Invoke-WebRequest -Uri "$Base/'));
  });

  test('the version must be v and digits and dots', () => {
    const re = dotnetPattern(/\$Version -cnotmatch '([^']+)'/);
    expect(re.test('v0.2.3')).toBe(true);
    for (const v of ['v0.2.2/../../x', 'v', 'vlatest', 'v0.2.3\nv1', 'v0.2.3-rc1']) expect({ v, accepted: re.test(v) }).toEqual({ v, accepted: false });
  });
});

describe('C22: what both installers must never do', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
  const ps1 = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
  /** The script without its comment lines. */
  const code = (text: string) =>
    text
      .split(/\r?\n/)
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');

  test('neither asks the GitHub API: the latest version comes from the releases redirect', () => {
    // 60 anonymous calls an hour per address: one classroom behind one router uses that up.
    expect(sh).not.toContain('api.github.com');
    expect(ps1).not.toContain('api.github.com');
    expect(code(sh)).toContain('https://github.com/$REPO/releases/latest');
    expect(code(ps1)).toContain('https://github.com/$Repo/releases/latest');
  });

  test('install.ps1 is one & { } block with no exit: it runs inside the session of the person who typed irm | iex', () => {
    const body = code(ps1).trim();
    expect(body.startsWith('& {')).toBe(true);
    expect(body.endsWith('}')).toBe(true);
    // Preferences are set inside the block, so they end with it.
    expect(body.indexOf("$ErrorActionPreference = 'Stop'")).toBeGreaterThan(body.indexOf('& {'));
    // exit would close the window.
    expect(/\bexit\b/i.test(body)).toBe(false);
    // Pure ASCII: Windows PowerShell reads a file without a BOM in the ANSI code page.
    expect(/[^\x00-\x7f]/.test(ps1)).toBe(false);
  });

  test('install.ps1 puts the directory on the session PATH and the user PATH, unless VELXIO_CLI_NO_MODIFY_PATH', () => {
    const body = code(ps1);
    expect(body).toContain('$env:Path = "$BinDir;$env:Path"');
    expect(body).toContain('$env:VELXIO_CLI_NO_MODIFY_PATH');
    // 1, true or yes only: a 0 someone exported must not switch it on.
    expect(body).toContain("@('1', 'true', 'yes') -contains ([string]$env:VELXIO_CLI_NO_MODIFY_PATH).Trim()");
    expect(/if \(\$env:VELXIO_CLI_NO_MODIFY_PATH\)/.test(body)).toBe(false);
    // The checksum comes before anything is installed or any PATH is touched.
    expect(body.indexOf('SHA256 mismatch')).toBeGreaterThan(0);
    expect(body.indexOf('SHA256 mismatch')).toBeLessThan(body.indexOf('Expand-Archive'));
    expect(body.indexOf('SHA256 mismatch')).toBeLessThan(body.indexOf('$env:Path = '));
  });

  test('install.sh runs nothing when cut short, never evals, and checks the sum before it installs', () => {
    expect(sh.trimEnd().endsWith('\nmain "$@"')).toBe(true);
    expect(/(^|[^A-Za-z_])eval([^A-Za-z_]|$)/m.test(code(sh))).toBe(false);
    const body = code(sh);
    expect(body.indexOf('SHA256 mismatch')).toBeGreaterThan(0);
    expect(body.indexOf('SHA256 mismatch')).toBeLessThan(body.indexOf('install -m 0755'));
    expect(body.indexOf('SHA256 mismatch')).toBeLessThan(body.indexOf('\n    link_on_path'));
    // Pipelines written from the docs run ~/.velxio/bin/velxio-cli: that stays the place.
    expect(body).toContain('BIN_DIR="$HOME/.velxio/bin"');
    // The binary is started under a second name before it replaces an earlier install or gets a link.
    expect(body.indexOf('"$NEW" version')).toBeGreaterThan(0);
    expect(body.indexOf('"$NEW" version')).toBeLessThan(body.indexOf('mv -f "$NEW" "$BIN_DIR/velxio-cli"'));
    expect(body.indexOf('mv -f "$NEW" "$BIN_DIR/velxio-cli"')).toBeLessThan(body.indexOf('\n    link_on_path'));
    // A link of the person's own is never overwritten.
    expect(body).not.toContain('ln -sf');
    // No new ~/.bash_profile: a login bash would stop reading ~/.profile.
    expect(/\[ "\$OS" = "macOS" \]; then add_to_profile "\$HOME\/\.bash_profile"/.test(body)).toBe(false);
    expect(body.indexOf('SHA256 mismatch')).toBeLessThan(body.indexOf('\n  mkdir -p "$BIN_DIR"'));
  });
});

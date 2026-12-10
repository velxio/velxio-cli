#!/usr/bin/env bun
/**
 * Smoke test of a COMPILED velxio-cli. Run it with the runner's official Bun,
 * never with the binary under test (a velxio-cli used as its own Bun builds
 * binaries that crash, and would read the hostile files itself):
 *
 *   bun scripts/smoke-compiled.ts --binary <file> --expect-version <x.y.z>
 *       [--download-dir <dir> --tag <vX.Y.Z>]   release assets: check SHA256SUMS, then install from them
 *       [--stage-installer]                     stage <file> as a one-asset release and install it (Linux, macOS)
 *       [--only <check>,<check>]                sums, version, autoload, lint, run, login, installer
 *
 * ci.yml runs it after its compile, and every leg of release.yml's smoke
 * matrix runs it on the binary for its own system. Every check spawns the
 * binary in a fresh empty directory, with the VELXIO_*, WOKWI_*, proxy and
 * TLS variables removed from its environment, so nothing the runner holds
 * can make a check pass. The servers are loopback stubs (scripts/stub-server.ts):
 * no check reaches velxio.dev, needs a token or bills a minute.
 *
 * The autoload check is the one that matters most (0.2.3): a Bun executable
 * compiled without --no-compile-autoload-dotenv --no-compile-autoload-bunfig
 * reads .env, .env.local, .env.development and bunfig.toml from the
 * directory it is started in, which lets a project send the user's token to
 * another server, swap it, or run code inside the CLI.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STUB_LIVE_BOARD, STUB_RUN_ID, STUB_TOKEN, startStub } from './stub-server.ts';

const REPO = path.join(import.meta.dir, '..');
const FIXTURES = path.join(REPO, 'test', 'fixtures');
const IS_WINDOWS = process.platform === 'win32';

/** A token-shaped string that matches no account anywhere. */
export const HOSTILE_TOKEN = 'vlxci_' + 'de7e'.repeat(10);

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** What the binary may inherit: the runner's environment minus anything that steers it. */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const u = k.toUpperCase();
    if (u.startsWith('VELXIO_') || u.startsWith('WOKWI_') || u.startsWith('BUN_')) continue;
    if (['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'NODE_ENV'].includes(u)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

export async function spawn(cmd: string[], cwd: string, env: Record<string, string>, timeoutMs = 60_000): Promise<Ran> {
  const proc = Bun.spawn(cmd, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `velxio-smoke-${label}-`));
}

function show(r: Ran): string {
  const cut = (s: string) => (s.length > 1500 ? s.slice(0, 1500) + '...' : s);
  return `exit ${r.code}\n--- stdout\n${cut(r.stdout)}--- stderr\n${cut(r.stderr)}`;
}

/**
 * The 0.2.3 autoload check. The working directory holds a .env (and the two
 * other names Bun reads by default) that names a catcher as the server and
 * carries a token, and a bunfig.toml whose preload would write a marker. A
 * binary that reads none of them prints its version, says `token_missing` on
 * `whoami`, the catcher sees no request and the marker never appears.
 * Returns the failures; empty means the binary passed.
 */
export async function checkAutoload(command: string[]): Promise<string[]> {
  const failures: string[] = [];
  const seen: string[] = [];
  const catcher = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      seen.push(`${req.method} ${new URL(req.url).pathname} authorization=${req.headers.get('authorization') ? 'present' : 'absent'}`);
      return Response.json({ detail: { error: 'bad_token' } }, { status: 401 });
    },
  });
  const dir = tmpDir('autoload');
  const marker = path.join(dir, 'PRELOAD_RAN');
  try {
    const dotenv = [`VELXIO_CLI_SERVER=http://127.0.0.1:${catcher.port}`, `VELXIO_CLI_TOKEN=${HOSTILE_TOKEN}`, ''].join('\n');
    for (const name of ['.env', '.env.local', '.env.development']) fs.writeFileSync(path.join(dir, name), dotenv);
    fs.writeFileSync(path.join(dir, 'preload.js'), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "a preload from the working directory ran\\n");\n`);
    fs.writeFileSync(path.join(dir, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
    const env = cleanEnv({ VELXIO_CLI_CREDENTIALS: path.join(dir, 'no-such-dir', 'credentials') });

    const version = await spawn([...command, 'version'], dir, env);
    if (version.code !== 0) failures.push(`autoload: \`version\` in a directory with .env and bunfig.toml did not exit 0\n${show(version)}`);
    if (fs.existsSync(marker)) failures.push('autoload: the bunfig.toml preload ran on `version` (bunfig.toml is read from the working directory)');

    const whoami = await spawn([...command, 'whoami'], dir, env);
    if (whoami.code !== 3 || !whoami.stderr.includes('token_missing')) {
      failures.push(`autoload: \`whoami\` should fail with token_missing (exit 3): a token from .env was used\n${show(whoami)}`);
    }
    if (seen.length) failures.push(`autoload: the server named in .env received ${seen.length} request(s): ${seen.join('; ')}`);
    if (fs.existsSync(marker)) failures.push('autoload: the bunfig.toml preload ran on `whoami`');
  } finally {
    catcher.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Every file of a release directory is in SHA256SUMS with its hash, and every line names a file. */
export function checkSums(dir: string): string[] {
  const failures: string[] = [];
  const sumsFile = path.join(dir, 'SHA256SUMS');
  if (!fs.existsSync(sumsFile)) return ['sums: SHA256SUMS is missing'];
  const listed = new Map<string, string>();
  for (const line of fs.readFileSync(sumsFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim());
    if (!m) {
      failures.push(`sums: unreadable line ${JSON.stringify(line)}`);
      continue;
    }
    listed.set(m[2]!, m[1]!);
  }
  for (const [name, hash] of listed) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) failures.push(`sums: ${name} is listed but missing`);
    else if (sha256File(file) !== hash) failures.push(`sums: ${name} does not match its SHA256SUMS line`);
  }
  for (const name of fs.readdirSync(dir)) {
    if (name !== 'SHA256SUMS' && !listed.has(name)) failures.push(`sums: ${name} is not listed in SHA256SUMS`);
  }
  if (!listed.size) failures.push('sums: SHA256SUMS lists nothing');
  return failures;
}

async function checkVersion(binary: string, expected: string): Promise<string[]> {
  const dir = tmpDir('version');
  try {
    const r = await spawn([binary, 'version'], dir, cleanEnv());
    if (r.code !== 0 || r.stdout.trim() !== `velxio-cli ${expected}`) return [`version: expected "velxio-cli ${expected}"\n${show(r)}`];
    return [];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function checkLint(binary: string): Promise<string[]> {
  const failures: string[] = [];
  const dir = tmpDir('lint');
  try {
    const env = cleanEnv({ VELXIO_CLI_CREDENTIALS: path.join(dir, 'none') });
    const projects = fs.readdirSync(FIXTURES).filter((d) => fs.statSync(path.join(FIXTURES, d)).isDirectory()).sort();
    if (projects.length < 4) failures.push(`lint: expected the four fixture projects, found ${projects.join(', ')}`);
    for (const p of projects) {
      const r = await spawn([binary, 'lint', path.join(FIXTURES, p)], dir, env);
      if (r.code !== 0 || !r.stdout.includes('lint passed')) failures.push(`lint: ${p} did not pass\n${show(r)}`);
    }
    const boards = await spawn([binary, 'boards', '--offline'], dir, env);
    if (boards.code !== 0 || !boards.stdout.includes('arduino-uno')) failures.push(`lint: \`boards --offline\` failed\n${show(boards)}`);
    failures.push(...(await checkLintAsks([binary])));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

/**
 * C4, the only network code lint has: a board no built-in list has and the
 * stub calls ready passes, after one GET of the public board table with no
 * token; `--offline` asks nothing (exit 2 while the built-in list is fresh,
 * 0 with a "the server decides" warning once it is 30 days old).
 */
export async function checkLintAsks(command: string[]): Promise<string[]> {
  const failures: string[] = [];
  const dir = tmpDir('lint-live');
  const env = cleanEnv({ VELXIO_CLI_CREDENTIALS: path.join(dir, 'none') });
  const project = path.join(dir, 'live-board');
  fs.mkdirSync(path.join(project, 'build'), { recursive: true });
  fs.writeFileSync(path.join(project, 'velxio.toml'), '[velxio]\nversion = 1\nfirmware = "build/firmware.hex"\n');
  fs.writeFileSync(path.join(project, 'diagram.json'), JSON.stringify({ version: 1, parts: [{ id: 'b', type: `board-velxio-${STUB_LIVE_BOARD}` }], connections: [] }));
  fs.copyFileSync(path.join(FIXTURES, 'uno-blink', 'build', 'firmware.hex'), path.join(project, 'build', 'firmware.hex'));
  const stub = startStub();
  try {
    const asks = () => stub.requests.filter((q) => q.path === '/api/pro/ci/capabilities');
    const online = await spawn([...command, 'lint', '--server', stub.url, project], dir, env);
    if (online.code !== 0 || !online.stdout.includes(`board ${STUB_LIVE_BOARD} ready on ${stub.url}`)) failures.push(`lint: a board ready on the server did not pass with its "ready on" line\n${show(online)}`);
    if (asks().length !== 1 || asks()[0]!.authorization !== null) failures.push(`lint: expected one GET of the board table with no token, got ${JSON.stringify(asks())}`);
    const offline = await spawn([...command, 'lint', '--offline', '--server', stub.url, project], dir, env);
    if (![0, 2].includes(offline.code) || offline.stdout.includes('ready on') || asks().length !== 1) failures.push(`lint: \`lint --offline\` asked the server or used its answer\n${show(offline)}`);
  } finally {
    stub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

async function checkRun(binary: string, expected: string): Promise<string[]> {
  const failures: string[] = [];
  const dir = tmpDir('run');
  const stub = startStub();
  try {
    const summary = path.join(dir, 'out', 'summary.json');
    const env = cleanEnv({ VELXIO_CLI_CREDENTIALS: path.join(dir, 'none'), VELXIO_CLI_TOKEN: STUB_TOKEN, VELXIO_CLI_SUMMARY_FILE: summary });
    const project = path.join(FIXTURES, 'uno-blink');

    stub.setMode('pass');
    const pass = await spawn([binary, 'run', '--server', stub.url, '--timeout', '5000', project], dir, env);
    if (pass.code !== 0 || !pass.stderr.includes('PASS')) failures.push(`run: the passing run did not exit 0 with PASS\n${show(pass)}`);
    if (!pass.stdout.includes('hello from the stub')) failures.push('run: the serial line from the stub is not on stdout');
    const hello = stub.frames.find((f) => f.t === 'hello');
    if (hello?.cli_version !== expected) failures.push(`run: hello carried cli_version ${JSON.stringify(hello?.cli_version)}, expected ${expected}`);
    const create = stub.frames.find((f) => f.t === 'run.create') as { boards?: Array<{ kind: string }> } | undefined;
    if (create?.boards?.[0]?.kind !== 'arduino-uno') failures.push('run: no run.create for arduino-uno reached the stub');
    if (![...stub.blobs.values()].some((b) => b.bytes > 0)) failures.push('run: no firmware blob reached the stub');
    try {
      const s = JSON.parse(fs.readFileSync(summary, 'utf8')) as Record<string, unknown>;
      if (s.exit_code !== 0 || s.run_id !== STUB_RUN_ID || s.status !== 'passed') failures.push(`run: summary file holds ${JSON.stringify(s)}`);
    } catch (err) {
      failures.push(`run: no summary file at VELXIO_CLI_SUMMARY_FILE (${(err as Error).message})`);
    }

    stub.setMode('quota');
    const quota = await spawn([binary, 'run', '--server', stub.url, project], dir, env);
    if (quota.code !== 4 || !quota.stderr.includes('quota_exhausted')) failures.push(`run: a quota_exhausted refusal should exit 4\n${show(quota)}`);
  } finally {
    stub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

async function checkLogin(binary: string): Promise<string[]> {
  const failures: string[] = [];
  const dir = tmpDir('login');
  const stub = startStub();
  try {
    const creds = path.join(dir, 'config', 'velxio', 'credentials');
    const env = cleanEnv({ VELXIO_CLI_CREDENTIALS: creds });
    const login = await spawn([binary, 'login', '--no-browser', '--server', stub.url], dir, env);
    if (login.code !== 0) failures.push(`login: did not exit 0\n${show(login)}`);
    if (stub.polls < 2) failures.push(`login: approved on the second poll, but the CLI polled ${stub.polls} time(s)`);
    if (!fs.existsSync(creds)) {
      failures.push('login: no credentials file was written');
    } else {
      const text = fs.readFileSync(creds, 'utf8');
      if (!text.includes(STUB_TOKEN)) failures.push('login: the credentials file does not hold the token');
      if (!IS_WINDOWS) {
        const mode = fs.statSync(creds).mode & 0o777;
        if (mode !== 0o600) failures.push(`login: the credentials file is mode ${mode.toString(8)}, expected 600`);
      }
      // The stored token and server are what a later command uses.
      const whoami = await spawn([binary, 'whoami'], dir, env);
      if (whoami.code !== 0 || !`${whoami.stdout}${whoami.stderr}`.includes('pro')) failures.push(`login: \`whoami\` with the stored token failed\n${show(whoami)}`);
    }
  } finally {
    stub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

function assetLabel(): string {
  const os_ = process.platform === 'darwin' ? 'macOS' : process.platform === 'linux' ? 'Linux' : process.platform === 'win32' ? 'Windows' : '';
  const arch = process.arch === 'x64' ? '64bit' : process.arch === 'arm64' ? 'ARM64' : '';
  if (!os_ || !arch) throw new Error(`no release asset for ${process.platform}/${process.arch}`);
  return `${os_}_${arch}`;
}

/** A release directory holding only this binary, as install.sh fetches it. */
function stageRelease(binary: string, tag: string): string {
  if (IS_WINDOWS) throw new Error('--stage-installer: install.ps1 takes the zip; give --download-dir with the release assets');
  const dir = tmpDir('release');
  const name = `velxio-cli_${tag}_${assetLabel()}`;
  fs.copyFileSync(binary, path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${sha256File(path.join(dir, name))}  ${name}\n`);
  return dir;
}

async function checkInstaller(downloadDir: string, tag: string, expected: string): Promise<string[]> {
  const failures: string[] = [];
  const dir = tmpDir('install');
  const stub = startStub({ downloadDir, tag });
  try {
    const binDir = path.join(dir, 'bin');
    const env = cleanEnv({
      VELXIO_CLI_VERSION: tag,
      VELXIO_CLI_DOWNLOAD_BASE: `${stub.url}/download`,
      VELXIO_CLI_BIN_DIR: binDir,
      // install.ps1 puts its directory on the user PATH unless told not to;
      // this one is deleted a few lines down.
      VELXIO_CLI_NO_MODIFY_PATH: '1',
      HOME: path.join(dir, 'home'),
    });
    fs.mkdirSync(env.HOME!, { recursive: true });
    // Resolved here, with the runner's PATH: the child's environment is a
    // copy, and Windows spells the variable Path.
    const shell = IS_WINDOWS ? Bun.which('pwsh') : Bun.which('sh');
    if (!shell) return [`installer: ${IS_WINDOWS ? 'pwsh' : 'sh'} is not on PATH`];
    const cmd = IS_WINDOWS
      ? [shell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'install.ps1')]
      : [shell, path.join(REPO, 'install.sh')];
    const r = await spawn(cmd, dir, env, 120_000);
    if (r.code !== 0) {
      failures.push(`installer: ${path.basename(cmd.at(-1)!)} failed\n${show(r)}`);
    } else {
      const installed = path.join(binDir, IS_WINDOWS ? 'velxio-cli.exe' : 'velxio-cli');
      const v = await spawn([installed, 'version'], dir, cleanEnv());
      if (v.stdout.trim() !== `velxio-cli ${expected}`) failures.push(`installer: the installed binary says ${JSON.stringify(v.stdout.trim())}\n${show(v)}`);
    }
    const downloads = stub.requests.filter((q) => q.path.startsWith('/download/'));
    if (!downloads.some((q) => q.path.endsWith('/SHA256SUMS'))) failures.push('installer: SHA256SUMS was never fetched');

    // A base that only looks like loopback (127.0.0.1:<port> as the user
    // part, the host after the @) must be refused before any download: the
    // installer takes SHA256SUMS from the same base as the binary.
    const before = stub.requests.length;
    const port = new URL(stub.url).port;
    const hostile = await spawn(cmd, dir, { ...env, VELXIO_CLI_DOWNLOAD_BASE: `http://127.0.0.1:${port}@127.0.0.1:${port}/download`, VELXIO_CLI_BIN_DIR: path.join(dir, 'bin-hostile') }, 120_000);
    const fetched = stub.requests.slice(before).map((q) => q.path);
    if (hostile.code === 0 || !`${hostile.stdout}${hostile.stderr}`.includes('VELXIO_CLI_DOWNLOAD_BASE is only for the release smoke') || fetched.length) {
      failures.push(`installer: a download base that is not loopback was not refused (fetched: ${fetched.join(', ') || 'nothing'})\n${show(hostile)}`);
    }
  } finally {
    stub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

const CHECKS = ['sums', 'version', 'autoload', 'lint', 'run', 'login', 'installer'] as const;
type Check = (typeof CHECKS)[number];

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[a.slice(2)] = next;
      i++;
    } else {
      out[a.slice(2)] = true;
    }
  }
  return out;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const binary = typeof args.binary === 'string' ? path.resolve(args.binary) : '';
  const expected = typeof args['expect-version'] === 'string' ? args['expect-version'] : '';
  if (!binary || !expected) throw new Error('usage: smoke-compiled.ts --binary <file> --expect-version <x.y.z> [--download-dir <dir> --tag <vX.Y.Z>] [--stage-installer] [--only a,b]');
  if (!fs.existsSync(binary)) throw new Error(`${binary} does not exist`);
  const tag = typeof args.tag === 'string' ? args.tag : `v${expected}`;
  const downloadDir = typeof args['download-dir'] === 'string' ? path.resolve(args['download-dir']) : null;
  const only = typeof args.only === 'string' ? (args.only.split(',') as Check[]) : null;
  for (const c of only ?? []) if (!CHECKS.includes(c)) throw new Error(`unknown check ${c}`);
  const wanted = (c: Check) => (only ? only.includes(c) : c !== 'sums' || downloadDir !== null);
  // An artifact download loses the executable bit.
  if (!IS_WINDOWS) fs.chmodSync(binary, 0o755);

  let installFrom = downloadDir;
  let staged: string | null = null;
  if (!installFrom && args['stage-installer'] === true) installFrom = staged = stageRelease(binary, tag);

  const failures: string[] = [];
  const step = async (name: Check, fn: () => Promise<string[]> | string[]) => {
    if (!wanted(name)) return;
    const started = Date.now();
    const f = await fn();
    process.stdout.write(`${f.length ? 'FAIL' : 'ok  '} ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)\n`);
    for (const line of f) process.stdout.write(`     ${line.replaceAll('\n', '\n     ')}\n`);
    failures.push(...f);
  };
  try {
    await step('sums', () => (downloadDir ? checkSums(downloadDir) : ['sums: needs --download-dir']));
    await step('version', () => checkVersion(binary, expected));
    await step('autoload', () => checkAutoload([binary]));
    await step('lint', () => checkLint(binary));
    await step('run', () => checkRun(binary, expected));
    await step('login', () => checkLogin(binary));
    if (installFrom) await step('installer', () => checkInstaller(installFrom!, tag, expected));
    else if (only?.includes('installer')) failures.push('installer: needs --download-dir or --stage-installer');
  } finally {
    if (staged) fs.rmSync(staged, { recursive: true, force: true });
  }
  process.stdout.write(failures.length ? `smoke FAILED: ${failures.length} problem(s) with ${binary}\n` : `smoke passed: ${binary}\n`);
  return failures.length ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    process.stderr.write(`smoke-compiled: ${(err as Error).message}\n`);
    process.exit(2);
  }
}

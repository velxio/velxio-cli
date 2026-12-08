import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshot } from '../src/capabilities/index.ts';
import { fakeServer } from './helpers/fakeServer.ts';
import { buildMergedImage } from './helpers/binaries.ts';

const CLI = path.join(import.meta.dir, '..', 'src', 'cli.ts');
const FIXTURES = path.join(import.meta.dir, 'fixtures');
/** Nothing listens here: a board lookup fails at once, and no test reaches velxio.dev. */
const DEAD = 'http://127.0.0.1:1';

/** A server whose public board table is the snapshot with `changes` applied per kind. */
function boardsServer(changes: Record<string, Record<string, unknown>>) {
  const boards = snapshot.boards.map((b) => (changes[b.kind] ? { ...b, ...changes[b.kind] } : b));
  for (const [kind, row] of Object.entries(changes)) if (!boards.some((b) => b.kind === kind)) boards.push({ ...snapshot.boards[0]!, kind, wokwi_types: [], ...row });
  return fakeServer(() => {}, {
    http: (_req, url) => (url.pathname === '/api/pro/ci/capabilities' ? Response.json({ version: 1, boards }) : new Response('nope', { status: 404 })),
  });
}

async function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, 'run', CLI, ...args], {
    env: { ...process.env, VELXIO_CLI_CREDENTIALS: '/nonexistent/creds', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

describe('velxio-cli process', () => {
  test('version and help', async () => {
    expect((await run(['version'])).stdout).toMatch(/^velxio-cli \d+\.\d+\.\d+\n$/);
    const help = await run(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('lint [options] [dir]');
  });

  test('login --help offers the browser flow, --ci and the paste path', async () => {
    const help = await run(['login', '--help']);
    expect(help.code).toBe(0);
    for (const flag of ['--ci', '--name <name>', '--no-browser', '--token <token>', '--server <url>']) {
      expect(help.stdout).toContain(flag);
    }
    expect(help.stdout).toContain('sign in through the browser');
  });

  test('lint passes on every fixture project', async () => {
    for (const [dir, board] of [
      ['uno-blink', 'arduino-uno'],
      ['wokwi-esp32', 'esp32-s3'],
      ['pico-uf2', 'pi-pico-w'],
      ['vlx-only', 'arduino-uno'],
    ]) {
      const r = await run(['lint', path.join(FIXTURES, dir!)]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`(${board},`);
      expect(r.stdout).toContain('lint passed');
    }
    const json = await run(['lint', '--json', path.join(FIXTURES, 'uno-blink')]);
    const lines = json.stdout.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const lint = lines.find((l) => l.t === 'lint')!;
    expect(lint.ok).toBe(true);
    expect(lint.board).toBe('arduino-uno');
    expect((lint.plan as unknown[]).length).toBe(5);
    expect(lint.blobs).toEqual([{ name: 'fw-uno', size: 144 }]);
    // wokwi.toml names no scenario: the fixture's YAML is only parsed when passed.
    const scenario = await run(['lint', '--json', '--scenario', 'scenario.yaml', path.join(FIXTURES, 'wokwi-esp32')]);
    expect(scenario.code).toBe(0);
    const plan = scenario.stdout.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.t === 'lint')!.plan as Array<{ kind: string }>;
    expect(plan.map((s) => s.kind)).toEqual(['wait-serial', 'set-control', 'delay', 'set-control', 'set-control', 'wait-serial', 'expect-pin']);
  });

  test('lint fails with exit 2 on a broken project', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-cli-bad-'));
    try {
      fs.writeFileSync(path.join(dir, 'velxio.toml'), '[velxio]\nversion = 1\nfirmware = "nope.hex"\n');
      fs.writeFileSync(path.join(dir, 'diagram.json'), JSON.stringify({ version: 1, parts: [{ id: 'uno', type: 'wokwi-arduino-uno' }], connections: [['uno:1', 'ghost:2', 'red', []]] }));
      const r = await run(['lint', dir]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('unknown part "ghost"');
      const none = await run(['lint', os.tmpdir()]);
      expect(none.code).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('run without a token is exit 3; --vcd-file is exit 2; bad --timeout is exit 2', async () => {
    const noToken = await run(['run', path.join(FIXTURES, 'uno-blink')]);
    expect(noToken.code).toBe(3);
    expect(noToken.stderr).toContain('no API token');
    const vcd = await run(['run', '--vcd-file', 'x.vcd', path.join(FIXTURES, 'uno-blink')], { VELXIO_CLI_TOKEN: 'vlxci_' + 'c'.repeat(40) });
    expect(vcd.code).toBe(2);
    expect(vcd.stderr).toContain('--vcd-file is not supported yet');
    const bad = await run(['run', '--timeout', 'soon', path.join(FIXTURES, 'uno-blink')]);
    expect(bad.code).toBe(2);
    const longFail = await run(['lint', '--fail-text', 'x'.repeat(513), path.join(FIXTURES, 'uno-blink')]);
    expect(longFail.code).toBe(2);
    expect(longFail.stderr).toContain('--fail-text is 513 bytes, over the 512 byte limit');
  });

  test('run and whoami without a token send a WOKWI_CLI_TOKEN user to /account/ci on the --server they use', async () => {
    for (const args of [['run', '--server', 'https://ci.example.org', path.join(FIXTURES, 'uno-blink')], ['whoami', '--server', 'https://ci.example.org']]) {
      const r = await run(args, { WOKWI_CLI_TOKEN: 'x' });
      expect([args[0], r.code]).toEqual([args[0], 3]);
      expect(r.stderr).toContain('mint a vlxci_ token at https://ci.example.org/account/ci');
    }
  });

  test('init writes velxio.toml + diagram.json and refuses to overwrite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-cli-init-'));
    try {
      const r = await run(['init', '--board', 'esp32-c3', dir]);
      expect(r.code).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'velxio.toml'), 'utf8')).toContain('board = "esp32-c3"');
      const d = JSON.parse(fs.readFileSync(path.join(dir, 'diagram.json'), 'utf8')) as { parts: Array<{ type: string }> };
      expect(d.parts[0]?.type).toBe('board-esp32-c3-devkitm-1');
      expect((await run(['init', dir])).code).toBe(2);
      expect((await run(['init', '--server', DEAD, '--board', 'nope', dir])).code).toBe(2);
      // A board CI does not run yet is refused here too, so `init` never
      // writes a project that cannot be run. esp32-cam used to be the case in
      // point and now runs, so the example is one that is still held back.
      const planned = await run(['init', '--force', '--server', DEAD, '--board', 'stm32-bluepill', dir]);
      expect(planned.code).toBe(2);
      expect(planned.stderr).toContain('not available in Velxio CI yet');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('init asks the server about a kind the built-in list does not run: ready there, both files are written', async () => {
    const kind = 'dfrobot-firebeetle2-esp32e';
    expect(snapshot.boards.find((b) => b.kind === kind)?.status).toBe('planned');
    const srv = boardsServer({ [kind]: { status: 'ready', supported_in: null } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-cli-init-live-'));
    try {
      const r = await run(['init', '--server', srv.url, '--board', kind, dir]);
      expect(r.stderr).toBe('');
      expect(r.code).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'velxio.toml'), 'utf8')).toContain(`board = "${kind}"`);
      expect(fs.readFileSync(path.join(dir, 'velxio.toml'), 'utf8')).toContain('firmware = "build/firmware.merged.bin"');
      const d = JSON.parse(fs.readFileSync(path.join(dir, 'diagram.json'), 'utf8')) as { parts: Array<{ type: string }> };
      expect(d.parts[0]?.type).toBe(`board-velxio-${kind}`);
      expect(srv.httpRequests).toEqual([{ path: '/api/pro/ci/capabilities', authorization: null }]);
      // The project it wrote lints against the same server, with a classic ESP32 image (its engine is esp32js).
      fs.mkdirSync(path.join(dir, 'build'));
      fs.writeFileSync(path.join(dir, 'build', 'firmware.merged.bin'), buildMergedImage(0, 0x1000));
      const lint = await run(['lint', '--server', srv.url, dir]);
      expect(lint.stderr).toBe('');
      expect(lint.code).toBe(0);
      expect(lint.stdout).toContain('-> esp-merged');
      expect(lint.stdout).toContain(`ok   board ${kind} ready on ${srv.url}`);
      expect(srv.httpRequests.length).toBe(2);
      // lint --offline never asks: the built-in list refuses, as before.
      const offline = await run(['lint', '--offline', '--server', srv.url, dir]);
      expect(offline.code).toBe(2);
      expect(offline.stderr).toContain('error (board_not_supported_in_ci)');
      expect(offline.stderr).not.toContain('could not reach');
      expect(srv.httpRequests.length).toBe(2);
      // A kind the built-in list runs never asks.
      const uno = await run(['init', '--force', '--server', srv.url, '--board', 'arduino-uno', dir]);
      expect(uno.code).toBe(0);
      expect(srv.httpRequests.length).toBe(2);
    } finally {
      srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('init: a row the server calls planned is refused with the server\'s label; no server, the refusal says so', async () => {
    const srv = boardsServer({ 'dfrobot-firebeetle2-esp32e': { label: 'FireBeetle 2 ESP32-E (new label)', supported_in: 'its proof run in CI' } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-cli-init-live-'));
    try {
      const planned = await run(['init', '--server', srv.url, '--board', 'dfrobot-firebeetle2-esp32e', dir]);
      expect(planned.code).toBe(2);
      expect(planned.stderr).toContain(`error (board_not_supported_in_ci): board kind "dfrobot-firebeetle2-esp32e" is not available in Velxio CI yet; checked with ${srv.url}`);
      expect(planned.stderr).toContain('hint: dfrobot-firebeetle2-esp32e (FireBeetle 2 ESP32-E (new label)): it is planned for its proof run in CI');
      expect(fs.existsSync(path.join(dir, 'velxio.toml'))).toBe(false);
      const unknown = await run(['init', '--server', srv.url, '--board', 'no-such-board', dir]);
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain(`unknown board kind "no-such-board"; ${srv.url} does not list it either`);
      const dead = await run(['init', '--server', DEAD, '--board', 'dfrobot-firebeetle2-esp32e', dir]);
      expect(dead.code).toBe(2);
      expect(dead.stderr).toContain('is not available in Velxio CI yet; could not reach http://127.0.0.1:1 to check');
      expect(dead.stderr).toContain(`the built-in list is from ${snapshot.generated_at.slice(0, 10)}`);
      expect(fs.existsSync(path.join(dir, 'velxio.toml'))).toBe(false);
    } finally {
      srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('boards --offline lists the snapshot', async () => {
    const r = await run(['boards', '--offline']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('arduino-uno');
    expect(r.stdout).toContain('board-esp32-s3-devkitc-1');
    expect(r.stdout).toMatch(/stm32-bluepill .* planned \(phase-\d\)/);
    // Launch control is its own status in the listing, not a phase.
    expect(r.stdout).toMatch(/esp32-p4-preview .* planned \(launch\)/);
    expect(r.stdout).toMatch(/esp32-devkit-c-v4 .* ready/);
    // Counted from the snapshot, so the weekly refresh pull request does not
    // have to edit this test (scripts/update-snapshot.ts, snapshot.yml).
    const ready = snapshot.boards.filter((b) => b.status === 'ready').length;
    expect(r.stdout).toContain(`${ready} of ${snapshot.boards.length} boards ready`);
  });

  test('whoami against a dead server is exit 5; against nothing is exit 3', async () => {
    expect((await run(['whoami'])).code).toBe(3);
    const r = await run(['whoami', '--server', 'http://127.0.0.1:1'], { VELXIO_CLI_TOKEN: 'vlxci_' + 'c'.repeat(40) });
    expect(r.code).toBe(5);
  });
});

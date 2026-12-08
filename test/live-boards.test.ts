import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { boardTable, snapshot, SNAPSHOT_TABLE, type BoardCapability } from '../src/capabilities/index.ts';
import { CAPABILITIES_PATH, fetchLiveBoards, forgetLiveBoards, LIVE_TIMEOUT_MS, overlayLive } from '../src/capabilities/live.ts';
import { prepareRun, type RunFlags } from '../src/client/request.ts';
import { prepareRunAsking } from '../src/commands/boardGate.ts';
import { runCommand } from '../src/commands/run.ts';
import { lintCommand } from '../src/commands/lint.ts';
import type { Output } from '../src/ui/types.ts';
import { buildMergedImage, sampleHex } from './helpers/binaries.ts';
import { fakeServer, WELCOME } from './helpers/fakeServer.ts';
import { rmTmp, tmpProject } from './helpers/tmp.ts';
import { thrown } from './helpers/thrown.ts';
import { CliError } from '../src/errors.ts';

/** The CliError a promise rejects with; fails the test when it resolves or rejects with anything else. */
async function rejected(p: Promise<unknown>): Promise<CliError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CliError) return err;
    throw new Error(`expected a CliError, got ${String(err)}`);
  }
  throw new Error('expected a CliError, nothing was thrown');
}

const FLAGS: RunFlags = { timeout: 30000, interactive: false, allowUnsupported: false, source: 'cli', requireFirmware: true };
const TOKEN = 'vlxci_' + '0123456789abcdef0123456789abcdef01234567';
const BUILT_ON = snapshot.generated_at.slice(0, 10);

/** The same project as request.test.ts: a kind no list of this build has. */
function futureBoardProject(): string {
  return tmpProject({
    'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.hex"\n',
    'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'b', type: 'board-velxio-future-board' }], connections: [] }),
    'fw.hex': sampleHex(),
  });
}

/** A kind the snapshot calls planned (waiting on launch), with a correct classic ESP32 image. */
function fireBeetleProject(vlx = false): string {
  const kind = 'dfrobot-firebeetle2-esp32e';
  const circuit: Record<string, string> = vlx
    ? { 'circuit.vlx': JSON.stringify({ format: 'velxio-project', version: 1, boards: [{ id: 'fb', boardKind: kind }], activeBoardId: 'fb', fileGroups: {}, components: [], wires: [] }) }
    : { 'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'fb', type: `board-velxio-${kind}` }], connections: [] }) };
  return tmpProject({
    'velxio.toml': `[velxio]\nversion = 1\nfirmware = "fw.bin"\n${vlx ? 'project = "circuit.vlx"\n' : ''}`,
    ...circuit,
    'fw.bin': buildMergedImage(0, 0x1000),
  });
}

const FUTURE_ROW: BoardCapability = {
  kind: 'future-board',
  label: 'Future Board',
  family: 'avr',
  engine: 'avr8js',
  wokwi_types: [],
  formats: ['hex'],
  status: 'ready',
  clock: 'sim',
  supported_in: null,
  warnings: [],
};

/** A server whose board table is the snapshot with `changes` applied (and new rows added). */
function liveServer(changes: Record<string, Partial<BoardCapability>>, opts: { status?: number; body?: string; ws?: Parameters<typeof fakeServer>[0] } = {}) {
  const boards: BoardCapability[] = snapshot.boards.map((b) => (changes[b.kind] ? { ...b, ...changes[b.kind] } : b));
  for (const [kind, row] of Object.entries(changes)) if (!snapshot.boards.some((b) => b.kind === kind)) boards.push({ ...FUTURE_ROW, kind, ...row });
  const doc = { version: 1, boards, steps: snapshot.steps, limits: snapshot.limits };
  return fakeServer(opts.ws ?? (() => {}), {
    http: (_req, url) =>
      url.pathname === CAPABILITIES_PATH ? new Response(opts.body ?? JSON.stringify(doc), { status: opts.status ?? 200, headers: { 'content-type': 'application/json' } }) : new Response('nope', { status: 404 }),
  });
}

function capture(): Output & { out: () => string; err: () => string } {
  let out = '';
  let err = '';
  return {
    stdout: (d) => (out += typeof d === 'string' ? d : new TextDecoder().decode(d)),
    stderr: (t) => (err += t),
    out: () => out,
    err: () => err,
  };
}

afterEach(() => {
  forgetLiveBoards();
  setSystemTime();
});

describe('the board gate asks the server only when the built-in list refuses or warns (C4)', () => {
  test('a kind the server runs and no list of this build has is sent with the server row: hex, no warning', async () => {
    const dir = futureBoardProject();
    const srv = liveServer({ 'future-board': {} });
    try {
      // Without the server, today's refusal.
      expect(thrown(() => prepareRun(dir, FLAGS)).code).toBe('unknown_board_type');
      const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
      expect(prepared.request.create.boards).toEqual([{ id: 'b', kind: 'future-board' }]);
      expect(prepared.request.create.firmware).toEqual([{ board_id: 'b', blob: 'fw-b', format: 'hex' }]);
      expect(prepared.warnings.map((w) => w.code)).toEqual([]);
      expect(prepared.checks).toContain(`board future-board ready on ${srv.url} (newer than the built-in list of ${BUILT_ON})`);
      expect(srv.httpRequests).toEqual([{ path: CAPABILITIES_PATH, authorization: null }]);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('a kind the snapshot calls planned is sent when the server says ready, for a diagram and a .vlx', async () => {
    for (const vlx of [false, true]) {
      const dir = fireBeetleProject(vlx);
      const srv = liveServer({ 'dfrobot-firebeetle2-esp32e': { status: 'ready', supported_in: null } });
      try {
        expect(thrown(() => prepareRun(dir, FLAGS)).code).toBe('board_not_supported_in_ci');
        const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
        expect(prepared.request.create.boards).toEqual([{ id: 'fb', kind: 'dfrobot-firebeetle2-esp32e' }]);
        expect(prepared.request.create.firmware).toEqual([{ board_id: 'fb', blob: 'fw-fb', format: 'esp-merged' }]);
        expect(prepared.warnings).toEqual([]);
      } finally {
        srv.stop();
        rmTmp(dir);
        forgetLiveBoards();
      }
    }
  });

  test('a Wokwi board type the snapshot maps to a planned row follows the server row too', async () => {
    const dir = tmpProject({
      'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.bin"\n',
      'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'p4', type: 'board-esp32-p4-preview' }], connections: [] }),
      'fw.bin': buildMergedImage(18, 0x2000),
    });
    const srv = liveServer({ 'esp32-p4-preview': { status: 'ready', supported_in: null } });
    try {
      expect(thrown(() => prepareRun(dir, FLAGS)).code).toBe('board_not_supported_in_ci');
      const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
      expect(prepared.request.create.boards).toEqual([{ id: 'p4', kind: 'esp32-p4-preview' }]);
      expect(prepared.request.create.firmware[0]?.format).toBe('esp-merged');
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('a row the server calls planned is refused with the server label', async () => {
    const dir = fireBeetleProject();
    const srv = liveServer({ 'dfrobot-firebeetle2-esp32e': { label: 'FireBeetle 2 (server label)', supported_in: 'its proof run in CI' } });
    try {
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => srv.url }));
      expect(e.code).toBe('board_not_supported_in_ci');
      expect(e.message).toEndWith(`is not available in Velxio CI yet: it is planned for its proof run in CI; checked with ${srv.url}`);
      expect(e.hints[0]).toBe('dfrobot-firebeetle2-esp32e (FireBeetle 2 (server label)): it is planned for its proof run in CI');
      expect(e.message).not.toContain('could not reach');
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('no server: today\'s refusal, and it says the server could not be reached and how old the list is', async () => {
    const dir = futureBoardProject();
    const srv = liveServer({ 'future-board': {} });
    const url = srv.url;
    srv.stop();
    try {
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => url }));
      expect(e.code).toBe('unknown_board_type');
      expect(e.exitCode).toBe(2);
      expect(e.message).toContain(`is not in this CLI's board list; could not reach ${url} to check (`);
      expect(e.message).toEndWith(`); the built-in list is from ${BUILT_ON}`);
      expect(e.hints).toEqual(['run `velxio-cli boards` for the supported kinds', 'or upgrade the CLI']);
    } finally {
      rmTmp(dir);
    }
  });

  test('an answer that is not a version 1 board table counts as no answer', async () => {
    for (const [opts, reason] of [
      [{ status: 500, body: '{"detail":"boom"}' }, 'it answered 500'],
      [{ body: '<html>' }, ''],
      [{ body: JSON.stringify({ version: 2, boards: [FUTURE_ROW] }) }, 'its answer is not a version 1 board table'],
    ] as const) {
      const dir = futureBoardProject();
      const srv = liveServer({ 'future-board': {} }, opts);
      try {
        const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => srv.url }));
        expect(e.code).toBe('unknown_board_type');
        expect(e.message).toContain(`could not reach ${srv.url} to check (${reason}`);
      } finally {
        srv.stop();
        rmTmp(dir);
        forgetLiveBoards();
      }
    }
  });

  test('the request is bounded: a server that never answers falls back after the timeout', async () => {
    expect(LIVE_TIMEOUT_MS).toBe(5000);
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const dir = futureBoardProject();
    try {
      const t0 = Date.now();
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => `http://127.0.0.1:${silent.port}`, timeoutMs: 300 }));
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(e.code).toBe('unknown_board_type');
      expect(e.message).toContain('to check (no answer within 0.3 s)');
      // Headers on time and then a body that never ends: bounded too.
      const stalled = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"version":1,')) })) });
      try {
        const t1 = Date.now();
        const e2 = await rejected(prepareRunAsking(dir, FLAGS, { server: () => `http://127.0.0.1:${stalled.port}`, timeoutMs: 300 }));
        expect(Date.now() - t1).toBeLessThan(3000);
        expect(e2.message).toContain('to check (no answer within 0.3 s)');
      } finally {
        stalled.stop(true);
      }
    } finally {
      silent.stop(true);
      rmTmp(dir);
    }
  });

  test('a board the built-in list accepts never asks, even when the server would say planned', async () => {
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.hex"\n', 'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'uno', type: 'wokwi-arduino-uno' }], connections: [] }), 'fw.hex': sampleHex() });
    const srv = liveServer({ 'arduino-uno': { status: 'planned', supported_in: 'never' } });
    try {
      const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
      expect(prepared.request.create.boards).toEqual([{ id: 'uno', kind: 'arduino-uno' }]);
      expect(srv.httpRequests).toEqual([]);
      // Nor does the overlay take a row away from a board the snapshot runs.
      expect(overlayLive([{ ...SNAPSHOT_TABLE.boardByKind('arduino-uno')!, status: 'planned' }]).table.boardByKind('arduino-uno')?.status).toBe('ready');
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('offline never asks; one request per server per process', async () => {
    const dir = futureBoardProject();
    const srv = liveServer({ 'future-board': {} });
    try {
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => srv.url, offline: true }));
      expect(e.code).toBe('unknown_board_type');
      expect(e.message).not.toContain('could not reach');
      expect(srv.httpRequests).toEqual([]);
      await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
      await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
      expect((await fetchLiveBoards(srv.url)).ok).toBe(true);
      expect(srv.httpRequests.length).toBe(1);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('a stale snapshot: the server row replaces the "server decides" warning; a kind neither lists keeps it, with a word', async () => {
    setSystemTime(new Date(Date.parse(snapshot.generated_at) + 31 * 86_400_000));
    const dir = futureBoardProject();
    const ready = liveServer({ 'future-board': {} });
    const none = liveServer({});
    const dead = liveServer({});
    const deadUrl = dead.url;
    dead.stop();
    try {
      expect(prepareRun(dir, FLAGS).warnings.map((w) => w.code)).toEqual(['unknown_board_type', 'unknown_board_firmware']);
      const sent = await prepareRunAsking(dir, FLAGS, { server: () => ready.url });
      expect(sent.warnings).toEqual([]);
      expect(sent.request.create.firmware[0]?.format).toBe('hex');
      const unlisted = await prepareRunAsking(dir, FLAGS, { server: () => none.url });
      expect(unlisted.warnings.map((w) => w.code)).toEqual(['unknown_board_type', 'unknown_board_firmware']);
      expect(unlisted.warnings[0]!.message).toEndWith(`the server decides; ${none.url} does not list it either`);
      const unreachable = await prepareRunAsking(dir, FLAGS, { server: () => deadUrl });
      expect(unreachable.warnings[0]!.message).toContain(`the server decides; could not reach ${deadUrl} to check`);
    } finally {
      ready.stop();
      none.stop();
      rmTmp(dir);
    }
  });

  test('a fresh snapshot and a kind the server does not list either: refused, and it says so', async () => {
    const dir = futureBoardProject();
    const srv = liveServer({});
    try {
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => srv.url }));
      expect(e.code).toBe('unknown_board_type');
      expect(e.message).toEndWith(`is not in this CLI's board list; ${srv.url} does not list it either`);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('a new kind on an engine this build does not know runs on the chip its row publishes (C5)', async () => {
    const dir = tmpProject({
      'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.bin"\n',
      'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'c', type: 'board-velxio-future-c3' }], connections: [] }),
      'fw.bin': buildMergedImage(5, 0x0),
      's3.bin': buildMergedImage(9, 0x0),
    });
    const srv = liveServer({ 'future-c3': { family: 'esp32', engine: 'esp32c3js-next', formats: ['esp-merged'], target: 'esp32c3' } });
    try {
      const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
      expect(prepared.request.create.firmware).toEqual([{ board_id: 'c', blob: 'fw-c', format: 'esp-merged' }]);
      forgetLiveBoards();
      const e = await rejected(prepareRunAsking(dir, { ...FLAGS, firmware: 's3.bin' }, { server: () => srv.url }));
      expect(e.message).toContain('built for esp32s3, but the board is esp32c3');
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });
});

describe('a ready row whose ESP32 chip this build does not know (C4 with C5)', () => {
  test('the server row that names the chip is used; without the server, the refusal says so', async () => {
    // A built-in list where esp32-c3 runs on an engine this build cannot map.
    const rows = snapshot.boards.map((b) => (b.kind === 'esp32-c3' ? { ...b, engine: 'esp32c3js-next' } : b));
    const base = boardTable(rows, snapshot.unsupported_wokwi_types, () => false);
    const dir = tmpProject({
      'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.bin"\n',
      'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'c3', type: 'board-esp32-c3-devkitm-1' }], connections: [] }),
      'fw.bin': buildMergedImage(5, 0x0),
    });
    const srv = liveServer({ 'esp32-c3': { engine: 'esp32c3js-next', target: 'esp32c3' } });
    const dead = liveServer({});
    const deadUrl = dead.url;
    dead.stop();
    try {
      expect(thrown(() => prepareRun(dir, FLAGS, base)).code).toBe('unknown_esp_target');
      const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url, base });
      expect(prepared.request.create.firmware).toEqual([{ board_id: 'c3', blob: 'fw-c3', format: 'esp-merged' }]);
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => deadUrl, base }));
      expect(e.code).toBe('unknown_esp_target');
      expect(e.message).toContain(`whose ESP32 chip this CLI build does not know; could not reach ${deadUrl} to check`);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });
});

describe('run and lint use the gate', () => {
  test('run sends a kind the snapshot calls planned once the server says ready', async () => {
    const dir = fireBeetleProject();
    const srv = liveServer(
      { 'dfrobot-firebeetle2-esp32e': { status: 'ready', supported_in: null } },
      {
        ws: (ws, msg, _state, send) => {
          if (msg.t === 'hello') send(WELCOME);
          else if (msg.t === 'run.create') send({ t: 'run.accepted', run_id: 'r_live000000001', budget_ms: 30000, reserved_ms: 30000, queue_position: 0, run_url: '/account/ci#r_live000000001' });
          else if (msg.t === 'blobs.done') {
            send({ t: 'run.end', status: 'passed', reason: 'steps_done', exit_code: 0, sim_ms: 10, wall_ms: 20, billed_ms: 1000, minutes_used_month_ms: 1000, minutes_cap_ms: 120_000_000, run_url: '/account/ci#r_live000000001' });
            ws.close(1000, 'done');
          }
        },
      },
    );
    const out = capture();
    try {
      const code = await runCommand(dir, { token: TOKEN, server: srv.url, timeout: 30000, timeoutExitCode: 42 }, { out, stdinIsTTY: false, env: {} });
      expect(out.err()).not.toContain('error');
      expect(code).toBe(0);
      const create = srv.state.received.find((m) => m.t === 'run.create') as { boards: unknown; firmware: Array<{ format: string }> };
      expect(create.boards).toEqual([{ id: 'fb', kind: 'dfrobot-firebeetle2-esp32e' }]);
      expect(create.firmware[0]?.format).toBe('esp-merged');
      expect(srv.httpRequests.map((r) => r.path)).toEqual([CAPABILITIES_PATH]);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('lint: the server row passes, --offline keeps the built-in refusal and asks nothing', async () => {
    const dir = fireBeetleProject();
    const srv = liveServer({ 'dfrobot-firebeetle2-esp32e': { status: 'ready', supported_in: null } });
    try {
      const online = capture();
      expect(await lintCommand(dir, { server: srv.url }, online, {})).toBe(0);
      expect(online.out()).toContain(`ok   board dfrobot-firebeetle2-esp32e ready on ${srv.url}`);
      const offline = capture();
      expect(await lintCommand(dir, { server: srv.url, offline: true }, offline, {})).toBe(2);
      expect(offline.err()).toContain('error (board_not_supported_in_ci)');
      expect(srv.httpRequests.length).toBe(1);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('lint with an unusable --server still gives the board refusal, with the reason', async () => {
    const dir = fireBeetleProject();
    try {
      const out = capture();
      expect(await lintCommand(dir, { server: 'http://example.invalid' }, out, {})).toBe(2);
      expect(out.err()).toContain('error (board_not_supported_in_ci)');
      expect(out.err()).toContain('could not reach the server to check (refusing plain http:// for example.invalid; use https://)');
    } finally {
      rmTmp(dir);
    }
  });
});

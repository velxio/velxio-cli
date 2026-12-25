import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PLANNED, PLANNED_BOOTLOADER_AT, PLANNED_CHIP_ID } from './helpers/plannedBoard.ts';
import { boardTable, snapshot, SNAPSHOT_TABLE, type BoardCapability } from '../src/capabilities/index.ts';
import { CAPABILITIES_PATH, fetchLiveBoards, forgetLiveBoards, LIVE_TIMEOUT_MS, overlayLive } from '../src/capabilities/live.ts';
import { prepareRun, type RunFlags } from '../src/client/request.ts';
import { prepareRunAsking } from '../src/commands/boardGate.ts';
import { runCommand } from '../src/commands/run.ts';
import { lintCommand } from '../src/commands/lint.ts';
import { initCommand } from '../src/commands/init.ts';
import { VERSION } from '../src/version.ts';
import { userAgent } from '../src/client/http.ts';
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

/** A kind the snapshot calls planned (waiting on launch), with a correct image for its chip. */
function fireBeetleProject(vlx = false): string {
  const kind = PLANNED.kind;
  const circuit: Record<string, string> = vlx
    ? { 'circuit.vlx': JSON.stringify({ format: 'velxio-project', version: 1, boards: [{ id: 'fb', boardKind: kind }], activeBoardId: 'fb', fileGroups: {}, components: [], wires: [] }) }
    : { 'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'fb', type: `board-velxio-${kind}` }], connections: [] }) };
  return tmpProject({
    'velxio.toml': `[velxio]\nversion = 1\nfirmware = "fw.bin"\n${vlx ? 'project = "circuit.vlx"\n' : ''}`,
    ...circuit,
    'fw.bin': buildMergedImage(PLANNED_CHIP_ID, PLANNED_BOOTLOADER_AT),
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
  const userAgents: Array<string | null> = [];
  const srv = fakeServer(opts.ws ?? (() => {}), {
    http: (req, url) => {
      userAgents.push(req.headers.get('user-agent'));
      return url.pathname === CAPABILITIES_PATH ? new Response(opts.body ?? JSON.stringify(doc), { status: opts.status ?? 200, headers: { 'content-type': 'application/json' } }) : new Response('nope', { status: 404 });
    },
  });
  return Object.assign(srv, { userAgents });
}

const DAY_MS = 86_400_000;
/** The clock the day after the bundled list was made: it is fresh, whatever today's date. */
const FRESH = new Date(Date.parse(snapshot.generated_at) + DAY_MS);
/** ... and 31 days after: it is stale (unknown kinds are a warning). */
const STALE = new Date(Date.parse(snapshot.generated_at) + 31 * DAY_MS);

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

// Every test runs with a fresh built-in list unless it moves the clock itself:
// by the wall clock the list goes stale 30 days after it was made, and a
// weekly refresh with no board change does not move generated_at.
beforeEach(() => {
  setSystemTime(FRESH);
});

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
      // The CLI says who is calling, not "Bun/x.y.z".
      expect(srv.userAgents).toEqual([userAgent(VERSION)]);
      expect(srv.userAgents[0]).toMatch(/^velxio-cli\/\S+ \(\S+; \S+; (cli|action)\)$/);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('a kind the snapshot calls planned is sent when the server says ready, for a diagram and a .vlx', async () => {
    for (const vlx of [false, true]) {
      const dir = fireBeetleProject(vlx);
      const srv = liveServer({ [PLANNED.kind]: { status: 'ready', supported_in: null } });
      try {
        expect(thrown(() => prepareRun(dir, FLAGS)).code).toBe('board_not_supported_in_ci');
        const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
        expect(prepared.request.create.boards).toEqual([{ id: 'fb', kind: PLANNED.kind }]);
        expect(prepared.request.create.firmware).toEqual([{ board_id: 'fb', blob: 'fw-fb', format: 'esp-merged' }]);
        expect(prepared.warnings.map((w) => w.code)).toEqual(PLANNED.warnings);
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
    const srv = liveServer({ [PLANNED.kind]: { label: 'FireBeetle 2 (server label)', supported_in: 'its proof run in CI' } });
    try {
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => srv.url }));
      expect(e.code).toBe('board_not_supported_in_ci');
      expect(e.message).toEndWith(`is not available in Velxio CI yet: it is planned for its proof run in CI; checked with ${srv.url}`);
      expect(e.hints[0]).toBe(`${PLANNED.kind} (FireBeetle 2 (server label)): it is planned for its proof run in CI`);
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
      // performance.now(): Date is held still by setSystemTime.
      const t0 = performance.now();
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => `http://127.0.0.1:${silent.port}`, timeoutMs: 300 }));
      expect(performance.now() - t0).toBeLessThan(3000);
      expect(e.code).toBe('unknown_board_type');
      expect(e.message).toContain('to check (no answer within 0.3 s)');
      // Headers on time and then a body that never ends: bounded too.
      const stalled = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"version":1,')) })) });
      try {
        const t1 = performance.now();
        const e2 = await rejected(prepareRunAsking(dir, FLAGS, { server: () => `http://127.0.0.1:${stalled.port}`, timeoutMs: 300 }));
        expect(performance.now() - t1).toBeLessThan(3000);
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
    setSystemTime(STALE);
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
    const rows = snapshot.boards.map((b) => (b.kind === 'esp32-c3' ? { ...b, engine: 'esp32c3js-next', target: undefined } : b));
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
      { [PLANNED.kind]: { status: 'ready', supported_in: null } },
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
      expect(create.boards).toEqual([{ id: 'fb', kind: PLANNED.kind }]);
      expect(create.firmware[0]?.format).toBe('esp-merged');
      expect(srv.httpRequests.map((r) => r.path)).toEqual([CAPABILITIES_PATH]);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('lint: the server row passes, --offline keeps the built-in refusal and asks nothing', async () => {
    const dir = fireBeetleProject();
    const srv = liveServer({ [PLANNED.kind]: { status: 'ready', supported_in: null } });
    try {
      const online = capture();
      expect(await lintCommand(dir, { server: srv.url }, online, {})).toBe(0);
      expect(online.out()).toContain(`ok   board ${PLANNED.kind} ready on ${srv.url}`);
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

describe('a stale built-in list and a server row on an ESP32 chip this build does not know (C4 with C5)', () => {
  /** A kind no list of this build has, on an engine name no map of this build knows, with no published target. */
  function futureEspProject(): string {
    return tmpProject({
      'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.bin"\n',
      'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'e', type: 'board-velxio-future-esp' }], connections: [] }),
      'fw.bin': buildMergedImage(0, 0x1000),
    });
  }
  const FUTURE_ESP: Partial<BoardCapability> = { label: 'Future ESP', family: 'esp32', engine: 'esp32js-v2', formats: ['esp-merged'] };

  test('stale: sent as the built-in list alone sends it (chip read from the image), never refused for the chip', async () => {
    setSystemTime(STALE);
    const dir = futureEspProject();
    const srv = liveServer({ 'future-esp': FUTURE_ESP });
    try {
      const alone = prepareRun(dir, FLAGS);
      expect(alone.request.create.firmware).toEqual([{ board_id: 'e', blob: 'fw-e', format: 'esp-merged' }]);
      const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
      expect(prepared.request.create.boards).toEqual([{ id: 'e', kind: 'future-esp' }]);
      expect(prepared.request.create.firmware).toEqual(alone.request.create.firmware);
      expect(prepared.warnings.map((w) => w.code)).toEqual(['unknown_board_type', 'unknown_board_firmware']);
      expect(prepared.warnings[0]!.message).toEndWith(`the server decides; ${srv.url} lists it, on an ESP32 chip this CLI build cannot check firmware for`);
      expect(srv.httpRequests.length).toBe(1);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('fresh: still refused, as the built-in list alone refuses it, and it says the server was asked', async () => {
    const dir = futureEspProject();
    const srv = liveServer({ 'future-esp': FUTURE_ESP });
    try {
      expect(thrown(() => prepareRun(dir, FLAGS)).code).toBe('unknown_board_type');
      const e = await rejected(prepareRunAsking(dir, FLAGS, { server: () => srv.url }));
      expect(e.code).toBe('unknown_esp_target');
      expect(e.message).toEndWith(`whose ESP32 chip this CLI build does not know; checked with ${srv.url}`);
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });
});

describe('a Wokwi board type the built-in list calls unsupported, once a server row lists it (C4)', () => {
  test('board-pi-pico-2: refused offline; sent as the kind whose server row lists the type', async () => {
    expect(snapshot.unsupported_wokwi_types['board-pi-pico-2']).toBe('xiao-rp2350');
    const cases: Array<[Record<string, Partial<BoardCapability>>, string]> = [
      // An existing kind the server maps the type to: the built-in row is kept.
      [{ 'xiao-rp2350': { wokwi_types: ['board-pi-pico-2'] } }, 'xiao-rp2350'],
      // A new kind: the server's row is used.
      [{ 'pi-pico-2': { label: 'Raspberry Pi Pico 2', family: 'rp2350', engine: 'rp2350js', formats: ['bin'], wokwi_types: ['board-pi-pico-2'] } }, 'pi-pico-2'],
    ];
    for (const [changes, kind] of cases) {
      const dir = tmpProject({
        'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.bin"\n',
        'diagram.json': JSON.stringify({ version: 1, parts: [{ id: 'p', type: 'board-pi-pico-2' }], connections: [] }),
        'fw.bin': new Uint8Array(4096).fill(0x5a),
      });
      const srv = liveServer(changes);
      try {
        const offline = await rejected(prepareRunAsking(dir, FLAGS, { server: () => srv.url, offline: true }));
        expect(offline.code).toBe('board_not_supported_in_ci');
        expect(offline.message).toContain('has no Velxio simulation');
        const prepared = await prepareRunAsking(dir, FLAGS, { server: () => srv.url });
        expect(prepared.request.create.boards).toEqual([{ id: 'p', kind }]);
        expect(prepared.request.create.firmware).toEqual([{ board_id: 'p', blob: 'fw-p', format: 'bin' }]);
      } finally {
        srv.stop();
        rmTmp(dir);
        forgetLiveBoards();
      }
    }
  });
});

describe('init writes a part type that lint and run read as the board (C4)', () => {
  test('a kind only the server has, with a Wokwi type this build does not know: board-velxio-<kind>, and the project lints', async () => {
    const kind = 'xiao-future';
    const srv = liveServer({ [kind]: { label: 'XIAO Future', family: 'esp32', engine: 'esp32c3js', formats: ['esp-merged'], wokwi_types: ['board-xiao-future'] } });
    const dir = tmpProject({});
    try {
      const init = capture();
      expect(await initCommand(dir, { board: kind, server: srv.url }, init, {})).toBe(0);
      const diagram = JSON.parse(fs.readFileSync(path.join(dir, 'diagram.json'), 'utf8')) as { parts: Array<{ type: string; id: string }> };
      expect(diagram.parts).toMatchObject([{ type: `board-velxio-${kind}`, id: kind }]);
      fs.mkdirSync(path.join(dir, 'build'));
      fs.writeFileSync(path.join(dir, 'build', 'firmware.merged.bin'), buildMergedImage(5, 0x0));
      const lint = capture();
      expect(await lintCommand(dir, { server: srv.url }, lint, {})).toBe(0);
      expect(lint.err()).toBe('');
      expect(lint.out()).toContain(`ok   board ${kind} ready on ${srv.url}`);
      expect(lint.out()).toContain('-> esp-merged');
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });

  test('a kind the built-in list knows by its Wokwi type keeps that type when the server says ready', async () => {
    const srv = liveServer({ 'esp32-p4-preview': { status: 'ready', supported_in: null } });
    const dir = tmpProject({});
    try {
      expect(await initCommand(dir, { board: 'esp32-p4-preview', server: srv.url }, capture(), {})).toBe(0);
      const diagram = JSON.parse(fs.readFileSync(path.join(dir, 'diagram.json'), 'utf8')) as { parts: Array<{ type: string }> };
      expect(diagram.parts[0]?.type).toBe('board-esp32-p4-preview');
    } finally {
      srv.stop();
      rmTmp(dir);
    }
  });
});

import { CliError } from '../errors.ts';
import { SNAPSHOT_TABLE, type BoardTable } from '../capabilities/index.ts';
import { fetchLiveBoards, LIVE_TIMEOUT_MS, overlayLive, readyOnServerNote, unreachableNote, type LiveBoards } from '../capabilities/live.ts';
import { prepareRun, type PreparedRun, type RunFlags } from '../client/request.ts';

/** What the built-in list says when it cannot take a board (wokwi.ts, vlx.ts, detect.ts). */
const BOARD_REFUSALS = new Set(['unknown_board_type', 'board_not_supported_in_ci', 'unknown_esp_target']);
/** ... and when it lets one through only because it is old (the server decides). */
const BOARD_WARNINGS = new Set(['unknown_board_type']);

export interface BoardGate {
  /** The server to ask; may throw (an invalid --server), which counts as unreachable. */
  server: () => string;
  /** `lint --offline`: never ask, the built-in list decides. */
  offline?: boolean;
  timeoutMs?: number;
  /** The built-in list (tests give their own). */
  base?: BoardTable;
}

export async function askServer(gate: BoardGate): Promise<LiveBoards> {
  let server: string;
  try {
    server = gate.server();
  } catch (err) {
    return { ok: false, server: 'the server', reason: (err as Error).message };
  }
  return fetchLiveBoards(server, gate.timeoutMs ?? LIVE_TIMEOUT_MS);
}

export function withNote(err: CliError, note: string): CliError {
  return new CliError(`${err.message}; ${note}`, { exitCode: err.exitCode, code: err.code, hints: err.hints });
}

/**
 * prepareRun against the built-in board list, and only when that list would
 * refuse or warn about a board, once more with the server's rows laid over it
 * (C4). A board the built-in list accepts never causes a request. When the
 * server cannot be asked, the first answer stands and says so.
 */
export async function prepareRunAsking(dirArg: string, flags: RunFlags, gate: BoardGate): Promise<PreparedRun> {
  const base = gate.base ?? SNAPSHOT_TABLE;
  let first: PreparedRun | null = null;
  let refusal: CliError | null = null;
  try {
    first = prepareRun(dirArg, flags, base);
  } catch (err) {
    if (!(err instanceof CliError) || !BOARD_REFUSALS.has(err.code)) throw err;
    refusal = err;
  }
  if (first && !first.warnings.some((w) => BOARD_WARNINGS.has(w.code))) return first;
  if (gate.offline) {
    if (refusal) throw refusal;
    return first!;
  }

  const live = await askServer(gate);
  if (!live.ok) {
    const note = unreachableNote(live);
    if (refusal) throw withNote(refusal, note);
    return { ...first!, warnings: first!.warnings.map((w) => (BOARD_WARNINGS.has(w.code) ? { ...w, message: `${w.message}; ${note}` } : w)) };
  }

  const overlay = overlayLive(live.rows, base);
  let prepared: PreparedRun;
  try {
    prepared = prepareRun(dirArg, flags, overlay.table);
  } catch (err) {
    // The built-in list is old and let the board through, its firmware
    // unconverted (the chip read from the image); the server's row names an
    // ESP32 chip this build cannot check. Refusing would block what worked
    // without asking: keep the first answer, the server decides.
    if (first && err instanceof CliError && err.code === 'unknown_esp_target') {
      const note = `${live.server} lists it, on an ESP32 chip this CLI build cannot check firmware for`;
      return { ...first, warnings: first.warnings.map((w) => (BOARD_WARNINGS.has(w.code) ? { ...w, message: `${w.message}; ${note}` } : w)) };
    }
    if (err instanceof CliError && err.code === 'unknown_board_type') throw withNote(err, `${live.server} does not list it either`);
    if (err instanceof CliError && BOARD_REFUSALS.has(err.code)) throw withNote(err, `checked with ${live.server}`);
    throw err;
  }
  const fromServer = [...new Set(prepared.request.create.boards.map((b) => b.kind))].filter((k) => overlay.fromServer.has(k));
  return {
    ...prepared,
    warnings: prepared.warnings.map((w) => (BOARD_WARNINGS.has(w.code) ? { ...w, message: `${w.message}; ${live.server} does not list it either` } : w)),
    checks: [...prepared.checks, ...fromServer.map((k) => readyOnServerNote(k, live.server))],
  };
}

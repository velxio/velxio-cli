import { VERSION } from '../version.ts';
import { userAgent } from '../client/http.ts';
import { acceptsLocally, boardTable, snapshot, SNAPSHOT_TABLE, type BoardCapability, type BoardTable, type WokwiBoardResolution } from './index.ts';

/**
 * The server's own board table, asked for only when the built-in list would
 * refuse or warn about a board of the circuit (or the kind `init` was given).
 * GET {server}/api/pro/ci/capabilities is public: no token is ever sent.
 */
export const CAPABILITIES_PATH = '/api/pro/ci/capabilities';

/** The whole answer must arrive within this, or the built-in list decides. */
export const LIVE_TIMEOUT_MS = 5_000;

export type LiveBoards = { ok: true; server: string; rows: BoardCapability[] } | { ok: false; server: string; reason: string };

/** One request per server per process. */
const asked = new Map<string, Promise<LiveBoards>>();

export function fetchLiveBoards(server: string, timeoutMs = LIVE_TIMEOUT_MS): Promise<LiveBoards> {
  let answer = asked.get(server);
  if (!answer) {
    answer = askServer(server, timeoutMs);
    asked.set(server, answer);
  }
  return answer;
}

/** Tests only: forget what each server answered. */
export function forgetLiveBoards(): void {
  asked.clear();
}

async function askServer(server: string, timeoutMs: number): Promise<LiveBoards> {
  const fail = (reason: string): LiveBoards => ({ ok: false, server, reason });
  try {
    const res = await fetch(`${server}${CAPABILITIES_PATH}`, {
      headers: { Accept: 'application/json', 'User-Agent': userAgent(VERSION), 'X-Velxio-Cli-Version': VERSION },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return fail(`it answered ${res.status}`);
    const doc = (await res.json()) as Record<string, unknown> | null;
    if (!doc || typeof doc !== 'object' || doc.version !== 1 || !Array.isArray(doc.boards)) return fail('its answer is not a version 1 board table');
    return { ok: true, server, rows: doc.boards.flatMap((row) => validRow(row)) };
  } catch (err) {
    const e = err as Error;
    return fail(e?.name === 'TimeoutError' ? `no answer within ${timeoutMs / 1000} s` : (e?.message ?? String(err)));
  }
}

/** A row with its kind and status, the rest defaulted; anything else is dropped. */
function validRow(row: unknown): BoardCapability[] {
  if (!row || typeof row !== 'object') return [];
  const r = row as Record<string, unknown>;
  if (typeof r.kind !== 'string' || !r.kind || typeof r.status !== 'string' || typeof r.family !== 'string') return [];
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return [
    {
      kind: r.kind,
      label: typeof r.label === 'string' ? r.label : r.kind,
      family: r.family as BoardCapability['family'],
      engine: typeof r.engine === 'string' ? r.engine : '',
      wokwi_types: strings(r.wokwi_types),
      formats: strings(r.formats) as BoardCapability['formats'],
      status: r.status,
      clock: r.clock === 'none' ? 'none' : 'sim',
      supported_in: typeof r.supported_in === 'string' ? r.supported_in : null,
      warnings: strings(r.warnings),
      ...(typeof r.target === 'string' ? { target: r.target } : {}),
    },
  ];
}

export interface LiveTable {
  table: BoardTable;
  /** Kinds whose row came from the server because the base could not take them. */
  fromServer: Set<string>;
}

/**
 * The server's rows laid over `base`, kind by kind, only where `base` would
 * refuse or warn (no row, not ready, no ESP32 chip it knows). A board the
 * built-in list accepts keeps its built-in row, whatever the server says:
 * asking never blocks what worked without asking. The staleness rule stays
 * the base's, so a kind neither side lists is treated exactly as today.
 */
export function overlayLive(rows: BoardCapability[], base: BoardTable = SNAPSHOT_TABLE): LiveTable {
  const live = boardTable(rows, {}, () => false);
  const fromServer = new Set<string>();
  for (const row of rows) {
    const mine = base.boardByKind(row.kind);
    if (!mine || !acceptsLocally(mine)) fromServer.add(row.kind);
  }
  const boardByKind = (kind: string) => (fromServer.has(kind) ? live.boardByKind(kind) : base.boardByKind(kind));
  const resolveWokwiType = (type: string): WokwiBoardResolution => {
    const mine = base.resolveWokwiType(type);
    if (mine.kind === 'board' && mine.capability && acceptsLocally(mine.capability)) return mine;
    const theirs = live.resolveWokwiType(type);
    if (theirs.kind === 'board' && theirs.capability) return { kind: 'board', boardKind: theirs.boardKind, capability: boardByKind(theirs.boardKind) };
    if (mine.kind === 'board') return { ...mine, capability: boardByKind(mine.boardKind) };
    return mine;
  };
  const kinds = new Set([...base.boards().map((b) => b.kind), ...rows.map((b) => b.kind)]);
  return {
    fromServer,
    table: {
      boardByKind,
      resolveWokwiType,
      isStale: (now) => base.isStale(now),
      boards: () => [...kinds].map((k) => boardByKind(k)!),
    },
  };
}

/** The sentence a refusal carries when the server could not be asked. */
export function unreachableNote(answer: { server: string; reason: string }): string {
  return `could not reach ${answer.server} to check (${answer.reason}); the built-in list is from ${snapshot.generated_at.slice(0, 10)}`;
}

/** The lint line for a board the server runs and the built-in list does not. */
export function readyOnServerNote(kind: string, server: string): string {
  return `board ${kind} ready on ${server} (newer than the built-in list of ${snapshot.generated_at.slice(0, 10)})`;
}

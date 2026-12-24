import snapshotJson from './snapshot.json';
import type { WireFormat } from '../protocol/messages.ts';

/** Firmware family: decides the conversion and the wire format. */
export type Family = 'avr' | 'rp2040' | 'rp2350' | 'xiao-arm' | 'esp32' | 'stm32';

/** Every ESP32 chip this build can check an image for (firmware/esp32.ts has the ids and offsets). */
export const ESP_TARGETS = ['esp32', 'esp32s2', 'esp32c3', 'esp32s3', 'esp32c6', 'esp32h2', 'esp32p4', 'esp32c5'] as const;

export type EspTarget = (typeof ESP_TARGETS)[number];

export function isEspTarget(t: unknown): t is EspTarget {
  return typeof t === 'string' && (ESP_TARGETS as readonly string[]).includes(t);
}

/** One row of GET /api/pro/ci/capabilities `boards[]`, as the server writes it. */
export interface BoardCapability {
  kind: string;
  label: string;
  family: Family;
  engine: string;
  wokwi_types: string[];
  formats: WireFormat[];
  /** `ready` runs in CI; anything else (`planned`) is refused with `supported_in`. */
  status: string;
  clock: 'sim' | 'none';
  supported_in: string | null;
  warnings: string[];
  /**
   * ESP32 chip target. The server may publish it per row (any string: a chip
   * newer than this build is possible); without it the engine decides.
   */
  target?: string | null;
}

/**
 * src/capabilities/snapshot.json: the server's capabilities document copied
 * verbatim by scripts/update-snapshot.ts, plus the CLI-only keys
 * `generated_at`, `source` and `parts` (catalogue part ids).
 */
export interface Snapshot {
  generated_at: string;
  source: string;
  version: number;
  boards: BoardCapability[];
  /** Wokwi board type -> the closest Velxio kind to suggest, or "". */
  unsupported_wokwi_types: Record<string, string>;
  steps: string[];
  limits: Record<string, number>;
  min_cli_version: string;
  parts: string[];
}

export const snapshot = snapshotJson as unknown as Snapshot;

/**
 * Server limits (PROTOCOL.md 4.2) from the snapshot, over the CLI's own lint
 * caps for files the server never sees as such (diagram, scenario, PNG).
 */
export const LIMITS = {
  max_firmware_bytes: 16 * 1024 * 1024,
  max_blob_total_bytes: 20 * 1024 * 1024,
  max_bundle_bytes: 2 * 1024 * 1024,
  max_steps: 200,
  max_screenshots: 20,
  max_text_bytes: 512,
  max_parts: 300,
  max_wires: 2000,
  max_diagram_bytes: 2 * 1024 * 1024,
  max_scenario_bytes: 256 * 1024,
  max_png_bytes: 2 * 1024 * 1024,
  ...snapshot.limits,
};

export const FAMILY_FORMAT: Partial<Record<Family, WireFormat>> = {
  avr: 'hex',
  rp2040: 'bin',
  rp2350: 'bin',
  'xiao-arm': 'hex',
  esp32: 'esp-merged',
  // An Intel HEX goes as it is (firmware/detect.ts).
  stm32: 'bin',
};

/** The in-browser ESP32 engines and the chip each one emulates. */
const ENGINE_TARGET: Record<string, EspTarget> = {
  esp32js: 'esp32',
  esp32s3js: 'esp32s3',
  esp32c3js: 'esp32c3',
  esp32c6js: 'esp32c6',
  esp32p4js: 'esp32p4',
  esp32c5js: 'esp32c5',
};

/** Wokwi's own prefix for a Velxio board the OSS exporter wrote. */
export const VELXIO_BOARD_TYPE_PREFIX = 'board-velxio-';

const PART_IDS = new Set(snapshot.parts);

export function isReady(board: BoardCapability): boolean {
  return board.status === 'ready';
}

/**
 * The chip a board's firmware must be built for: the row's own `target` when
 * the server publishes one, else the engine's. A published target this build
 * does not know gives undefined, never a guess from the engine.
 */
export function espTargetOf(board: BoardCapability): EspTarget | undefined {
  if (board.target !== undefined && board.target !== null) return isEspTarget(board.target) ? board.target : undefined;
  return ENGINE_TARGET[board.engine];
}

/** What this build can take for a board without asking anyone: ready, and an ESP32 chip it knows. */
export function acceptsLocally(board: BoardCapability): boolean {
  return isReady(board) && (board.family !== 'esp32' || espTargetOf(board) !== undefined);
}

export type WokwiBoardResolution =
  | { kind: 'board'; boardKind: string; capability: BoardCapability | undefined }
  | { kind: 'unsupported'; type: string; suggest: string }
  | { kind: 'part' };

/**
 * The board rows a check reads. `SNAPSHOT_TABLE` is the built-in list;
 * capabilities/live.ts lays the server's rows over it for the kinds the
 * built-in list cannot take. Lookups are synchronous so prepareRun stays so.
 */
export interface BoardTable {
  boardByKind(kind: string): BoardCapability | undefined;
  /**
   * What a Wokwi part type is to us: a board we know (possibly only through
   * the `board-velxio-` rule, in which case `capability` is undefined and the
   * server decides), a board we know we cannot run, or an ordinary part.
   */
  resolveWokwiType(type: string): WokwiBoardResolution;
  /** Unknown kinds are a warning, not an error, once this is true. */
  isStale(now?: number): boolean;
  boards(): BoardCapability[];
}

export function boardTable(boards: BoardCapability[], unsupported: Record<string, string>, isStale: (now?: number) => boolean): BoardTable {
  const byKind = new Map(boards.map((b) => [b.kind, b]));
  const byWokwiType = new Map<string, BoardCapability>();
  for (const b of boards) for (const t of b.wokwi_types) byWokwiType.set(t, b);
  return {
    boardByKind: (kind) => byKind.get(kind),
    resolveWokwiType(type) {
      const cap = byWokwiType.get(type);
      if (cap) return { kind: 'board', boardKind: cap.kind, capability: cap };
      if (Object.hasOwn(unsupported, type)) return { kind: 'unsupported', type, suggest: unsupported[type] ?? '' };
      if (type.startsWith(VELXIO_BOARD_TYPE_PREFIX)) {
        const boardKind = type.slice(VELXIO_BOARD_TYPE_PREFIX.length);
        return { kind: 'board', boardKind, capability: byKind.get(boardKind) };
      }
      return { kind: 'part' };
    },
    isStale,
    boards: () => boards,
  };
}

export const SNAPSHOT_TABLE: BoardTable = boardTable(snapshot.boards, snapshot.unsupported_wokwi_types, (now) => isSnapshotStale(now));

export function boardByKind(kind: string): BoardCapability | undefined {
  return SNAPSHOT_TABLE.boardByKind(kind);
}

export function readyBoards(table: BoardTable = SNAPSHOT_TABLE): BoardCapability[] {
  return table.boards().filter(isReady);
}

/** `SNAPSHOT_TABLE.resolveWokwiType`: see BoardTable. */
export function resolveWokwiType(type: string): WokwiBoardResolution {
  return SNAPSHOT_TABLE.resolveWokwiType(type);
}

/**
 * How a board that CI does not run yet describes what it is waiting for.
 *
 * `supported_in` is a phase name for the boards whose engine is not wired up
 * yet, and the literal `launch` for the ones the simulator already runs but
 * that are still behind Velxio's launch control -- a product decision, not a
 * missing engine, and worth saying in those words.
 */
export function waitingFor(board: BoardCapability): string {
  if (board.supported_in === 'launch') return 'it is waiting on its public launch';
  return `it is planned for ${board.supported_in ?? 'a later phase'}`;
}

/**
 * Hints for a board CI cannot run. A suggested kind is only offered as
 * something to switch to when it is ready; a planned one is named with its
 * phase, and a kind this snapshot does not list is not suggested at all.
 */
export function notRunnableHints(board: BoardCapability | null, suggest = '', table: BoardTable = SNAPSHOT_TABLE): string[] {
  const hints: string[] = [];
  if (board) hints.push(`${board.kind} (${board.label}): ${waitingFor(board)}`);
  if (suggest) {
    const s = table.boardByKind(suggest);
    if (s && isReady(s)) hints.push(`the closest Velxio board that runs today is ${s.kind}: use ${s.wokwi_types[0] ?? VELXIO_BOARD_TYPE_PREFIX + s.kind}`);
    else if (s) hints.push(`the closest Velxio board, ${s.kind}: ${waitingFor(s)}`);
  }
  hints.push('`velxio-cli boards` lists the boards CI runs today');
  return hints;
}

/** The metadata id the OSS importer derives from a Wokwi part type. */
export function wokwiTypeToMetadataId(type: string): string {
  if (type === 'wokwi-breadboard-half') return 'breadboard';
  if (type.startsWith('wokwi-')) return type.slice(6);
  if (type.startsWith('board-')) return type.slice(6);
  return type;
}

export function isKnownPartType(type: string): boolean {
  if (type.startsWith('chip-')) return true;
  return PART_IDS.has(wokwiTypeToMetadataId(type));
}

/** Days since the snapshot was generated; unknown kinds are only a warning past 30. */
export function snapshotAgeDays(now = Date.now()): number {
  const t = Date.parse(snapshot.generated_at);
  if (Number.isNaN(t)) return Infinity;
  return (now - t) / 86_400_000;
}

export const SNAPSHOT_STALE_DAYS = 30;

export function isSnapshotStale(now = Date.now()): boolean {
  return snapshotAgeDays(now) > SNAPSHOT_STALE_DAYS;
}

export function wireFormatFor(family: Family): WireFormat | undefined {
  return FAMILY_FORMAT[family];
}

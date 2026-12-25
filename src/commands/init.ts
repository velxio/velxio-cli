import fs from 'node:fs';
import path from 'node:path';
import { CliError, EXIT } from '../errors.ts';
import { boardByKind, isReady, notRunnableHints, readyBoards, SNAPSHOT_TABLE, VELXIO_BOARD_TYPE_PREFIX, type BoardCapability, type BoardTable } from '../capabilities/index.ts';
import { overlayLive, unreachableNote } from '../capabilities/live.ts';
import { resolveServer } from '../credentials.ts';
import { findBuildProject } from '../firmware/builds.ts';
import type { Output } from '../ui/types.ts';
import { makeRenderer, reportError, type CommonOptions } from './common.ts';
import { askServer, withNote } from './boardGate.ts';

export interface InitOptions extends CommonOptions {
  board?: string;
  force?: boolean;
}

const PART_ID: Record<string, string> = {
  'arduino-uno': 'uno',
  'arduino-nano': 'nano',
  'arduino-mega': 'mega',
  attiny85: 'tiny',
  'raspberry-pi-pico': 'pico',
  'pi-pico-w': 'pico',
};

const FIRMWARE_HINT: Record<string, string> = {
  avr: 'build/firmware.hex',
  rp2040: 'build/firmware.uf2',
  rp2350: 'build/firmware.uf2',
  'xiao-arm': 'build/firmware.hex',
  esp32: 'build/firmware.merged.bin',
};

/** The kinds a mistyped one most likely means: `esp32c3`, `uno`, `pico`. */
export function nearKinds(kind: string, table: BoardTable): string[] {
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = plain(kind);
  if (want.length < 3) return [];
  const kinds = readyBoards(table).map((b) => b.kind);
  const same = kinds.filter((k) => plain(k) === want);
  return same.length ? same : kinds.filter((k) => plain(k).includes(want)).slice(0, 5);
}

/** The row `init` writes a project for, or the refusal `table` gives. */
function runnableBoard(kind: string, table: BoardTable): BoardCapability {
  const board = table.boardByKind(kind);
  if (!board) {
    const near = nearKinds(kind, table);
    throw new CliError(`unknown board kind "${kind}"`, { exitCode: EXIT.CONFIG, hints: [
      ...(near.length ? [`did you mean ${near.join(' or ')}?`] : []),
      `kinds CI runs today: ${readyBoards(table).map((b) => b.kind).join(', ')}`,
    ] });
  }
  if (!isReady(board)) {
    throw new CliError(`board kind "${kind}" is not available in Velxio CI yet`, { exitCode: EXIT.CONFIG, code: 'board_not_supported_in_ci', hints: notRunnableHints(board, '', table) });
  }
  return board;
}

/**
 * The part type `init` writes for the board. A row only the server has may
 * name a Wokwi type this build does not know as a board: lint and run would
 * read that part as an ordinary one and refuse with "no board part found",
 * without asking the server. Such a row gets the `board-velxio-<kind>`
 * spelling instead, which every server resolves and this build reads as a
 * board (and so asks about).
 */
function partTypeFor(kind: string, board: BoardCapability, fromServer: boolean): string {
  const velxio = `${VELXIO_BOARD_TYPE_PREFIX}${kind}`;
  if (!fromServer) return board.wokwi_types[0] ?? velxio;
  const known = board.wokwi_types.find((t) => {
    const res = SNAPSHOT_TABLE.resolveWokwiType(t);
    return res.kind === 'board' && res.boardKind === kind;
  });
  return known ?? velxio;
}

/**
 * Write a minimal velxio.toml + diagram.json with one board. A kind the
 * built-in list does not run is looked up in the server's public board table
 * first (C4), so a board that became ready after this build can be started.
 */
export async function initCommand(dirArg: string, opts: InitOptions, out: Output, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const r = makeRenderer(opts, out);
  try {
    const kind = opts.board ?? findBuildProject(path.resolve(dirArg), null)?.kind ?? 'arduino-uno';
    let board = boardByKind(kind);
    let fromServer = false;
    if (!board || !isReady(board)) {
      const live = await askServer({ server: () => resolveServer(opts.server, env) });
      if (live.ok) {
        const overlay = overlayLive(live.rows);
        const table = overlay.table;
        try {
          board = runnableBoard(kind, table);
          fromServer = overlay.fromServer.has(kind);
        } catch (err) {
          if (!(err instanceof CliError)) throw err;
          throw withNote(err, table.boardByKind(kind) ? `checked with ${live.server}` : `${live.server} does not list it either`);
        }
      } else {
        try {
          board = runnableBoard(kind, SNAPSHOT_TABLE);
        } catch (err) {
          throw err instanceof CliError ? withNote(err, unreachableNote(live)) : err;
        }
      }
    }
    const dir = path.resolve(dirArg);
    fs.mkdirSync(dir, { recursive: true });
    const tomlPath = path.join(dir, 'velxio.toml');
    const diagramPath = path.join(dir, 'diagram.json');
    for (const p of [tomlPath, diagramPath]) {
      if (fs.existsSync(p) && !opts.force) throw new CliError(`${path.relative(process.cwd(), p) || p} already exists (use --force to overwrite)`, { exitCode: EXIT.CONFIG });
    }
    const type = partTypeFor(kind, board, fromServer);
    const id = PART_ID[kind] ?? (type.startsWith(VELXIO_BOARD_TYPE_PREFIX) ? kind : kind.split('-')[0]!);
    const diagram = {
      version: 1,
      author: '',
      editor: 'velxio',
      parts: [{ type, id, top: 0, left: 0, attrs: {} }],
      connections: [],
    };
    const build = findBuildProject(dir, board.family);
    const firmware = build?.value ?? FIRMWARE_HINT[board.family] ?? 'build/firmware.bin';
    const toml = [
      '[velxio]',
      'version = 1',
      `board = "${kind}"`,
      build?.key === 'flasher_args'
        ? `flasher_args = "${firmware}"   # ESP-IDF: names the bootloader, the partition table and the app`
        : `firmware = "${firmware}"   # .hex | .elf | .uf2 | .bin | merged ESP32 image, relative to this file`,
      'diagram = "diagram.json"',
      '# scenario = "test.yaml"',
      '',
    ].join('\n');
    fs.writeFileSync(tomlPath, toml);
    fs.writeFileSync(diagramPath, JSON.stringify(diagram, null, 2) + '\n');
    if (r.json) r.info('', { t: 'init', dir, files: ['velxio.toml', 'diagram.json'], board: kind });
    else {
      r.info(`wrote ${path.relative(process.cwd(), tomlPath) || tomlPath} and ${path.relative(process.cwd(), diagramPath) || diagramPath} (${kind})`);
      const how = build ? `${build.tool} project: build it with \`${build.command}\` (it writes ${firmware})` : `build your firmware to ${firmware}`;
      r.info(`next: ${how}, then run \`velxio-cli --expect-text READY ${dirArg}\``);
    }
    return EXIT.PASS;
  } catch (err) {
    return reportError(err, r);
  }
}

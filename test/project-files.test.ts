import { describe, expect, test } from 'bun:test';
import { prepareRun, type RunFlags } from '../src/client/request.ts';
import { lintCommand } from '../src/commands/lint.ts';
import { runCommand } from '../src/commands/run.ts';
import type { Output } from '../src/ui/types.ts';
import { sampleHex } from './helpers/binaries.ts';
import { rmTmp, tmpProject, UNO_DIAGRAM } from './helpers/tmp.ts';
import { thrown } from './helpers/thrown.ts';
import { windowsBytes } from './helpers/windows.ts';

/**
 * The project files as `lint` and `run` read them (C9, C10). Both commands
 * call prepareRun before anything touches the network: a refusal here is an
 * exit 2 at lint time and before the queue at run time.
 */

const LINT: RunFlags = { timeout: 30000, interactive: false, allowUnsupported: false, source: 'cli', requireFirmware: false };
const RUN: RunFlags = { ...LINT, requireFirmware: true };
const TOKEN = 'vlxci_' + '0123456789abcdef0123456789abcdef01234567';

function capture(): Output & { stderrText: () => string } {
  let err = '';
  return {
    stdout() {},
    stderr(t) {
      err += t;
    },
    stderrText: () => err,
  };
}

/** lint and run on the same directory: both exit codes and both stderrs. */
async function lintAndRun(dir: string): Promise<{ lint: number; run: number; lintErr: string; runErr: string }> {
  const l = capture();
  const r = capture();
  // await: lint turns async once it may ask the server about a board (C4).
  const lint = await lintCommand(dir, {}, l);
  // Port 9 on localhost: nothing listens, and a refusal never gets that far.
  const run = await runCommand(dir, { token: TOKEN, server: 'http://127.0.0.1:9', timeout: 30000, timeoutExitCode: 42 }, { out: r, stdinIsTTY: false, env: {} });
  return { lint, run, lintErr: l.stderrText(), runErr: r.stderrText() };
}

const TWO_BOARD_DIAGRAM = JSON.stringify({
  version: 1,
  parts: [
    { type: 'wokwi-arduino-uno', id: 'uno' },
    { type: 'board-esp32-s3-devkitc-1', id: 'esp' },
    { type: 'wokwi-led', id: 'led1' },
  ],
  connections: [['uno:13', 'led1:A', 'green', []], ['esp:TX', 'uno:0', 'blue', []]],
});

const UNO_BOARD = { id: 'uno', boardKind: 'arduino-uno', x: 0, y: 0, activeFileGroupId: 'g1' };
const ESP_BOARD = { id: 'esp', boardKind: 'esp32-s3', x: 300, y: 0, activeFileGroupId: 'g2' };

function vlx(boards: Array<typeof UNO_BOARD>): string {
  return JSON.stringify({ format: 'velxio-project', version: 1, boards, fileGroups: { g1: [], g2: [] }, components: [], wires: [], activeBoardId: 'uno' });
}

describe('project files saved by Windows tools reach the run request', () => {
  test('velxio.toml, diagram.json and the scenario in UTF-16 or with a BOM', () => {
    const dir = tmpProject({
      'velxio.toml': windowsBytes('[velxio]\nversion = 1\nfirmware = "fw.hex"\nscenario = "test.yaml"\n', 'utf16be'),
      'diagram.json': windowsBytes(UNO_DIAGRAM, 'utf16le'),
      'test.yaml': windowsBytes('name: blink\nsteps:\n  - wait-serial: "ready"\n', 'utf16le'),
      'fw.hex': sampleHex(),
    });
    const vlxDir = tmpProject({ 'circuit.vlx': windowsBytes(vlx([UNO_BOARD]), 'utf16le'), 'fw.hex': sampleHex() });
    try {
      const p = prepareRun(dir, RUN);
      expect(p.boardKind).toBe('arduino-uno');
      expect(p.request.create.plan).toEqual([{ kind: 'wait-serial', text: 'ready' }]);
      expect(p.request.create.firmware).toEqual([{ board_id: 'uno', blob: 'fw-uno', format: 'hex' }]);
      expect(prepareRun(vlxDir, { ...RUN, firmware: 'fw.hex' }).boardKind).toBe('arduino-uno');
    } finally {
      rmTmp(dir);
      rmTmp(vlxDir);
    }
  });

  test('lint names a backslash path instead of "firmware not found"', async () => {
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "build\\firmware.hex"\n', 'diagram.json': UNO_DIAGRAM });
    try {
      const out = await lintAndRun(dir);
      expect(out.lint).toBe(2);
      expect(out.run).toBe(2);
      for (const err of [out.lintErr, out.runErr]) {
        expect(err).toContain('error: velxio.toml: [velxio] firmware = "build\\firmware.hex": inside double quotes a backslash starts an escape');
        expect(err).toContain('  hint: use forward slashes or single quotes: firmware = "build/firmware.hex" or firmware = \'build\\firmware.hex\'');
        expect(err).not.toContain('not found');
      }
    } finally {
      rmTmp(dir);
    }
  });

  test('a broken path a flag overrides is a warning, and lint passes as it did on 0.2.3', async () => {
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "build\\firmware.hex"\n', 'diagram.json': UNO_DIAGRAM, 'fw.hex': sampleHex() });
    try {
      const p = prepareRun(dir, { ...RUN, firmware: 'fw.hex' });
      expect(p.request.create.firmware).toEqual([{ board_id: 'uno', blob: 'fw-uno', format: 'hex' }]);
      expect(p.warnings.map((w) => w.code)).toEqual(['path_escape']);
      const out = capture();
      expect(await lintCommand(dir, { firmware: 'fw.hex' }, out)).toBe(0);
      expect(out.stderrText()).toContain('velxio.toml: [velxio] firmware = "build\\firmware.hex" is not used this time (--firmware comes first)');
    } finally {
      rmTmp(dir);
    }
  });
});

describe('two boards: refuse what cannot run, say what is left out', () => {
  test('a .vlx with two boards is refused at lint and at run: it needs velxio-cli 0.3.0', async () => {
    const dir = tmpProject({ 'circuit.vlx': vlx([UNO_BOARD, ESP_BOARD]), 'fw.hex': sampleHex() });
    try {
      // It used to lint clean with a multi_board warning and end load_failed,
      // exit 5, after the queue.
      expect(thrown(() => prepareRun(dir, LINT)).code).toBe('multi_board');
      const out = await lintAndRun(dir);
      expect(out.lint).toBe(2);
      expect(out.run).toBe(2);
      for (const err of [out.lintErr, out.runErr]) {
        expect(err).toContain('error (multi_board): circuit.vlx has 2 boards (uno arduino-uno, esp esp32-s3)');
        expect(err).toContain('need velxio-cli 0.3.0 and a [firmware] table');
      }
    } finally {
      rmTmp(dir);
    }
  });

  test('board = naming the second board of a Wokwi diagram is refused at lint and at run', async () => {
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\nboard = "esp32-s3"\nfirmware = "fw.hex"\n', 'diagram.json': TWO_BOARD_DIAGRAM, 'fw.hex': sampleHex() });
    try {
      const out = await lintAndRun(dir);
      expect(out.lint).toBe(2);
      expect(out.run).toBe(2);
      for (const err of [out.lintErr, out.runErr]) {
        expect(err).toContain('error (multi_board): velxio.toml says board = "esp32-s3"');
        expect(err).toContain('only the first board of a Wokwi diagram is simulated, and that is "uno" (arduino-uno)');
      }
    } finally {
      rmTmp(dir);
    }
  });

  test('a Wokwi diagram with two boards runs its first, and the warning says what is left out', () => {
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.hex"\n', 'diagram.json': TWO_BOARD_DIAGRAM, 'fw.hex': sampleHex() });
    try {
      const p = prepareRun(dir, RUN);
      expect(p.request.create.primary_board_id).toBe('uno');
      expect(p.request.create.firmware).toEqual([{ board_id: 'uno', blob: 'fw-uno', format: 'hex' }]);
      expect(p.warnings.filter((w) => w.code === 'multi_board')).toEqual([
        { code: 'multi_board', message: 'diagram.json: only the first board of a Wokwi diagram is simulated, "uno" (arduino-uno); "esp" (esp32-s3) is left out, and so are its wires' },
      ]);
    } finally {
      rmTmp(dir);
    }
  });

  test('a [firmware] table is refused at lint and at run: it needs velxio-cli 0.3.0', async () => {
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\n[firmware]\nuno = "fw.hex"\n', 'diagram.json': UNO_DIAGRAM, 'fw.hex': sampleHex() });
    try {
      const out = await lintAndRun(dir);
      expect(out.lint).toBe(2);
      expect(out.run).toBe(2);
      for (const err of [out.lintErr, out.runErr]) {
        expect(err).toContain('error (feature_unsupported): velxio.toml: the [firmware] table (one firmware per board) needs velxio-cli 0.3.0');
      }
    } finally {
      rmTmp(dir);
    }
  });
});

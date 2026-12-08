import { describe, expect, test } from 'bun:test';
import { prepareRun, type RunFlags } from '../src/client/request.ts';
import { lintCommand } from '../src/commands/lint.ts';
import { runCommand } from '../src/commands/run.ts';
import type { Output } from '../src/ui/types.ts';
import { sampleHex } from './helpers/binaries.ts';
import { rmTmp, tmpProject, UNO_DIAGRAM } from './helpers/tmp.ts';
import { windowsBytes } from './helpers/windows.ts';

/**
 * The project files as `lint` and `run` read them. Both commands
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
  const lint = lintCommand(dir, {}, l);
  // Port 9 on localhost: nothing listens, and a refusal never gets that far.
  const run = await runCommand(dir, { token: TOKEN, server: 'http://127.0.0.1:9', timeout: 30000, timeoutExitCode: 42 }, { out: r, stdinIsTTY: false, env: {} });
  return { lint, run, lintErr: l.stderrText(), runErr: r.stderrText() };
}

const UNO_BOARD = { id: 'uno', boardKind: 'arduino-uno', x: 0, y: 0, activeFileGroupId: 'g1' };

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
    const vlxDir = tmpProject({ 'circuit.vlx': windowsBytes(vlx([UNO_BOARD]), 'utf8-bom'), 'fw.hex': sampleHex() });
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
});

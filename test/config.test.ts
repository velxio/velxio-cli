import { describe, expect, test } from 'bun:test';
import { parseVelxioToml } from '../src/config/velxioToml.ts';
import { parseWokwiToml } from '../src/config/wokwiToml.ts';
import { resolveProject, type ResolveFlags } from '../src/config/resolve.ts';
import { CliError } from '../src/errors.ts';
import { rmTmp, tmpProject, UNO_DIAGRAM } from './helpers/tmp.ts';
import { thrown } from './helpers/thrown.ts';
import { WINDOWS_ENCODINGS, windowsBytes } from './helpers/windows.ts';

describe('velxio.toml', () => {
  test('parses the documented keys', () => {
    const { config, warnings } = parseVelxioToml(`
[velxio]
version = 1
board = "esp32-s3"
firmware = "build/app.bin"
diagram = "diagram.json"
scenario = "test.yaml"
language = "arduino"
[[chip]]
name = "inverter"
source = "chips/inverter.chip.c"
`);
    expect(config.board).toBe('esp32-s3');
    expect(config.firmware).toBe('build/app.bin');
    expect(config.chips).toEqual([{ name: 'inverter', source: 'chips/inverter.chip.c', binary: undefined }]);
    expect(warnings).toEqual([]);
  });

  test('requires version = 1 and the [velxio] table', () => {
    expect(() => parseVelxioToml('[velxio]\nversion = 2\n')).toThrow(/version must be 1/);
    expect(() => parseVelxioToml('[wokwi]\nversion = 1\n')).toThrow(/missing \[velxio\]/);
    expect(() => parseVelxioToml('not toml = = =')).toThrow(CliError);
  });

  test('firmware and flasher_args are exclusive; unknown keys warn', () => {
    expect(() => parseVelxioToml('[velxio]\nversion = 1\nfirmware = "a"\nflasher_args = "b"\n')).toThrow(/mutually exclusive/);
    const { warnings } = parseVelxioToml('[velxio]\nversion = 1\nbogus = "x"\n');
    expect(warnings[0]?.code).toBe('unknown_key');
  });
});

describe('wokwi.toml', () => {
  test('parses firmware, elf, ports, net.forward and chips', () => {
    const c = parseWokwiToml(`
[wokwi]
version = 1
firmware = "build/firmware.bin"
elf = "build/firmware.elf"
gdbServerPort = 3333
rfc2217ServerPort = 4000
vcdFile = "trace.vcd"
[[net.forward]]
from = "localhost:8080"
to = "target:80"
[[chip]]
name = "inverter"
binary = "chips/inverter.chip.wasm"
`);
    expect(c.firmware).toBe('build/firmware.bin');
    expect(c.elf).toBe('build/firmware.elf');
    expect(c.gdbServerPort).toBe(3333);
    expect(c.netForward).toEqual([{ from: 'localhost:8080', to: 'target:80' }]);
    expect(c.chips[0]?.binary).toBe('chips/inverter.chip.wasm');
  });

  test('rejects a missing table or wrong version', () => {
    expect(() => parseWokwiToml('[velxio]\nversion = 1\n')).toThrow(/missing \[wokwi\]/);
    expect(() => parseWokwiToml('[wokwi]\nversion = 0\n')).toThrow(/version must be 1/);
  });
});

describe('resolveProject precedence', () => {
  test('velxio.toml wins over wokwi.toml; paths relative to the toml', () => {
    const dir = tmpProject({
      'velxio.toml': '[velxio]\nversion = 1\nboard = "arduino-uno"\nfirmware = "out/a.hex"\nscenario = "t.yaml"\n',
      'wokwi.toml': '[wokwi]\nversion = 1\nfirmware = "b.bin"\n',
      'diagram.json': UNO_DIAGRAM,
    });
    try {
      const p = resolveProject(dir);
      expect(p.configKind).toBe('velxio');
      expect(p.board).toBe('arduino-uno');
      expect(p.firmware?.path).toBe(`${dir}/out/a.hex`);
      expect(p.firmware?.origin).toBe('[velxio] firmware');
      expect(p.scenario).toBe(`${dir}/t.yaml`);
      expect(p.circuit).toEqual({ kind: 'diagram', path: `${dir}/diagram.json` });
    } finally {
      rmTmp(dir);
    }
  });

  test('wokwi.toml: firmware over elf, ignored features warn, wasm chips fail', () => {
    const dir = tmpProject({
      'wokwi.toml': '[wokwi]\nversion = 1\nfirmware = "f.bin"\nelf = "f.elf"\ngdbServerPort = 1\nvcdFile = "x.vcd"\n[[net.forward]]\nfrom = "a"\nto = "b"\n',
      'diagram.json': UNO_DIAGRAM,
    });
    try {
      const p = resolveProject(dir);
      expect(p.configKind).toBe('wokwi');
      expect(p.firmware?.origin).toBe('[wokwi] firmware');
      expect(p.warnings.map((w) => w.code)).toEqual(['feature_ignored', 'feature_ignored', 'feature_ignored']);
      expect(p.warnings.map((w) => w.message).join('\n')).toContain('[[net.forward]]');
    } finally {
      rmTmp(dir);
    }
    const dir2 = tmpProject({
      'wokwi.toml': '[wokwi]\nversion = 1\nelf = "f.elf"\n[[chip]]\nname = "inv"\nbinary = "inv.chip.wasm"\n',
      'diagram.json': UNO_DIAGRAM,
    });
    try {
      const wasm = thrown(() => resolveProject(dir2));
      expect(wasm.message).toMatch(/\.wasm/);
      expect(wasm.hints[0]).toContain('inv.chip.c');
    } finally {
      rmTmp(dir2);
    }
  });

  test('wokwi.toml elf is used when firmware is absent', () => {
    const dir = tmpProject({ 'wokwi.toml': '[wokwi]\nversion = 1\nelf = "f.elf"\n', 'diagram.json': UNO_DIAGRAM });
    try {
      const p = resolveProject(dir);
      expect(p.firmware).toEqual({ path: `${dir}/f.elf`, role: 'elf', origin: '[wokwi] elf' });
    } finally {
      rmTmp(dir);
    }
  });

  test('flags beat the toml: --firmware > --elf > toml; --project-file > diagram', () => {
    const dir = tmpProject({
      'velxio.toml': '[velxio]\nversion = 1\nfirmware = "toml.hex"\ndiagram = "d.json"\n',
      'd.json': UNO_DIAGRAM,
      'c.vlx': '{}',
    });
    try {
      const p = resolveProject(dir, { firmware: 'flag.hex', elf: 'flag.elf', projectFile: 'c.vlx' });
      expect(p.firmware?.path).toBe(`${dir}/flag.hex`);
      expect(p.circuit).toEqual({ kind: 'vlx', path: `${dir}/c.vlx` });
      const q = resolveProject(dir, { elf: 'flag.elf' });
      expect(q.firmware?.role).toBe('elf');
    } finally {
      rmTmp(dir);
    }
  });

  test('a single .vlx is the config; two are an error; none is exit 2', () => {
    const one = tmpProject({ 'a.vlx': '{}' });
    const two = tmpProject({ 'a.vlx': '{}', 'b.vlx': '{}' });
    const none = tmpProject({ 'readme.txt': 'x' });
    try {
      const p = resolveProject(one);
      expect(p.configKind).toBe('vlx');
      expect(p.circuit).toEqual({ kind: 'vlx', path: `${one}/a.vlx` });
      expect(p.firmware).toBeNull();
      expect(() => resolveProject(two)).toThrow(/several \.vlx/);
      const e = thrown(() => resolveProject(none));
      expect(e.exitCode).toBe(2);
      expect(e.message).toMatch(/no config found/);
    } finally {
      rmTmp(one);
      rmTmp(two);
      rmTmp(none);
    }
  });

  test('phase-3/4 features are refused, never dropped in silence', () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ 'velxio.toml': '[velxio]\nversion = 1\nlanguage = "micropython"\n' }, /MicroPython projects arrive in Velxio CI in phase 4/],
      [{ 'velxio.toml': '[velxio]\nversion = 1\n[[chip]]\nname = "inv"\nsource = "inv.chip.c"\n' }, /custom chips arrive in Velxio CI in phase 3/],
      [{ 'wokwi.toml': '[wokwi]\nversion = 1\n[[chip]]\nname = "inv"\nbinary = "inv.chip.bin"\n' }, /custom chips arrive in Velxio CI in phase 3/],
    ];
    for (const [files, message] of cases) {
      const dir = tmpProject({ ...files, 'diagram.json': UNO_DIAGRAM });
      try {
        const e = thrown(() => resolveProject(dir));
        expect(e.code).toBe('feature_unsupported');
        expect(e.exitCode).toBe(2);
        expect(e.message).toMatch(message);
      } finally {
        rmTmp(dir);
      }
    }
  });

  test('missing diagram.json is exit 2', () => {
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\n' });
    try {
      expect(() => resolveProject(dir)).toThrow(/circuit file not found/);
    } finally {
      rmTmp(dir);
    }
  });
});

describe('files saved by Windows tools', () => {
  test('a velxio.toml or wokwi.toml with a UTF-8 BOM, or in UTF-16 LE or BE, parses', () => {
    // A BOM used to be "only letter, numbers, dashes and underscores are
    // allowed in keys", with the invisible character under the caret.
    for (const enc of WINDOWS_ENCODINGS) {
      const dir = tmpProject({
        'velxio.toml': windowsBytes('# é\n[velxio]\nversion = 1\nboard = "arduino-uno"\nfirmware = "build/a.hex"\n', enc),
        'diagram.json': UNO_DIAGRAM,
      });
      const wdir = tmpProject({ 'wokwi.toml': windowsBytes('[wokwi]\nversion = 1\nfirmware = "build/b.bin"\n', enc), 'diagram.json': UNO_DIAGRAM });
      try {
        const p = resolveProject(dir);
        expect(p.board).toBe('arduino-uno');
        expect(p.firmware?.path).toBe(`${dir}/build/a.hex`);
        expect(p.warnings).toEqual([]);
        expect(resolveProject(wdir).firmware?.path).toBe(`${wdir}/build/b.bin`);
      } finally {
        rmTmp(dir);
        rmTmp(wdir);
      }
    }
  });

  test('a backslash path in double quotes is refused with the fix, never read as a control character', () => {
    // "build\firmware.hex" parses to a form feed: lint used to look for
    // <dir>/build<FF>irmware.hex and answer "firmware not found".
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "build\\firmware.hex"\n', 'diagram.json': UNO_DIAGRAM });
    try {
      const e = thrown(() => resolveProject(dir));
      expect(e.exitCode).toBe(2);
      expect(e.message).toBe('velxio.toml: [velxio] firmware = "build\\firmware.hex": inside double quotes a backslash starts an escape, so \\f is read as a control character, not as part of the path');
      expect(e.hints).toEqual(['use forward slashes or single quotes: firmware = "build/firmware.hex" or firmware = \'build\\firmware.hex\'']);
    } finally {
      rmTmp(dir);
    }
    // Every key that holds a path, when this run uses it, and wokwi.toml
    // too; two escapes are both named. A broken diagram or project is named
    // before "circuit file not found".
    const refused = (files: Record<string, string>) => {
      const d = tmpProject({ 'diagram.json': UNO_DIAGRAM, ...files });
      try {
        return thrown(() => resolveProject(d));
      } finally {
        rmTmp(d);
      }
    };
    const two = refused({ 'velxio.toml': '[velxio]\nversion = 1\nscenario = "D:\\build\\test.yaml"\n' });
    expect(two.message).toContain('so \\b and \\t are read as control characters');
    expect(two.hints[0]).toContain('scenario = "D:/build/test.yaml" or scenario = \'D:\\build\\test.yaml\'');
    for (const key of ['flasher_args', 'elf', 'diagram', 'project']) {
      const e = refused({ 'velxio.toml': `[velxio]\nversion = 1\n${key} = "out\\new.bin"\n` });
      expect(e.message).toStartWith(`velxio.toml: [velxio] ${key} = "out\\new.bin": inside double quotes`);
      expect(e.hints[0]).toContain('use forward slashes or single quotes');
    }
    expect(refused({ 'wokwi.toml': '[wokwi]\nversion = 1\nfirmware = "build\\release\\fw.bin"\n' }).message).toContain('so \\r and \\f are read as control characters');
    expect(refused({ 'wokwi.toml': '[wokwi]\nversion = 1\nelf = "build\\fw.elf"\n' }).hints[0]).toContain("elf = 'build\\fw.elf'");
  });

  test('a broken path this run does not use is a warning, not a refusal: 0.2.3 ran the project', () => {
    // The GitHub Action passes --firmware or --elf from its inputs, over
    // whatever velxio.toml says; an elf next to a firmware is never read.
    const cases: Array<{ files: Record<string, string>; flags?: ResolveFlags; key: string; winner: string }> = [
      { files: { 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "fw.hex"\nelf = "build\\fw.elf"\n' }, key: 'elf', winner: '[velxio] firmware' },
      { files: { 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "build\\firmware.hex"\n' }, flags: { firmware: 'build/firmware.hex' }, key: 'firmware', winner: '--firmware' },
      { files: { 'velxio.toml': '[velxio]\nversion = 1\nflasher_args = "build\\flasher_args.json"\n' }, flags: { elf: 'a.elf' }, key: 'flasher_args', winner: '--elf' },
      { files: { 'velxio.toml': '[velxio]\nversion = 1\nproject = "circuit.vlx"\ndiagram = "out\\new.json"\n', 'circuit.vlx': '{}' }, key: 'diagram', winner: '[velxio] project' },
      { files: { 'velxio.toml': '[velxio]\nversion = 1\ndiagram = "out\\new.json"\n' }, flags: { diagramFile: 'diagram.json' }, key: 'diagram', winner: '--diagram-file' },
      { files: { 'velxio.toml': '[velxio]\nversion = 1\nproject = "out\\new.vlx"\n', 'circuit.vlx': '{}' }, flags: { projectFile: 'circuit.vlx' }, key: 'project', winner: '--project-file' },
      { files: { 'velxio.toml': '[velxio]\nversion = 1\nscenario = "tests\\blink.yaml"\n' }, flags: { scenario: 'blink.yaml' }, key: 'scenario', winner: '--scenario' },
      { files: { 'wokwi.toml': '[wokwi]\nversion = 1\nfirmware = "fw.bin"\nelf = "build\\fw.elf"\n' }, key: 'elf', winner: '[wokwi] firmware' },
    ];
    for (const c of cases) {
      const dir = tmpProject({ 'diagram.json': UNO_DIAGRAM, ...c.files });
      try {
        const p = resolveProject(dir, c.flags);
        const table = c.files['wokwi.toml'] ? 'wokwi' : 'velxio';
        const file = `${table}.toml`;
        expect(p.warnings).toHaveLength(1);
        expect(p.warnings[0]!.code).toBe('path_escape');
        expect(p.warnings[0]!.message).toStartWith(`${file}: [${table}] ${c.key} = "`);
        expect(p.warnings[0]!.message).toContain(`is not used this time (${c.winner} comes first), but inside double quotes a backslash starts an escape`);
      } finally {
        rmTmp(dir);
      }
    }
    const dir = tmpProject({ 'diagram.json': UNO_DIAGRAM, ...cases[0]!.files });
    try {
      expect(resolveProject(dir).warnings[0]!.message).toBe(
        'velxio.toml: [velxio] elf = "build\\fw.elf" is not used this time ([velxio] firmware comes first), but inside double quotes a backslash starts an escape, so \\f is read as a control character; use forward slashes or single quotes: elf = "build/fw.elf" or elf = \'build\\fw.elf\'',
      );
    } finally {
      rmTmp(dir);
    }
  });

  test('a TOML error about an escape gets the same hint; single quotes and \\\\ keep working', () => {
    const e = thrown(() => parseVelxioToml('[velxio]\nversion = 1\nfirmware = "C:\\Users\\me\\fw.hex"\n'));
    expect(e.message).toContain('invalid non-hex character in unicode escape');
    expect(e.hints).toEqual(['use forward slashes or single quotes for paths ("build/firmware.hex" or \'build\\firmware.hex\'): inside double quotes a backslash starts an escape']);
    expect(thrown(() => parseWokwiToml('[wokwi]\nversion = 1\nfirmware = "build\\apps\\fw.bin"\n')).hints[0]).toContain('use forward slashes or single quotes');
    // A syntax error that is not about an escape gets no such hint.
    expect(thrown(() => parseVelxioToml('[velxio]\nversion = = 1\n')).hints).toEqual([]);
    const dir = tmpProject({
      'velxio.toml': "[velxio]\nversion = 1\nfirmware = 'build\\firmware.hex'\nelf = \"build\\\\firmware.elf\"\n",
      'diagram.json': UNO_DIAGRAM,
    });
    try {
      const p = resolveProject(dir);
      expect(p.firmware?.path).toBe(`${dir}/build/firmware.hex`);
      expect(parseVelxioToml("[velxio]\nversion = 1\nelf = \"build\\\\firmware.elf\"\n").config.elf).toBe('build\\firmware.elf');
    } finally {
      rmTmp(dir);
    }
  });
});

describe('top-level tables in velxio.toml', () => {
  test('a [firmware] table with no other firmware needs velxio-cli 0.3.0, never ignored', () => {
    // 0.3.0's one-firmware-per-board table. Ignored, it would run the
    // project with no firmware.
    for (const text of [
      '[velxio]\nversion = 1\n[firmware]\nuno = "build/uno.hex"\nesp = "build/esp.bin"\n',
      '[velxio]\nversion = 1\n[[firmware]]\nboard = "esp"\n',
      'firmware.uno = "build/uno.hex"\n[velxio]\nversion = 1\n',
    ]) {
      expect(parseVelxioToml(text)).toMatchObject({ firmwareTable: true, warnings: [] });
      const dir = tmpProject({ 'velxio.toml': text, 'diagram.json': UNO_DIAGRAM });
      try {
        const e = thrown(() => resolveProject(dir));
        expect(e.code).toBe('feature_unsupported');
        expect(e.exitCode).toBe(2);
        expect(e.message).toMatch(/^velxio\.toml: the \[firmware\] table \(one firmware per board\) needs velxio-cli 0\.3\.0; this is velxio-cli \d+\.\d+\.\d+/);
        expect(e.hints).toEqual(['for a single board, set firmware = "<file>" under [velxio] instead']);
      } finally {
        rmTmp(dir);
      }
    }
  });

  test('next to a firmware from [velxio] or a flag, a [firmware] table is named in a warning', () => {
    // 0.3.0 sends [velxio] firmware for the primary board too, so this run
    // is the one 0.3.0 would make for a single board.
    const dir = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\nfirmware = "build/a.hex"\n[[firmware]]\nboard = "esp"\n', 'diagram.json': UNO_DIAGRAM });
    const bare = tmpProject({ 'velxio.toml': '[velxio]\nversion = 1\n[firmware]\nuno = "build/uno.hex"\n', 'diagram.json': UNO_DIAGRAM });
    try {
      const p = resolveProject(dir);
      expect(p.firmware?.origin).toBe('[velxio] firmware');
      expect(p.warnings).toHaveLength(1);
      expect(p.warnings[0]!.code).toBe('feature_ignored');
      expect(p.warnings[0]!.message).toMatch(
        /^velxio\.toml: the \[firmware\] table \(one firmware per board\) needs velxio-cli 0\.3\.0; this is velxio-cli \S+, so it is ignored and the firmware comes from \[velxio\] firmware$/,
      );
      const flagged = resolveProject(bare, { firmware: 'fw.hex' });
      expect(flagged.firmware?.origin).toBe('--firmware');
      expect(flagged.warnings.map((w) => w.code)).toEqual(['feature_ignored']);
      expect(flagged.warnings[0]!.message).toEndWith('so it is ignored and the firmware comes from --firmware');
    } finally {
      rmTmp(dir);
      rmTmp(bare);
    }
  });

  test('any other table, or a key above [velxio], is named in a warning', () => {
    const { config, warnings } = parseVelxioToml('board = "esp32-s3"\n[velxio]\nversion = 1\n[simulation]\nspeed = 2\n[[extra]]\na = 1\n');
    expect(config.board).toBeUndefined();
    expect(warnings).toEqual([
      { code: 'unknown_key', message: 'velxio.toml: board comes before any [table] line, so it is not part of [velxio]; ignored' },
      { code: 'unknown_key', message: 'velxio.toml: [simulation] is not a table this CLI knows; ignored' },
      { code: 'unknown_key', message: 'velxio.toml: [extra] is not a table this CLI knows; ignored' },
    ]);
    // A top-level firmware that is not a table is not the 0.3.0 table.
    expect(parseVelxioToml('firmware = "a.hex"\n[velxio]\nversion = 1\n').warnings[0]?.message).toBe('velxio.toml: firmware comes before any [table] line, so it is not part of [velxio]; ignored');
  });
});

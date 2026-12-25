import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SNAPSHOT_TABLE } from '../src/capabilities/index.ts';
import { initCommand, nearKinds } from '../src/commands/init.ts';
import { resolveProject } from '../src/config/resolve.ts';
import { builtFirmware, findBuildProject } from '../src/firmware/builds.ts';
import { prepareRun } from '../src/client/request.ts';

let dir: string;
const write = (rel: string, text = 'x') => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const quiet = { stdout: () => {}, stderr: () => {} } as unknown as Parameters<typeof initCommand>[2];
const DEAD = 'http://127.0.0.1:1';

beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-cli-builds-')), 'blinky');
  fs.mkdirSync(dir);
});
afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

describe('init knows the project it is run in', () => {
  test('PlatformIO: the board and the file `pio run` writes for the default environment', async () => {
    write('platformio.ini', '; mine\n[platformio]\ndefault_envs = s3\n\n[env:uno]\nboard = uno\n\n[env:s3]\nboard = esp32-s3-devkitc-1 ; the desk one\n');
    expect(await initCommand(dir, { server: DEAD }, quiet, {})).toBe(0);
    const project = resolveProject(dir);
    expect(project.board).toBe('esp32-s3');
    expect(path.relative(dir, project.firmware!.path)).toBe(path.join('.pio', 'build', 's3', 'firmware.bin'));
  });

  test('PlatformIO: --board wins, and a board shared by every environment is read', () => {
    write('platformio.ini', '[env]\nboard = pico\n[env:a]\nframework = arduino\n');
    expect(findBuildProject(dir, 'rp2040')).toMatchObject({ value: '.pio/build/a/firmware.uf2', kind: 'raspberry-pi-pico' });
    write('platformio.ini', '[env:a]\nboard = some_new_board\n');
    expect(findBuildProject(dir, null)?.kind).toBeUndefined();
  });

  test('Arduino: the sketch named like its folder; another .ino is not one', () => {
    write('other.ino');
    expect(findBuildProject(dir, 'avr')).toBeNull();
    write('blinky.ino');
    expect(findBuildProject(dir, 'avr')?.value).toBe('build/blinky.ino.hex');
    expect(findBuildProject(dir, 'esp32')?.value).toBe('build/blinky.ino.bin');
  });

  test('ESP-IDF: flasher_args, and only for an ESP32', async () => {
    write('CMakeLists.txt', 'include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(app)\n');
    expect(findBuildProject(dir, 'avr')).toBeNull();
    expect(await initCommand(dir, { board: 'esp32-c3', server: DEAD }, quiet, {})).toBe(0);
    expect(resolveProject(dir).firmware).toMatchObject({ role: 'flasher_args', origin: '[velxio] flasher_args' });
  });
});

test('a mistyped kind names the one meant', () => {
  expect(nearKinds('esp32c3', SNAPSHOT_TABLE)).toEqual(['esp32-c3']);
  expect(nearKinds('uno', SNAPSHOT_TABLE)).toContain('arduino-uno');
  expect(nearKinds('zz', SNAPSHOT_TABLE)).toEqual([]);
});

test('a firmware that is not there: the error names what the build folders hold', () => {
  write('velxio.toml', '[velxio]\nversion = 1\nboard = "arduino-uno"\nfirmware = "build/firmware.hex"\n');
  write('diagram.json', '{"version":1,"parts":[{"id":"uno","type":"wokwi-arduino-uno"}],"connections":[]}');
  const hints = (): string[] => {
    try {
      prepareRun(dir, { timeout: 1000, interactive: false, allowUnsupported: false, source: 'cli', requireFirmware: true });
    } catch (err) {
      return (err as { hints: string[] }).hints;
    }
    throw new Error('it did not fail');
  };
  expect(hints()).toEqual(['build the firmware first, or name the file your build writes']);
  write('build/blinky.ino.hex');
  write('build/blinky.ino.with_bootloader.hex');
  write('.pio/build/uno/firmware.hex');
  expect(builtFirmware(dir).sort()).toEqual(['.pio/build/uno/firmware.hex', 'build/blinky.ino.hex']);
  expect(hints()[0]).toContain('build/blinky.ino.hex');
});

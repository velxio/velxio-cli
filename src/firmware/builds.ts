import fs from 'node:fs';
import path from 'node:path';
import type { Family } from '../capabilities/index.ts';

/** A build tool's project in a directory, and where that tool leaves the firmware. */
export interface BuildProject {
  tool: 'PlatformIO' | 'Arduino' | 'ESP-IDF';
  /** The velxio.toml key and value that name the firmware, relative to the directory. */
  key: 'firmware' | 'flasher_args';
  value: string;
  /** The command that builds it. */
  command: string;
  /** The Velxio kind of the board the project names, when it names one we know. */
  kind?: string;
}

/** PlatformIO `board` ids whose Velxio kind is not a guess. */
const PIO_BOARDS: Record<string, string> = {
  uno: 'arduino-uno',
  nanoatmega328: 'arduino-nano',
  nanoatmega328new: 'arduino-nano',
  megaatmega2560: 'arduino-mega',
  attiny85: 'attiny85',
  esp32dev: 'esp32',
  esp32doit_devkit_v1: 'esp32',
  'esp32doit-devkit-v1': 'esp32',
  esp32cam: 'esp32-cam',
  lolin32_lite: 'wemos-lolin32-lite',
  'esp32-s3-devkitc-1': 'esp32-s3',
  'esp32-c3-devkitm-1': 'esp32-c3',
  'esp32-c6-devkitc-1': 'esp32-c6',
  arduino_nano_esp32: 'arduino-nano-esp32',
  seeed_xiao_esp32s3: 'xiao-esp32-s3',
  seeed_xiao_esp32c3: 'xiao-esp32-c3',
  seeed_xiao_esp32c6: 'xiao-esp32c6',
  pico: 'raspberry-pi-pico',
  rpipico: 'raspberry-pi-pico',
  picow: 'pi-pico-w',
  rpipicow: 'pi-pico-w',
  bluepill_f103c8: 'stm32-bluepill',
  blackpill_f411ce: 'stm32-blackpill',
};

const ARDUINO_EXT: Record<Family, string> = { avr: 'hex', rp2040: 'uf2', rp2350: 'uf2', 'xiao-arm': 'hex', esp32: 'bin', stm32: 'bin' };
// PlatformIO writes firmware.elf on every platform; the .hex or .bin beside
// it depends on the platform, not only on the chip.
const PIO_EXT: Record<Family, string> = { avr: 'hex', rp2040: 'uf2', rp2350: 'uf2', 'xiao-arm': 'elf', esp32: 'bin', stm32: 'bin' };

function read(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** The environment `pio run` builds first, and its board. */
function pioEnv(ini: string): { env: string; board: string | null } | null {
  const sections = new Map<string, Map<string, string>>();
  let at: Map<string, string> | null = null;
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.replace(/\s[;#].*$/, '').trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      at = new Map();
      sections.set(head[1]!.trim(), at);
      continue;
    }
    const kv = /^([\w.]+)\s*=\s*(.*)$/.exec(line);
    if (kv && at) at.set(kv[1]!, kv[2]!.trim());
  }
  const envs = [...sections.keys()].filter((s) => s.startsWith('env:')).map((s) => s.slice(4));
  const chosen = sections.get('platformio')?.get('default_envs')?.split(/[\s,]+/)[0];
  const env = chosen && envs.includes(chosen) ? chosen : envs[0];
  if (!env) return null;
  return { env, board: sections.get(`env:${env}`)?.get('board') ?? sections.get('env')?.get('board') ?? null };
}

/** What builds this directory. `family` decides the extension; without it only the board is of use. */
export function findBuildProject(dir: string, family: Family | null): BuildProject | null {
  const ini = read(path.join(dir, 'platformio.ini'));
  const pio = ini === null ? null : pioEnv(ini);
  if (pio) {
    return {
      tool: 'PlatformIO',
      key: 'firmware',
      value: `.pio/build/${pio.env}/firmware.${family ? PIO_EXT[family] : 'elf'}`,
      command: 'pio run',
      kind: pio.board ? PIO_BOARDS[pio.board] : undefined,
    };
  }
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  // The sketch arduino-cli builds is the .ino named like its folder.
  const own = `${path.basename(path.resolve(dir))}.ino`;
  if (names.includes(own)) {
    return {
      tool: 'Arduino',
      key: 'firmware',
      value: `build/${own}.${family ? ARDUINO_EXT[family] : 'hex'}`,
      command: 'arduino-cli compile -b <fqbn> --output-dir build .',
    };
  }
  if ((family === 'esp32' || family === null) && /tools\/cmake\/project\.cmake/.test(read(path.join(dir, 'CMakeLists.txt')) ?? '')) {
    return { tool: 'ESP-IDF', key: 'flasher_args', value: 'build/flasher_args.json', command: 'idf.py build' };
  }
  return null;
}

const SKIP = /bootloader|partition|boot_app0|with_bootloader|\.merged\./i;

/**
 * Firmware the usual build folders of `dir` hold, newest first: what to
 * offer somebody whose velxio.toml names a file that is not there.
 */
export function builtFirmware(dir: string, max = 3): string[] {
  const found: Array<{ rel: string; at: number }> = [];
  const look = (rel: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const name = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (depth > 0) look(name, depth - 1);
      } else if (e.name === 'flasher_args.json' || (/\.(hex|uf2|bin)$/i.test(e.name) && !SKIP.test(e.name))) {
        try {
          found.push({ rel: name, at: fs.statSync(path.join(dir, name)).mtimeMs });
        } catch {
          // Gone between the listing and here.
        }
      }
    }
  };
  look('build', 1);
  look('.pio/build', 1);
  return found.sort((a, b) => b.at - a.at || a.rel.localeCompare(b.rel)).slice(0, max).map((f) => f.rel);
}

import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { boardByKind, type BoardCapability } from '../src/capabilities/index.ts';
import { prepareFirmware } from '../src/firmware/detect.ts';
import { EM_ARM, EM_AVR, stm32ElfToBin } from '../src/firmware/elf.ts';
import { buildElf32, buildElf32WithHeadersMapped, buildUf2, hexRecord } from './helpers/binaries.ts';
import { thrown } from './helpers/thrown.ts';
import { rmTmp, tmpProject } from './helpers/tmp.ts';

/** The row the server publishes once the board runs in CI; the built-in list may still call it planned. */
const BLUEPILL: BoardCapability = {
  ...boardByKind('stm32-bluepill')!,
  engine: 'stm32js',
  formats: ['bin', 'hex'],
  status: 'ready',
  clock: 'sim',
  supported_in: null,
  target: 'stm32f103c8',
};

const code = new Uint8Array([0x00, 0x50, 0x00, 0x20, 0x09, 0x00, 0x00, 0x08, 0xfe, 0xe7]);
const data = new Uint8Array([0x11, 0x22, 0x33, 0x44]);
const HEX = [hexRecord(4, 0, [0x08, 0x00]), hexRecord(0, 0, [...code]), hexRecord(1, 0, [])].join('\n') + '\n';

describe('STM32 firmware', () => {
  test('an ELF becomes what the flash holds from 0x08000000 on', () => {
    const elf = buildElf32(EM_ARM, [
      { paddr: 0x08000000, data: code },
      { paddr: 0x08000010, vaddr: 0x20000000, data }, // .data: loaded from the flash
      { paddr: 0x20000100, data: new Uint8Array([7]) }, // a section in RAM is not flashed
    ]);
    const { bin, skipped } = stm32ElfToBin(elf);
    expect(skipped).toBe(1);
    expect([...bin]).toEqual([...code, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...data]);
  });

  test('a program behind a bootloader keeps its place, for the server to say so', () => {
    const { bin } = stm32ElfToBin(buildElf32(EM_ARM, [{ paddr: 0x08002000, data: code }]));
    expect(bin.length).toBe(0x2000 + code.length);
    expect(bin[0]).toBe(0xff);
    expect([...bin.subarray(0x2000)]).toEqual([...code]);
  });

  test('the headers of the file, which a linker maps in front of such a program, are none of it', () => {
    const { bin } = stm32ElfToBin(buildElf32WithHeadersMapped(EM_ARM, { paddr: 0x08000800, data: code }));
    expect([...bin.subarray(0, 0x800)].every((byte) => byte === 0xff)).toBe(true);
    expect([...bin.subarray(0x800)]).toEqual([...code]);
  });

  test('an ELF for another machine, or with nothing in the flash, is refused', () => {
    expect(() => stm32ElfToBin(buildElf32(EM_AVR, [{ paddr: 0, data: code }]))).toThrow(/expected an ARM ELF, got AVR/);
    expect(() => stm32ElfToBin(buildElf32(EM_ARM, [{ paddr: 0x20000000, data: code }]))).toThrow(/no segments in flash \(0x08000000/);
    // A Pico's flash is at 0x10000000.
    expect(() => stm32ElfToBin(buildElf32(EM_ARM, [{ paddr: 0x10000000, data: code }]))).toThrow(/for another chip/);
  });

  test('takes .bin, .hex and .elf, each in the format the server knows, and no UF2', () => {
    const dir = tmpProject({
      'a.bin': code,
      'a.hex': HEX,
      'a.elf': buildElf32(EM_ARM, [{ paddr: 0x08000000, data: code }]),
      'a.uf2': buildUf2([{ addr: 0x08000000, data: new Uint8Array(8), family: 0x5ee21072 }]),
    });
    const ref = (file: string, role: 'firmware' | 'elf' = 'firmware') => ({ path: path.join(dir, file), role, origin: 't' });
    try {
      const bin = prepareFirmware(ref('a.bin'), BLUEPILL);
      expect([bin.format, [...bin.bytes], bin.warnings]).toEqual(['bin', [...code], []]);
      const hex = prepareFirmware(ref('a.hex'), BLUEPILL);
      expect([hex.format, new TextDecoder().decode(hex.bytes), hex.warnings]).toEqual(['hex', HEX, []]);
      const elf = prepareFirmware(ref('a.elf', 'elf'), BLUEPILL);
      expect([elf.format, [...elf.bytes], elf.warnings]).toEqual(['bin', [...code], []]);
      const uf2 = thrown(() => prepareFirmware(ref('a.uf2'), BLUEPILL));
      expect(uf2.code).toBe('firmware_format_mismatch');
      expect(uf2.message).toContain('STM32');
    } finally {
      rmTmp(dir);
    }
  });
});

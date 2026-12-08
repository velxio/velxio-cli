import fs from 'node:fs';
import { configError } from '../errors.ts';

/**
 * Every project file the CLI reads as text (velxio.toml, wokwi.toml,
 * diagram.json, the .vlx, the scenario) goes through here, because Windows
 * tools do not all write plain UTF-8: Notepad and Visual Studio can add a
 * UTF-8 byte order mark, and Windows PowerShell 5.1's `>` and `Out-File`
 * write UTF-16LE with one. A byte order mark picks the encoding and is
 * dropped; without one the file is UTF-8, as before.
 */
export function decodeProjectText(bytes: Uint8Array, file: string): string {
  let encoding: 'utf-8' | 'utf-16le' | 'utf-16be' = 'utf-8';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  const text = stripBom(new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes));
  // No text format the CLI reads allows a raw NUL, and UTF-16 written
  // without a byte order mark is full of them.
  if (text.includes('\u0000')) {
    throw configError(`${file}: holds NUL bytes, as UTF-16 without a byte order mark does`, ['save it as UTF-8']);
  }
  return text;
}

export function readProjectText(p: string, file: string = p): string {
  return decodeProjectText(new Uint8Array(fs.readFileSync(p)), file);
}

/** A parser handed text that still starts with U+FEFF would read it as content. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

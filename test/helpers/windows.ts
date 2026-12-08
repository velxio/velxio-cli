/** The bytes Windows tools write: a UTF-8 BOM (Notepad), or UTF-16 with its BOM (PowerShell 5.1's `>`). */
export function windowsBytes(text: string, encoding: 'utf8-bom' | 'utf16le' | 'utf16be'): Uint8Array {
  if (encoding === 'utf8-bom') return new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from(text, 'utf8')]);
  const le = Buffer.from(`\uFEFF${text}`, 'utf16le');
  return new Uint8Array(encoding === 'utf16le' ? le : Buffer.from(le).swap16());
}

export const WINDOWS_ENCODINGS = ['utf8-bom', 'utf16le', 'utf16be'] as const;

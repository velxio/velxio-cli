import { configError } from '../errors.ts';

/**
 * Windows paths written the Windows way break inside a TOML basic string:
 * `"build\firmware.hex"` holds a form feed (`\f`), `"D:\build"` a backspace,
 * and `"C:\Users\me"` is not TOML at all (`\U` wants eight hex digits). The
 * first two parse and used to reach the firmware lookup as a path with a
 * control character in it. Single quotes (literal strings) and forward
 * slashes both work, and so does `\\`.
 */

// C0 controls, DEL and C1 controls (TOML 1.1's `\x86`): never in a real path.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const LETTER: Record<string, string> = { '\b': 'b', '\t': 't', '\n': 'n', '\f': 'f', '\r': 'r', '\u001b': 'e' };

/** The escape that most likely produced `c`, without its backslash. */
function escapeLetter(c: string): string {
  return LETTER[c] ?? `x${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
}

const FIX = 'use forward slashes or single quotes';

/** Refuse a path value a double-quoted backslash turned into a control character. */
export function checkTomlPath(file: string, table: string, key: string, value: string): void {
  if (!CONTROL.test(value)) return;
  const written = value.replace(/[\u0000-\u001f\u007f-\u009f"\\]/g, (c) => (c === '"' || c === '\\' ? `\\${c}` : `\\${escapeLetter(c)}`));
  const forward = value.replace(/[\u0000-\u001f\u007f-\u009f\\]/g, (c) => (c === '\\' ? '/' : `/${escapeLetter(c)}`));
  const single = value.replace(CONTROLS, (c) => `\\${escapeLetter(c)}`);
  const escapes = [...new Set(value.match(CONTROLS)!.map((c) => `\\${escapeLetter(c)}`))];
  const read = escapes.length === 1 ? `${escapes[0]} is read as a control character` : `${escapes.join(' and ')} are read as control characters`;
  throw configError(`${file}: [${table}] ${key} = "${written}": inside double quotes a backslash starts an escape, so ${read}, not as part of the path`, [
    `${FIX}: ${key} = "${forward}" or ${key} = '${single}'`,
  ]);
}

/** Hints for a TOML syntax error; one about an escape is almost always a Windows path. */
export function tomlErrorHints(message: string): string[] {
  if (!/escape/i.test(message)) return [];
  return [`${FIX} for paths ("build/firmware.hex" or 'build\\firmware.hex'): inside double quotes a backslash starts an escape`];
}

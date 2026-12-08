import { configError, type Warning } from '../errors.ts';

/**
 * Windows paths written the Windows way break inside a TOML basic string:
 * `"build\firmware.hex"` holds a form feed (`\f`), `"D:\build"` a backspace,
 * and `"C:\Users\me"` is not TOML at all (`\U` wants eight hex digits). The
 * first two parse and used to reach the firmware lookup as a path with a
 * control character in it. Single quotes (literal strings) and forward
 * slashes both work, and so does `\\`.
 *
 * The check runs on the value a run uses (resolveProject): a key that a flag
 * or another key wins over is named in a warning, never refused, because
 * velxio-cli 0.2.3 ran such a project.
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

/** What a double-quoted backslash did to `value`, or null when it holds no control character. */
function pathProblem(key: string, value: string): { written: string; read: string; fix: string } | null {
  if (!CONTROL.test(value)) return null;
  const written = value.replace(/[\u0000-\u001f\u007f-\u009f"\\]/g, (c) => (c === '"' || c === '\\' ? `\\${c}` : `\\${escapeLetter(c)}`));
  const forward = value.replace(/[\u0000-\u001f\u007f-\u009f\\]/g, (c) => (c === '\\' ? '/' : `/${escapeLetter(c)}`));
  const single = value.replace(CONTROLS, (c) => `\\${escapeLetter(c)}`);
  const escapes = [...new Set(value.match(CONTROLS)!.map((c) => `\\${escapeLetter(c)}`))];
  const read = escapes.length === 1 ? `${escapes[0]} is read as a control character` : `${escapes.join(' and ')} are read as control characters`;
  return { written, read, fix: `${FIX}: ${key} = "${forward}" or ${key} = '${single}'` };
}

/** Refuse a path value, used by this run, that a double-quoted backslash turned into a control character. */
export function checkTomlPath(file: string, table: string, key: string, value: string): void {
  const p = pathProblem(key, value);
  if (!p) return;
  throw configError(`${file}: [${table}] ${key} = "${p.written}": inside double quotes a backslash starts an escape, so ${p.read}, not as part of the path`, [p.fix]);
}

/** The same problem in a path this run does not use (`winner` is what it uses instead): a warning. */
export function tomlPathWarning(file: string, table: string, key: string, value: string, winner: string): Warning | null {
  const p = pathProblem(key, value);
  if (!p) return null;
  return {
    code: 'path_escape',
    message: `${file}: [${table}] ${key} = "${p.written}" is not used this time (${winner} comes first), but inside double quotes a backslash starts an escape, so ${p.read}; ${p.fix}`,
  };
}

/** Hints for a TOML syntax error; one about an escape is almost always a Windows path. */
export function tomlErrorHints(message: string): string[] {
  if (!/escape/i.test(message)) return [];
  return [`${FIX} for paths ("build/firmware.hex" or 'build\\firmware.hex'): inside double quotes a backslash starts an escape`];
}

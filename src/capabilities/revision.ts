import { createHash } from 'node:crypto';

/**
 * Which board table a document describes, in a form the CLI and the server
 * compute the same way. Nothing in the binary reads this; the snapshot
 * tooling (scripts/update-snapshot.ts) and the release gate do.
 *
 * Canonical JSON: object keys sorted, no whitespace, and every character
 * outside printable ASCII written as \uXXXX with lower-case hex. That is,
 * byte for byte, what Python prints with
 *   json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
 * for the values these documents hold (strings, integers, booleans, null,
 * lists, objects with ASCII keys). One trap stays: Python writes a float
 * such as 1.0 as "1.0" where JavaScript writes "1", so a number in the
 * document must be an integer or a decimal with no trailing zero.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The keys the revision covers (plan item BD6). */
export const REVISION_KEYS = ['boards', 'formats', 'steps', 'limits'] as const;

/**
 * The table's `revision` as the plan defines it for the server (BD6): the
 * first 12 hex characters of the sha256 of the canonical JSON of `boards`,
 * `formats`, `steps` and `limits`. A key the document lacks counts as null.
 * test/vectors/capabilities-revision.json pins one value for both sides.
 */
export function revisionOf(doc: Record<string, unknown>): string {
  const picked: Record<string, unknown> = {};
  for (const key of REVISION_KEYS) picked[key] = doc[key] ?? null;
  return sha256Hex(canonicalJson(picked)).slice(0, 12);
}

/** Keys of the bundled snapshot that the server never writes, plus the derived `revision`. */
export const NOT_CONTENT_KEYS = ['generated_at', 'source', 'parts', 'revision'] as const;

/** Everything the server writes into the document, minus what is derived from it. */
export function contentOf(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (!(NOT_CONTENT_KEYS as readonly string[]).includes(key)) out[key] = value;
  }
  return out;
}

/**
 * The sha256 of the canonical JSON of contentOf(doc): every key the server
 * writes. Pinned by the shared vector (test/vectors/capabilities-revision.json)
 * for the server side; the release gate does NOT compare it (see tableHash).
 */
export function contentHash(doc: Record<string, unknown>): string {
  return sha256Hex(canonicalJson(contentOf(doc)));
}

/**
 * The keys the release gate and the weekly refresh compare: the ones the
 * revision covers plus `unsupported_wokwi_types`. That is the board table a
 * binary carries and reads offline (lint, init, boards --offline). Left out
 * on purpose: `min_cli_version` (the binary takes it from the welcome frame
 * and from whoami, never from the snapshot), `reject_exit_codes` (the binary
 * has its own table in src/protocol/exitCodes.ts), `protocol` and `version`
 * (checked elsewhere), and whatever the server adds later outside the table
 * (CS3's `cli` block). Raising the CLI floor on the server therefore does not
 * block a release, and does not open a snapshot pull request.
 */
export const TABLE_KEYS = [...REVISION_KEYS, 'unsupported_wokwi_types'] as const;

/**
 * The hash the release gate compares: the sha256 of the canonical JSON of
 * TABLE_KEYS (a missing key counts as null). Computed on both sides here,
 * from the documents themselves, so the gate does not depend on the server's
 * `revision` field (CS3) or on its key order and whitespace; it covers every
 * key the revision does, so comparing revisions as well would add nothing.
 */
export function tableHash(doc: Record<string, unknown>): string {
  const picked: Record<string, unknown> = {};
  for (const key of TABLE_KEYS) picked[key] = doc[key] ?? null;
  return sha256Hex(canonicalJson(picked));
}

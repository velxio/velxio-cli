#!/usr/bin/env bun
/**
 * Refresh src/capabilities/snapshot.json from the server's
 * GET /api/pro/ci/capabilities, or check that it still matches. The
 * endpoint's document is copied verbatim; the CLI-only keys are restamped
 * (`generated_at`, `source`) or kept from the current snapshot (`parts`, the
 * catalogue part ids the endpoint does not list).
 *
 *   bun run scripts/update-snapshot.ts [url-or-file] [--source <label>] [--no-regress] [--snapshot <file>]
 *   bun run scripts/update-snapshot.ts --check [url-or-file] [--snapshot <file>]
 *
 * Default source: https://velxio.dev/api/pro/ci/capabilities. A file path
 * reads a saved copy of the endpoint's JSON instead. --snapshot names another
 * snapshot file than src/capabilities/snapshot.json (the tests use it).
 *
 * --check writes nothing. It compares the snapshot with the live document
 * and exits 0 when they describe the same table, 1 when they differ (with
 * the boards added, removed and changed), 2 when it cannot tell. The
 * comparison is a hash of the canonical JSON of the board table the binary
 * reads offline: boards, formats, steps, limits and unsupported_wokwi_types
 * (src/capabilities/revision.ts, tableHash). Other keys that differ, such as
 * min_cli_version, are listed but do not count: the binary never reads them
 * from the snapshot. Key order or whitespace never counts. The live document
 * has no `revision` field yet (plan item CS3 adds it); the hash covers every
 * key the revision does. The release refuses to ship a snapshot that
 * differs (.github/workflows/release.yml); the weekly snapshot workflow opens
 * a pull request when it does.
 *
 * --no-regress keeps the committed snapshot when the server would take a
 * board away from it: one that is `ready` here and missing or not ready
 * there. Kept for refreshing from a server that is behind on purpose; the
 * weekly refresh does not use it, so a board that went away shows up in its
 * pull request for a person to decide.
 *
 * Errors exit 2.
 */
import fs from 'node:fs';
import path from 'node:path';
import { revisionOf, TABLE_KEYS, tableHash } from '../src/capabilities/revision.ts';

const DEFAULT_URL = 'https://velxio.dev/api/pro/ci/capabilities';
const DEFAULT_SNAPSHOT = path.join(import.meta.dir, '..', 'src', 'capabilities', 'snapshot.json');

type Doc = Record<string, unknown>;
type Row = Record<string, unknown> & { kind: string; status: string };

function fail(message: string): never {
  process.stderr.write(`update-snapshot: ${message}\n`);
  process.exit(2);
}

async function load(from: string): Promise<Doc> {
  let text: string;
  if (/^https?:\/\//.test(from)) {
    let res: Response;
    try {
      res = await fetch(from, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      fail(`${from}: ${(err as Error).message}`);
    }
    if (!res.ok) fail(`${from} answered ${res.status}`);
    text = await res.text();
  } else {
    try {
      text = fs.readFileSync(from, 'utf8');
    } catch (err) {
      fail(`${from}: ${(err as Error).message}`);
    }
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    fail(`${from}: not JSON (${(err as Error).message})`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail(`${from}: not a JSON object`);
  return doc as Doc;
}

/** The shape capabilities/index.ts reads; anything else is refused, not written. */
function check(doc: Doc, from: string): void {
  if (doc.version !== 1) fail(`${from}: version must be 1 (got ${JSON.stringify(doc.version)})`);
  if (!Array.isArray(doc.boards) || !doc.boards.length) fail(`${from}: boards must be a non-empty list`);
  for (const b of doc.boards as Array<Record<string, unknown>>) {
    for (const key of ['kind', 'label', 'family', 'engine', 'status', 'clock']) {
      if (typeof b[key] !== 'string') fail(`${from}: board ${JSON.stringify(b.kind)} has no string ${key}`);
    }
    for (const key of ['wokwi_types', 'formats', 'warnings']) {
      if (!Array.isArray(b[key])) fail(`${from}: board ${JSON.stringify(b.kind)} has no ${key} list`);
    }
  }
  for (const key of ['unsupported_wokwi_types', 'limits']) {
    const v = doc[key];
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`${from}: ${key} must be an object`);
  }
  if (!Array.isArray(doc.steps)) fail(`${from}: steps must be a list`);
}

/** Scalar arrays on one line, object rows one per line: small diffs on refresh. */
function render(value: unknown, indent = ''): string {
  const inner = indent + '  ';
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== 'object')) return JSON.stringify(value);
    return `[\n${value.map((v) => inner + JSON.stringify(v)).join(',\n')}\n${indent}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (!entries.length) return '{}';
    return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${render(v, inner)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What a person reviewing the difference needs: kinds added, removed and changed, other keys. */
export function describeDifference(snapshot: Doc, live: Doc): string[] {
  const lines: string[] = [];
  const rows = (d: Doc) => new Map(((d.boards as Row[] | undefined) ?? []).map((b) => [b.kind, b]));
  const mine = rows(snapshot);
  const theirs = rows(live);
  for (const [kind, b] of theirs) if (!mine.has(kind)) lines.push(`added    ${kind} (${b.status})`);
  for (const [kind, b] of mine) if (!theirs.has(kind)) lines.push(`removed  ${kind} (was ${b.status})`);
  for (const [kind, b] of theirs) {
    const a = mine.get(kind);
    if (!a) continue;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(a[k], b[k]));
    if (!keys.length) continue;
    const status = a.status !== b.status ? ` (${a.status} -> ${b.status})` : '';
    lines.push(`changed  ${kind}${status}: ${keys.sort().join(', ')}`);
  }
  const order = (d: Doc) => ((d.boards as Row[] | undefined) ?? []).map((b) => b.kind).filter((k) => mine.has(k) && theirs.has(k));
  if (!same(order(snapshot), order(live))) lines.push('reordered boards');
  const skip = new Set(['boards', 'generated_at', 'source', 'parts', 'revision']);
  for (const key of [...new Set([...Object.keys(snapshot), ...Object.keys(live)])].sort()) {
    if (skip.has(key) || same(snapshot[key], live[key])) continue;
    lines.push((TABLE_KEYS as readonly string[]).includes(key) ? `key      ${key}` : `also     ${key} (not compared: the binary does not read it from the snapshot)`);
  }
  return lines;
}

function readyCount(d: Doc): string {
  const boards = (d.boards as Row[] | undefined) ?? [];
  return `${boards.filter((b) => b.status === 'ready').length} of ${boards.length} boards ready`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const take = (flag: string): string | null => {
    const i = args.indexOf(flag);
    if (i < 0) return null;
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) fail(`${flag} needs a value`);
    args.splice(i, 2);
    return v;
  };
  const has = (flag: string): boolean => {
    const i = args.indexOf(flag);
    if (i >= 0) args.splice(i, 1);
    return i >= 0;
  };
  const label = take('--source');
  const snapshotFile = path.resolve(take('--snapshot') ?? DEFAULT_SNAPSHOT);
  const noRegress = has('--no-regress');
  const checkOnly = has('--check');
  if (checkOnly && (noRegress || label)) fail('--check writes nothing; it takes no --no-regress or --source');
  const unknown = args.find((a) => a.startsWith('--'));
  if (unknown) fail(`unknown option ${unknown}`);
  if (args.length > 1) fail(`one source at most (got ${args.join(' ')})`);
  const from = args[0] ?? DEFAULT_URL;

  const doc = await load(from);
  check(doc, from);
  let current: Doc;
  try {
    current = JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as Doc;
  } catch (err) {
    fail(`${snapshotFile}: ${(err as Error).message}`);
  }

  if (checkOnly) {
    const mine = tableHash(current);
    const theirs = tableHash(doc);
    const where = path.relative(process.cwd(), snapshotFile) || snapshotFile;
    if (mine === theirs) {
      process.stdout.write(`same: ${where} matches ${from} (table ${mine.slice(0, 12)}, revision ${revisionOf(doc)}, ${readyCount(doc)})\n`);
      for (const line of describeDifference(current, doc)) process.stdout.write(`  ${line}\n`);
      process.exit(0);
    }
    process.stdout.write(`differs: ${where} (table ${mine.slice(0, 12)}, revision ${revisionOf(current)}, ${readyCount(current)}, taken ${String(current.generated_at)})\n`);
    process.stdout.write(`         ${from} (table ${theirs.slice(0, 12)}, revision ${revisionOf(doc)}, ${readyCount(doc)})\n`);
    for (const line of describeDifference(current, doc)) process.stdout.write(`  ${line}\n`);
    process.exit(1);
  }

  if (noRegress) {
    const readyThere = new Set((doc.boards as Row[]).filter((b) => b.status === 'ready').map((b) => b.kind));
    const lost = ((current.boards as Row[] | undefined) ?? []).filter((b) => b.status === 'ready' && !readyThere.has(b.kind)).map((b) => b.kind);
    if (lost.length) {
      process.stdout.write(
        `::warning::${label ?? from} is behind the committed snapshot (${lost.length} ready board(s) it does not run: ` +
          `${lost.slice(0, 5).join(', ')}${lost.length > 5 ? ', ...' : ''}); keeping ${path.basename(snapshotFile)}\n`,
      );
      process.exit(0);
    }
  }
  const { generated_at: _g, source: _s, parts: _p, ...endpoint } = doc;
  const out = {
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    source: label ?? from,
    ...endpoint,
    parts: Array.isArray(current.parts) ? current.parts : [],
  };
  fs.writeFileSync(snapshotFile, render(out) + '\n');
  process.stdout.write(`wrote ${path.relative(process.cwd(), snapshotFile) || snapshotFile}: ${(doc.boards as unknown[]).length} boards from ${label ?? from}\n`);
}

if (import.meta.main) {
  // Anything unexpected is "cannot tell" (2), never "differs" (1).
  try {
    await main();
  } catch (err) {
    fail(`unexpected error: ${(err as Error).stack ?? String(err)}`);
  }
}

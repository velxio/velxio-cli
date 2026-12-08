import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, contentHash, revisionOf, tableHash } from '../src/capabilities/revision.ts';
import { espTargetOf, snapshot } from '../src/capabilities/index.ts';
import { fakeServer } from './helpers/fakeServer.ts';

const ROOT = path.join(import.meta.dir, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'update-snapshot.ts');
const SNAPSHOT = path.join(ROOT, 'src', 'capabilities', 'snapshot.json');
const VECTOR = path.join(import.meta.dir, 'vectors', 'capabilities-revision.json');

type Doc = Record<string, unknown> & { boards: Array<Record<string, unknown>> };

function readJson(file: string): Doc {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Doc;
}

/** What the server serves: the snapshot without the CLI-only keys. */
function liveFrom(snapshot: Doc): Doc {
  const { generated_at: _g, source: _s, parts: _p, ...live } = snapshot;
  return live as Doc;
}

async function runScript(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, 'run', SCRIPT, ...args], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

/** A copy of the committed snapshot in a temp dir, and a server that serves `live`. */
function rig(live: unknown, status = 200) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-snapshot-'));
  const file = path.join(dir, 'snapshot.json');
  fs.copyFileSync(SNAPSHOT, file);
  const srv = fakeServer(() => {}, {
    http: (_req, url) => (url.pathname === '/api/pro/ci/capabilities' ? new Response(typeof live === 'string' ? live : JSON.stringify(live), { status }) : new Response('nope', { status: 404 })),
  });
  return {
    file,
    url: `${srv.url}/api/pro/ci/capabilities`,
    done() {
      srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('canonical JSON and the revision', () => {
  test('keys sorted at every depth, no whitespace, non-ASCII escaped as Python ensure_ascii does', () => {
    expect(canonicalJson({ b: 1, a: [{ d: null, c: true }], '\u00e9': 'caf\u00e9 \u20ac \u007f "q" \\ \n' })).toBe(
      '{"a":[{"c":true,"d":null}],"b":1,"\\u00e9":"caf\\u00e9 \\u20ac \\u007f \\"q\\" \\\\ \\n"}',
    );
  });

  test('the shared vector: the server (BD6) must print the same strings', () => {
    // Computed independently with Python:
    //   json.dumps({k: doc.get(k) for k in ("boards", "formats", "steps", "limits")},
    //              sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    // sha256, first 12 hex characters. The content hash is the same over the
    // whole document minus generated_at, source, parts and revision.
    const vector = readJson(VECTOR);
    expect(revisionOf(vector)).toBe('67a1fe750306');
    expect(contentHash(vector)).toBe('2f2d74c759e4bd9beafc980da2dbc43407a5f7d9cdeabbc4ae6614c8171ac53e');
  });

  test('the content hash ignores the CLI-only keys, the revision itself and key order', () => {
    const vector = readJson(VECTOR);
    const shuffled = Object.fromEntries(Object.entries(vector).reverse());
    expect(contentHash({ ...shuffled, generated_at: 'x', source: 'y', parts: ['led'], revision: 'abc' })).toBe(contentHash(vector));
    expect(contentHash({ ...vector, min_cli_version: '0.2.3' })).not.toBe(contentHash(vector));
    // The revision covers the board table only; the content hash covers more.
    expect(revisionOf({ ...vector, min_cli_version: '0.2.3' })).toBe(revisionOf(vector));
  });

  test('the gate hash covers the table the binary reads offline, and nothing it never reads', () => {
    const vector = readJson(VECTOR);
    const base = tableHash(vector);
    // Never read from the snapshot: the CLI floor, the reject codes, the
    // protocol and document versions, a block the server may add (CS3).
    for (const extra of [
      { min_cli_version: '0.2.3' },
      { reject_exit_codes: { something_new: 2 } },
      { protocol: 2 },
      { version: 2 },
      { cli: { latest: '0.2.3', notes_url: 'https://example.invalid/notes' } },
      { generated_at: 'x', source: 'y', parts: ['led'], revision: 'abc' },
    ]) {
      expect({ extra, same: tableHash({ ...vector, ...extra }) === base }).toEqual({ extra, same: true });
    }
    // What lint, init and boards --offline read, plus the rest of the revision.
    const boards = vector.boards.map((b, i) => (i === 0 ? { ...b, status: 'planned' } : b));
    for (const changed of [
      { boards },
      { formats: ['hex'] },
      { steps: ['delay'] },
      { limits: { max_steps: 1 } },
      { unsupported_wokwi_types: { 'wokwi-new-board': '' } },
    ]) {
      expect({ changed, same: tableHash({ ...vector, ...changed }) === base }).toEqual({ changed, same: false });
    }
    const shuffled = Object.fromEntries(Object.entries(vector).reverse());
    expect(tableHash(shuffled)).toBe(base);
  });
});

describe('the bundled snapshot', () => {
  test('every ESP32 row it calls ready has a chip this build can check firmware for', () => {
    // A ready row without one refuses every firmware ("has no ESP32 target"):
    // 0.2.3 did that to esp-sensairshuttle (esp32c5js). A weekly refresh
    // that brings an engine this build does not map fails here, before a
    // release ships it.
    const missing = snapshot.boards.filter((b) => b.family === 'esp32' && b.status === 'ready' && !espTargetOf(b)).map((b) => `${b.kind} (${b.engine})`);
    expect(missing).toEqual([]);
  });
});

describe('update-snapshot.ts --check (the release gate and the weekly refresh)', () => {
  test('the same table, served in another key order, passes and writes nothing', async () => {
    const committed = readJson(SNAPSHOT);
    const live = Object.fromEntries(Object.entries(liveFrom(committed)).reverse());
    const r = rig(live);
    try {
      const before = fs.readFileSync(r.file);
      const res = await runScript(['--check', r.url, '--snapshot', r.file]);
      expect(res.stderr).toBe('');
      expect(res.code).toBe(0);
      expect(res.stdout).toStartWith('same: ');
      expect(fs.readFileSync(r.file).equals(before)).toBe(true);
    } finally {
      r.done();
    }
  });

  test('one more board on the server: exit 1, "differs", the kind named, nothing written', async () => {
    const committed = readJson(SNAPSHOT);
    const live = liveFrom(committed);
    live.boards = [...live.boards, { ...live.boards[0]!, kind: 'extra-board', label: 'Extra', wokwi_types: [] }];
    const r = rig(live);
    try {
      const before = fs.readFileSync(r.file);
      const res = await runScript(['--check', r.url, '--snapshot', r.file]);
      expect(res.code).toBe(1);
      expect(res.stdout).toStartWith('differs: ');
      expect(res.stdout).toContain('added    extra-board (ready)');
      expect(fs.readFileSync(r.file).equals(before)).toBe(true);
    } finally {
      r.done();
    }
  });

  test('a status flip and a changed top-level key are both named', async () => {
    const committed = readJson(SNAPSHOT);
    const live = liveFrom(committed);
    const uno = live.boards.findIndex((b) => b.kind === 'arduino-uno');
    live.boards[uno] = { ...live.boards[uno]!, status: 'planned', supported_in: 'phase-9' };
    live.unsupported_wokwi_types = { ...(live.unsupported_wokwi_types as object), 'wokwi-new-board': '' };
    const r = rig(live);
    try {
      const res = await runScript(['--check', r.url, '--snapshot', r.file]);
      expect(res.code).toBe(1);
      expect(res.stdout).toContain('changed  arduino-uno (ready -> planned): status, supported_in');
      expect(res.stdout).toContain('key      unsupported_wokwi_types');
    } finally {
      r.done();
    }
  });

  test('a raised CLI floor alone is "same" (exit 0): it does not block a release, and it is named', async () => {
    const committed = readJson(SNAPSHOT);
    const live = liveFrom(committed);
    live.min_cli_version = '9.9.9';
    live.reject_exit_codes = { ...(live.reject_exit_codes as object), something_new: 2 };
    const r = rig(live);
    try {
      const res = await runScript(['--check', r.url, '--snapshot', r.file]);
      expect(res.stderr).toBe('');
      expect(res.code).toBe(0);
      expect(res.stdout).toStartWith('same: ');
      expect(res.stdout).toContain('also     min_cli_version (not compared');
      expect(res.stdout).toContain('also     reject_exit_codes (not compared');
    } finally {
      r.done();
    }
  });

  test('only the Wokwi suggestions changed: exit 1, it is part of the table', async () => {
    const committed = readJson(SNAPSHOT);
    const live = liveFrom(committed);
    live.unsupported_wokwi_types = { ...(live.unsupported_wokwi_types as object), 'wokwi-new-board': '' };
    const r = rig(live);
    try {
      const res = await runScript(['--check', r.url, '--snapshot', r.file]);
      expect(res.code).toBe(1);
      expect(res.stdout).toContain('key      unsupported_wokwi_types');
    } finally {
      r.done();
    }
  });

  test('a server that cannot answer is exit 2, never "same"', async () => {
    const r = rig('{"detail": "boom"}', 500);
    try {
      const res = await runScript(['--check', r.url, '--snapshot', r.file]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain('answered 500');
    } finally {
      r.done();
    }
  });

  test('a source that cannot be read is exit 2 too, whatever the error', async () => {
    const r = rig({});
    try {
      const res = await runScript(['--check', path.join(os.tmpdir(), 'velxio-no-such-capabilities.json'), '--snapshot', r.file]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain('velxio-no-such-capabilities.json');
    } finally {
      r.done();
    }
  });

  test('a refresh writes the live table, keeps parts, and then checks as the same', async () => {
    const committed = readJson(SNAPSHOT);
    const live = liveFrom(committed);
    live.boards = [...live.boards, { ...live.boards[0]!, kind: 'extra-board', label: 'Extra', wokwi_types: [] }];
    const r = rig(live);
    try {
      const wrote = await runScript([r.url, '--snapshot', r.file]);
      expect(wrote.code).toBe(0);
      const written = readJson(r.file);
      expect(written.boards.map((b) => b.kind)).toContain('extra-board');
      expect(written.parts).toEqual(committed.parts);
      expect(written.source).toBe(r.url);
      const res = await runScript(['--check', r.url, '--snapshot', r.file]);
      expect(res.code).toBe(0);
    } finally {
      r.done();
    }
  });
});

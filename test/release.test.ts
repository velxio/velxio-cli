import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changelogSection, checkAssets, CheckFailed, checkTag, manifest, releaseNotes } from '../scripts/release.ts';

const ROOT = path.join(import.meta.dir, '..');
const CHANGELOG = '# Changelog\n\nintro\n\n## 0.2.4\n\nlater\n\n## 0.2.3\n\nThe fix.\n\n- one\n\n## 0.2.2\n\nolder\n';
const pkg = (v: string) => JSON.stringify({ name: 'velxio-cli', version: v });

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof CheckFailed) return err.message;
    throw err;
  }
  throw new Error('expected a CheckFailed');
}

describe('scripts/release.ts', () => {
  test('a changelog section ends at the next ## heading', () => {
    expect(changelogSection(CHANGELOG, '0.2.3')).toBe('The fix.\n\n- one');
    expect(changelogSection(CHANGELOG, '0.2.9')).toBeNull();
    expect(changelogSection('## 0.2.3\n\n## 0.2.2\nx', '0.2.3')).toBeNull();
  });

  test('check-tag: vX.Y.Z, equal to package.json, with a changelog section', () => {
    expect(checkTag('v0.2.3', pkg('0.2.3'), CHANGELOG)).toBe('0.2.3');
    expect(failure(() => checkTag('v0.2.3', pkg('0.2.2'), CHANGELOG))).toContain('package.json says "0.2.2"');
    expect(failure(() => checkTag('0.2.3', pkg('0.2.3'), CHANGELOG))).toContain('is not a release tag');
    expect(failure(() => checkTag('v0.2.3-rc1', pkg('0.2.3-rc1'), CHANGELOG))).toContain('is not a release tag');
    expect(failure(() => checkTag('v0.2.5', pkg('0.2.5'), CHANGELOG))).toContain('no "## 0.2.5" section');
  });

  test('the repository CHANGELOG.md has the 0.2.3 section, and no em dash', () => {
    const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
    expect(changelogSection(changelog, '0.2.3')).toContain('no longer reads `.env` or `bunfig.toml`');
    expect(changelog).not.toContain('\u2014');
  });

  test('the notes carry the changelog section and every SHA256SUMS line', () => {
    const notes = releaseNotes('v0.2.3', CHANGELOG, `${'a'.repeat(64)}  velxio-cli_v0.2.3_Linux_64bit\n`);
    expect(notes).toStartWith('The fix.\n\n- one\n');
    expect(notes).toContain(`${'a'.repeat(64)}  velxio-cli_v0.2.3_Linux_64bit`);
    expect(notes).toContain('gh attestation verify <file> --repo velxio/velxio-cli');
  });

  test('check-assets: the draft must hold exactly the built files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-release-'));
    try {
      fs.writeFileSync(path.join(dir, 'velxio-cli_v0.2.3_Linux_64bit'), 'binary');
      fs.writeFileSync(path.join(dir, 'SHA256SUMS'), 'sums');
      const built = manifest(dir);
      expect(built.map((e) => e.name)).toEqual(['SHA256SUMS', 'velxio-cli_v0.2.3_Linux_64bit']);
      const asset = (e: (typeof built)[number]) => ({ name: e.name, size: e.size, state: 'uploaded', digest: `sha256:${e.sha256}` });
      const good = { tag_name: 'v0.2.3', draft: true, assets: built.map(asset) };
      expect(checkAssets(built, good, 'v0.2.3')).toEqual([]);
      // GitHub may not report a digest; names and sizes still have to match.
      expect(checkAssets(built, { ...good, assets: built.map((e) => ({ name: e.name, size: e.size })) }, 'v0.2.3')).toEqual([]);

      const swapped = { ...good, assets: [asset(built[0]!), { ...asset(built[1]!), digest: `sha256:${'0'.repeat(64)}` }] };
      expect(checkAssets(built, swapped, 'v0.2.3')).toEqual([expect.stringContaining('velxio-cli_v0.2.3_Linux_64bit has digest sha256:000')]);
      const extra = { ...good, assets: [...good.assets, { name: 'added-by-hand.zip', size: 1, state: 'uploaded' }] };
      expect(checkAssets(built, extra, 'v0.2.3')).toEqual(['added-by-hand.zip is on the draft but was not built by this run']);
      const missing = { ...good, assets: [asset(built[0]!)] };
      expect(checkAssets(built, missing, 'v0.2.3')).toEqual(['velxio-cli_v0.2.3_Linux_64bit is missing from the draft']);
      expect(checkAssets(built, { ...good, draft: false }, 'v0.2.3')).toEqual(['the release is not a draft any more']);
      expect(checkAssets(built, good, 'v0.2.4')).toEqual(['the release is for "v0.2.3", not v0.2.4']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

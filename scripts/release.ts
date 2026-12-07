#!/usr/bin/env bun
/**
 * The checks .github/workflows/release.yml makes outside the build itself,
 * here so that they have tests (test/release.test.ts):
 *
 *   bun scripts/release.ts check-tag <tag>                  the tag is vX.Y.Z, equals package.json, CHANGELOG.md has its section
 *   bun scripts/release.ts notes <tag> <SHA256SUMS>         the release notes: the CHANGELOG section plus every asset's sha256
 *   bun scripts/release.ts manifest <dir>                   name, size and sha256 of every file of <dir>, as JSON
 *   bun scripts/release.ts check-assets <manifest> <release.json>
 *                                                           the draft holds exactly the built files, byte for byte
 *
 * Exit 0 when the check passes, 1 when it does not (with the reason on
 * stderr), 2 on a usage error.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dir, '..');
export const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

export class CheckFailed extends Error {}

/** The body of `## <version>` in CHANGELOG.md, up to the next `## ` heading. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  const body = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return body || null;
}

export function checkTag(tag: string, packageJson: string, changelog: string): string {
  if (!TAG_RE.test(tag)) throw new CheckFailed(`${JSON.stringify(tag)} is not a release tag (vMAJOR.MINOR.PATCH)`);
  const version = tag.slice(1);
  const pkg = (JSON.parse(packageJson) as { version?: unknown }).version;
  if (pkg !== version) throw new CheckFailed(`tag ${tag} but package.json says ${JSON.stringify(pkg)}: bump package.json in a pull request first`);
  if (!changelogSection(changelog, version)) throw new CheckFailed(`CHANGELOG.md has no "## ${version}" section with text in it`);
  return version;
}

export function releaseNotes(tag: string, changelog: string, sums: string): string {
  const version = tag.slice(1);
  const section = changelogSection(changelog, version);
  if (!section) throw new CheckFailed(`CHANGELOG.md has no "## ${version}" section with text in it`);
  return [
    section,
    '',
    '## Checksums',
    '',
    'The same lines as the `SHA256SUMS` asset, written here when the release was drafted:',
    '',
    '```',
    sums.trim(),
    '```',
    '',
    'Every binary carries a build provenance attestation from the release workflow:',
    '',
    '```',
    'gh attestation verify <file> --repo velxio/velxio-cli',
    '```',
    '',
  ].join('\n');
}

export interface ManifestEntry {
  name: string;
  size: number;
  sha256: string;
}

export function manifest(dir: string): ManifestEntry[] {
  return fs
    .readdirSync(dir)
    .filter((n) => fs.statSync(path.join(dir, n)).isFile())
    .sort()
    .map((name) => {
      const bytes = fs.readFileSync(path.join(dir, name));
      return { name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    });
}

interface ReleaseAsset {
  name: string;
  size: number;
  state?: string;
  digest?: string | null;
}

/**
 * The draft about to be published holds exactly the files the build made:
 * same names, same sizes, and the same sha256 where GitHub reports a digest.
 * Anything uploaded to the draft by hand, or missing from it, stops the
 * publication.
 */
export function checkAssets(expected: ManifestEntry[], release: { draft?: boolean; tag_name?: string; assets?: ReleaseAsset[] }, tag: string): string[] {
  const problems: string[] = [];
  if (release.tag_name !== tag) problems.push(`the release is for ${JSON.stringify(release.tag_name)}, not ${tag}`);
  if (release.draft !== true) problems.push('the release is not a draft any more');
  const have = new Map((release.assets ?? []).map((a) => [a.name, a]));
  for (const e of expected) {
    const a = have.get(e.name);
    if (!a) {
      problems.push(`${e.name} is missing from the draft`);
      continue;
    }
    if (a.state && a.state !== 'uploaded') problems.push(`${e.name} is ${a.state}, not uploaded`);
    if (a.size !== e.size) problems.push(`${e.name} is ${a.size} bytes on the draft, ${e.size} built`);
    if (a.digest && a.digest !== `sha256:${e.sha256}`) problems.push(`${e.name} has digest ${a.digest} on the draft, sha256:${e.sha256} built`);
  }
  for (const name of have.keys()) if (!expected.some((e) => e.name === name)) problems.push(`${name} is on the draft but was not built by this run`);
  return problems;
}

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const usage = () => {
    process.stderr.write('usage: release.ts check-tag <tag> | notes <tag> <SHA256SUMS> | manifest <dir> | check-assets <manifest.json> <release.json> <tag>\n');
    return 2;
  };
  try {
    switch (cmd) {
      case 'check-tag': {
        if (rest.length !== 1) return usage();
        const version = checkTag(rest[0]!, read(path.join(ROOT, 'package.json')), read(path.join(ROOT, 'CHANGELOG.md')));
        process.stdout.write(`tag ${rest[0]} matches package.json ${version}; CHANGELOG.md has its section\n`);
        return 0;
      }
      case 'notes':
        if (rest.length !== 2) return usage();
        process.stdout.write(releaseNotes(rest[0]!, read(path.join(ROOT, 'CHANGELOG.md')), read(rest[1]!)));
        return 0;
      case 'manifest':
        if (rest.length !== 1) return usage();
        process.stdout.write(JSON.stringify(manifest(rest[0]!), null, 2) + '\n');
        return 0;
      case 'check-assets': {
        if (rest.length !== 3) return usage();
        const problems = checkAssets(JSON.parse(read(rest[0]!)) as ManifestEntry[], JSON.parse(read(rest[1]!)) as Parameters<typeof checkAssets>[1], rest[2]!);
        for (const p of problems) process.stderr.write(`check-assets: ${p}\n`);
        if (!problems.length) process.stdout.write('the draft holds exactly the built files\n');
        return problems.length ? 1 : 0;
      }
      default:
        return usage();
    }
  } catch (err) {
    if (err instanceof CheckFailed) {
      process.stderr.write(`release: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

#!/usr/bin/env bun
/**
 * The checks .github/workflows/release.yml makes outside the build itself,
 * here so that they have tests (test/release.test.ts):
 *
 *   bun scripts/release.ts resolve                          which tag, commit and mode this run releases (verify job; writes GITHUB_OUTPUT)
 *   bun scripts/release.ts check-tag <tag>                  the tag is vX.Y.Z, equals package.json, CHANGELOG.md has its section
 *   bun scripts/release.ts notes <tag> <SHA256SUMS>         the release notes: the CHANGELOG section plus every asset's sha256
 *   bun scripts/release.ts manifest <dir>                   name, size and sha256 of every file of <dir>, as JSON
 *   bun scripts/release.ts check-assets <manifest> <release.json>
 *                                                           the draft holds exactly the built files, byte for byte
 *   bun scripts/release.ts latest <tag> <published-tags>    "true" when <tag> is the highest of the published tags, else "false"
 *
 * Exit 0 when the check passes, 1 when it does not (with the reason on
 * stderr), 2 on a usage error.
 */
import { spawnSync } from 'node:child_process';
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

/** What starts the run, as the runner reports it. */
export interface RunContext {
  /** GITHUB_EVENT_NAME */
  event: string;
  /** GITHUB_REF: refs/tags/vX.Y.Z on a tag push, the ref the run was started from by hand. */
  ref: string;
  /** inputs.tag ('' on a push). */
  inputTag: string;
  /** inputs.dry_run ('true' | 'false', '' on a push). */
  dryRun: string;
}

/** The three questions `resolve` asks the checked-out repository. */
export interface RepoView {
  head(): string;
  /** The commit refs/tags/<tag> points at, or null when there is no such tag. */
  tagCommit(tag: string): string | null;
  /** The commit is on origin/main. */
  onMain(sha: string): boolean;
}

export interface Resolved {
  tag: string;
  version: string;
  sha: string;
  publish: boolean;
}

/**
 * Which tag and which commit this run releases, and whether it may draft and
 * publish. A tag push releases its tag; a run started by hand names the tag
 * and must be started FROM it (the `release` environment deploys only v*
 * tags); a dry run builds and smokes the commit it was started from and never
 * drafts. A real release must be the tagged commit, on main.
 *
 * The tag is checked as a whole string: a typed input can hold several lines,
 * and a line-by-line check (grep) let one through to GITHUB_OUTPUT, where its
 * extra lines set other outputs (the sha, publish=true).
 */
export function resolveRelease(ctx: RunContext, repo: RepoView): Resolved {
  let tag: string;
  if (ctx.event === 'push') {
    if (!ctx.ref.startsWith('refs/tags/')) throw new CheckFailed(`a push of ${JSON.stringify(ctx.ref)} is not a tag push`);
    tag = ctx.ref.slice('refs/tags/'.length);
  } else if (ctx.event === 'workflow_dispatch') {
    tag = ctx.inputTag;
  } else {
    throw new CheckFailed(`started by ${JSON.stringify(ctx.event)}: a release starts from a tag push or by hand`);
  }
  if (!TAG_RE.test(tag)) throw new CheckFailed(`${JSON.stringify(tag)} is not a release tag (vMAJOR.MINOR.PATCH)`);
  if (ctx.event === 'workflow_dispatch' && ctx.dryRun !== 'true' && ctx.dryRun !== 'false') {
    throw new CheckFailed(`dry_run is ${JSON.stringify(ctx.dryRun)}, not true or false`);
  }
  const dryRun = ctx.event === 'workflow_dispatch' && ctx.dryRun === 'true';
  const sha = repo.head();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new CheckFailed(`HEAD is ${JSON.stringify(sha)}, not a commit id`);
  if (!dryRun) {
    if (ctx.ref !== `refs/tags/${tag}`) {
      throw new CheckFailed(`started from ${ctx.ref}: to release ${tag} by hand, start the workflow from the tag itself (the release environment deploys only v* tags)`);
    }
    const tagged = repo.tagCommit(tag);
    if (tagged !== sha) throw new CheckFailed(`checked out ${sha} but ${tag} points at ${tagged ?? 'nothing'}`);
    if (!repo.onMain(sha)) throw new CheckFailed(`${tag} (${sha}) is not on main; a release is cut from a reviewed commit of main`);
  }
  return { tag, version: tag.slice(1), sha, publish: !dryRun };
}

/**
 * NAME=VALUE lines for GITHUB_OUTPUT. A value with anything but letters,
 * digits, dot, dash and underscore is refused rather than written: a newline
 * in it would add or override outputs.
 */
export function outputLines(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([key, value]) => {
      if (!/^[a-z][a-z0-9_]*$/.test(key) || !/^[0-9A-Za-z._-]+$/.test(value)) {
        throw new CheckFailed(`refusing to write the output ${JSON.stringify(key)} = ${JSON.stringify(value)}`);
      }
      return `${key}=${value}\n`;
    })
    .join('');
}

function git(args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.error) throw r.error;
  return { code: r.status ?? -1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** The repository in the working directory, through git. */
export const gitRepo: RepoView = {
  head() {
    const r = git(['rev-parse', '--verify', 'HEAD^{commit}']);
    if (r.code !== 0) throw new CheckFailed(`git rev-parse HEAD: ${r.err}`);
    return r.out;
  },
  tagCommit(tag) {
    const r = git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
    return r.code === 0 && r.out ? r.out : null;
  },
  onMain(sha) {
    const r = git(['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main']);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new CheckFailed(`git merge-base --is-ancestor ${sha} origin/main: ${r.err || `exit ${r.code}`}`);
  },
};

function semver(tag: string): [number, number, number] | null {
  const m = TAG_RE.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * The value of make_latest when <tag> is published: true only when no
 * published release has a higher version. A patch of an older line (0.2.5
 * after 0.3.0) must not become the release install.sh and install.ps1 pick
 * as "latest". Tags that are not vX.Y.Z are ignored.
 */
export function makeLatest(tag: string, published: string[]): boolean {
  const mine = semver(tag);
  if (!mine) throw new CheckFailed(`${JSON.stringify(tag)} is not a release tag (vMAJOR.MINOR.PATCH)`);
  for (const other of published) {
    const v = semver(other.trim());
    if (!v) continue;
    for (let i = 0; i < 3; i++) {
      if (v[i]! > mine[i]!) return false;
      if (v[i]! < mine[i]!) break;
    }
  }
  return true;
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
    process.stderr.write(
      'usage: release.ts resolve | check-tag <tag> | notes <tag> <SHA256SUMS> | manifest <dir> | check-assets <manifest.json> <release.json> <tag> | latest <tag> <published-tags>\n',
    );
    return 2;
  };
  try {
    switch (cmd) {
      case 'resolve': {
        // GITHUB_EVENT_NAME and GITHUB_REF come from the runner (a workflow
        // cannot override GITHUB_* variables); the inputs from the step's env.
        if (rest.length !== 0) return usage();
        const outputFile = process.env.GITHUB_OUTPUT;
        if (!outputFile) throw new CheckFailed('GITHUB_OUTPUT is not set');
        const r = resolveRelease(
          { event: process.env.GITHUB_EVENT_NAME ?? '', ref: process.env.GITHUB_REF ?? '', inputTag: process.env.INPUT_TAG ?? '', dryRun: process.env.DRY_RUN ?? '' },
          gitRepo,
        );
        const lines = outputLines({ tag: r.tag, version: r.version, sha: r.sha, publish: String(r.publish) });
        fs.appendFileSync(outputFile, lines);
        if (!r.publish) process.stdout.write(`::notice::dry run of ${r.sha} as ${r.tag}: no draft, nothing published\n`);
        process.stdout.write(lines);
        return 0;
      }
      case 'latest': {
        if (rest.length !== 2) return usage();
        process.stdout.write(`${makeLatest(rest[0]!, read(rest[1]!).split(/\r?\n/).filter(Boolean))}\n`);
        return 0;
      }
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
      // A workflow command on stdout, so that the run shows it as an error.
      if (cmd === 'resolve') process.stdout.write(`::error::${err.message}\n`);
      else process.stderr.write(`release: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

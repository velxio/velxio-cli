import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { changelogSection, checkAssets, CheckFailed, checkTag, makeLatest, manifest, outputLines, releaseNotes, resolveRelease, type RepoView } from '../scripts/release.ts';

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

describe('release.ts resolve: which tag and commit a run releases', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const repo = (head: string, tags: Record<string, string> = { 'v0.2.3': A }, main: string[] = [A]): RepoView => ({
    head: () => head,
    tagCommit: (t) => tags[t] ?? null,
    onMain: (sha) => main.includes(sha),
  });
  const push = (tag: string) => ({ event: 'push', ref: `refs/tags/${tag}`, inputTag: '', dryRun: '' });
  const byHand = (ref: string, tag: string, dryRun = 'false') => ({ event: 'workflow_dispatch', ref, inputTag: tag, dryRun });

  test('a tag push on main and a run started from the tag release; a dry run never publishes', () => {
    expect(resolveRelease(push('v0.2.3'), repo(A))).toEqual({ tag: 'v0.2.3', version: '0.2.3', sha: A, publish: true });
    expect(resolveRelease(byHand('refs/tags/v0.2.3', 'v0.2.3'), repo(A))).toEqual({ tag: 'v0.2.3', version: '0.2.3', sha: A, publish: true });
    expect(resolveRelease(byHand('refs/heads/main', 'v0.2.3', 'true'), repo(B, {}, []))).toEqual({ tag: 'v0.2.3', version: '0.2.3', sha: B, publish: false });
  });

  test('refused: not started from the tag, not the tagged commit, not on main, not vX.Y.Z', () => {
    expect(failure(() => resolveRelease(byHand('refs/heads/main', 'v0.2.3'), repo(A)))).toContain('start the workflow from the tag itself');
    expect(failure(() => resolveRelease(push('v0.2.3'), repo(B)))).toContain(`but v0.2.3 points at ${A}`);
    expect(failure(() => resolveRelease(push('v0.2.4'), repo(B, { 'v0.2.4': B })))).toContain('is not on main');
    expect(failure(() => resolveRelease(push('v1.2'), repo(A)))).toContain('is not a release tag');
    expect(failure(() => resolveRelease({ event: 'schedule', ref: 'refs/heads/main', inputTag: 'v0.2.3', dryRun: '' }, repo(A)))).toContain('started by "schedule"');
  });

  test('a tag input with several lines is refused as a whole, dry run or not', () => {
    // The 2026-12-07 review: grep checked the first line, and the rest of the
    // input landed in GITHUB_OUTPUT as sha=<any commit> and publish=true.
    const attack = `v0.2.3\nversion=0.2.3\nsha=${'0123456789abcdef'.repeat(2)}01234567\npublish=true\nx<<publish=false`;
    for (const dryRun of ['true', 'false']) {
      expect(failure(() => resolveRelease(byHand('refs/tags/v0.2.3', attack, dryRun), repo(A)))).toContain('is not a release tag');
      expect(failure(() => resolveRelease(byHand('refs/tags/v0.2.3', 'v0.2.3\nv1', dryRun), repo(A)))).toContain('is not a release tag');
      expect(failure(() => resolveRelease(byHand('refs/tags/v0.2.3', 'v0.2.3\n', dryRun), repo(A)))).toContain('is not a release tag');
    }
  });

  test('output values are plain tokens; a newline is refused, never written', () => {
    expect(outputLines({ tag: 'v0.2.3', sha: A, publish: 'true' })).toBe(`tag=v0.2.3\nsha=${A}\npublish=true\n`);
    expect(failure(() => outputLines({ tag: 'v0.2.3\npublish=true' }))).toContain('refusing to write the output "tag"');
    expect(failure(() => outputLines({ 'x<<EOF': 'v' }))).toContain('refusing to write the output');
    expect(failure(() => outputLines({ tag: '' }))).toContain('refusing to write the output');
  });
});

/**
 * The verify job's "Resolve the tag and the commit" step, taken out of
 * release.yml and run with bash the way the runner runs it, in a scratch
 * repository, then its GITHUB_OUTPUT read with the runner's rules. This is
 * what a change to the step itself has to get past.
 */
describe('release.yml verify: the resolve step as the runner runs it', () => {
  const RELEASE_YML = parseYaml(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')) as {
    jobs: { verify: { steps: Array<{ id?: string; run?: string; env?: Record<string, string> }> } };
  };
  const step = RELEASE_YML.jobs.verify.steps.find((s) => s.id === 'what')!;
  let dir = '';
  let onMain = '';
  let offMain = '';

  const sh = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-resolve-'));
    sh(['init', '-q', '-b', 'main']);
    sh(['config', 'user.email', 'test@example.invalid']);
    sh(['config', 'user.name', 'test']);
    sh(['config', 'commit.gpgsign', 'false']);
    sh(['config', 'tag.gpgsign', 'false']);
    sh(['commit', '-q', '--allow-empty', '-m', 'on main']);
    onMain = sh(['rev-parse', 'HEAD']);
    sh(['update-ref', 'refs/remotes/origin/main', onMain]);
    sh(['tag', '-a', '-m', 'v0.2.3', 'v0.2.3']);
    sh(['commit', '-q', '--allow-empty', '-m', 'not on main']);
    offMain = sh(['rev-parse', 'HEAD']);
    sh(['tag', '-a', '-m', 'v0.2.4', 'v0.2.4']);
    // The step runs scripts/release.ts from the checkout; untracked, so it
    // survives every checkout below.
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(path.join(ROOT, 'scripts', 'release.ts'), path.join(dir, 'scripts', 'release.ts'));
  });

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** actions/runner's file-command parser: NAME=VALUE, or NAME<<DELIM ... DELIM; a later NAME wins. */
  function parseOutput(text: string): Record<string, string> {
    const lines = text.split('\n');
    const out: Record<string, string> = {};
    for (let i = 0; i < lines.length; ) {
      const line = lines[i++]!;
      if (!line) continue;
      const eq = line.indexOf('=');
      const hd = line.indexOf('<<');
      if (eq >= 0 && (hd < 0 || eq < hd)) {
        out[line.slice(0, eq)] = line.slice(eq + 1);
      } else if (hd >= 0) {
        const delim = line.slice(hd + 2);
        const body: string[] = [];
        for (;;) {
          if (i >= lines.length) throw new Error(`Matching delimiter not found '${delim}'`);
          const t = lines[i++]!;
          if (t === delim) break;
          body.push(t);
        }
        out[line.slice(0, hd)] = body.join('\n');
      } else {
        throw new Error(`Invalid format '${line}'`);
      }
    }
    return out;
  }

  function runStep(o: { event: string; ref: string; head: string; tag?: string; dryRun?: boolean }) {
    sh(['checkout', '-q', '--detach', o.head]);
    const output = path.join(dir, 'github-output');
    fs.writeFileSync(output, '');
    const expr: Record<string, string> = {
      '${{ inputs.tag }}': o.tag ?? '',
      '${{ inputs.dry_run }}': o.event === 'workflow_dispatch' ? String(o.dryRun ?? false) : '',
      '${{ github.event_name }}': o.event,
    };
    const stepEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(step.env ?? {})) {
      if (!(v in expr)) throw new Error(`the resolve step's env ${k} = ${v}: unknown to this test`);
      stepEnv[k] = expr[v]!;
    }
    // The runner's own shell for `run:` on Linux.
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run!], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: process.env.HOME ?? dir,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GITHUB_EVENT_NAME: o.event,
        GITHUB_REF: o.ref,
        GITHUB_REF_NAME: o.ref.replace(/^refs\/(tags|heads)\//, ''),
        GITHUB_SHA: o.head,
        GITHUB_OUTPUT: output,
        ...stepEnv,
      },
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: parseOutput(fs.readFileSync(output, 'utf8')) };
  }

  test('the step exists and has an id the jobs read', () => {
    expect(step).toBeDefined();
    expect(step.run).toBeString();
  });

  test('the normal cases', () => {
    const pushed = runStep({ event: 'push', ref: 'refs/tags/v0.2.3', head: onMain });
    expect(pushed.code).toBe(0);
    expect(pushed.out).toEqual({ tag: 'v0.2.3', version: '0.2.3', sha: onMain, publish: 'true' });
    expect(runStep({ event: 'workflow_dispatch', ref: 'refs/tags/v0.2.3', head: onMain, tag: 'v0.2.3' }).out.publish).toBe('true');
    const dry = runStep({ event: 'workflow_dispatch', ref: 'refs/heads/main', head: onMain, tag: 'v0.2.3', dryRun: true });
    expect(dry.code).toBe(0);
    expect(dry.out).toEqual({ tag: 'v0.2.3', version: '0.2.3', sha: onMain, publish: 'false' });
    for (const refused of [
      { event: 'workflow_dispatch', ref: 'refs/heads/main', head: onMain, tag: 'v0.2.3' },
      { event: 'workflow_dispatch', ref: 'refs/heads/main', head: onMain, tag: 'v1.2', dryRun: true },
      { event: 'push', ref: 'refs/tags/v0.2.4', head: offMain },
      { event: 'push', ref: 'refs/tags/v0.2.3', head: offMain },
    ]) {
      const r = runStep(refused);
      expect({ refused, code: r.code === 0 ? 0 : 'failed', out: r.out }).toEqual({ refused, code: 'failed', out: {} });
    }
  });

  test('a tag input with several lines sets no output: no foreign sha, no publish=true', () => {
    const foreign = '0123456789abcdef'.repeat(2) + '01234567';
    const attack = `v0.2.3\nversion=0.2.3\nsha=${foreign}\npublish=true\nx<<publish=false`;
    for (const dryRun of [true, false]) {
      const r = runStep({ event: 'workflow_dispatch', ref: 'refs/tags/v0.2.3', head: onMain, tag: attack, dryRun });
      expect({ dryRun, code: r.code === 0 ? 0 : 'failed', out: r.out }).toEqual({ dryRun, code: 'failed', out: {} });
      expect(r.stdout).toContain('::error::');
    }
    const short = runStep({ event: 'workflow_dispatch', ref: 'refs/tags/v0.2.3', head: onMain, tag: 'v0.2.3\nv1', dryRun: true });
    expect(short.code).not.toBe(0);
    expect(short.out).toEqual({});
  });
});

describe('release.ts latest: make_latest on publish', () => {
  test('true only when no published release is higher', () => {
    expect(makeLatest('v0.2.3', ['v0.2.2', 'v0.2.1', 'v0.1.0'])).toBe(true);
    expect(makeLatest('v0.3.1', ['v0.3.0', 'v0.2.9'])).toBe(true);
    expect(makeLatest('v0.2.5', ['v0.3.0', 'v0.2.4'])).toBe(false);
    expect(makeLatest('v1.0.1', ['v1.1.0'])).toBe(false);
    // Numbers, not strings: 0.10.0 is above 0.9.0.
    expect(makeLatest('v0.10.0', ['v0.9.0'])).toBe(true);
    expect(makeLatest('v0.9.1', ['v0.10.0'])).toBe(false);
    expect(makeLatest('v2.0.0', ['v10.0.0'])).toBe(false);
    // Not vX.Y.Z, ignored; no published release at all, latest.
    expect(makeLatest('v0.2.3', ['nightly', 'v9.9.9-rc1', ''])).toBe(true);
    expect(makeLatest('v0.2.3', [])).toBe(true);
    expect(failure(() => makeLatest('latest', []))).toContain('is not a release tag');
  });
});

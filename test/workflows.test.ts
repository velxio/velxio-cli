import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

/**
 * The release machinery is only as good as the YAML that runs it, and
 * nothing else would notice a flag dropped from a compile line or a step
 * that overwrites a published asset. These tests read the files.
 */

const ROOT = path.join(import.meta.dir, '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  if?: string;
}

interface Job {
  name?: string;
  needs?: string | string[];
  if?: string;
  outputs?: Record<string, string>;
  env?: Record<string, unknown>;
  'runs-on'?: string;
  environment?: string | { name: string };
  permissions?: Record<string, string> | string;
  strategy?: { matrix?: { include?: Array<Record<string, string>> } };
  steps?: Step[];
}

interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string> | string;
  jobs: Record<string, Job>;
}

function workflowFiles(): string[] {
  return fs.readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f)).sort();
}

function load(file: string): Workflow {
  return parseYaml(fs.readFileSync(path.join(WORKFLOWS, file), 'utf8')) as Workflow;
}

function needsOf(job: Job): string[] {
  return job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];
}

/** The shell commands of a script, one per entry, with `\` continuations joined and comments dropped. */
function commands(script: string): string[] {
  return script
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/** Every place a binary is compiled: workflow run steps, package.json scripts, scripts/. */
function compileCommands(): Array<{ where: string; command: string }> {
  const found: Array<{ where: string; command: string }> = [];
  const isCompile = (c: string) => /--compile(?![-\w])/.test(c) || /\bcompile\s*:/.test(c);
  for (const file of workflowFiles()) {
    for (const [jobId, job] of Object.entries(load(file).jobs)) {
      for (const step of job.steps ?? []) {
        for (const c of commands(step.run ?? '')) if (isCompile(c)) found.push({ where: `${file} ${jobId}`, command: c });
      }
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  for (const [name, script] of Object.entries(pkg.scripts)) if (isCompile(script)) found.push({ where: `package.json ${name}`, command: script });
  for (const file of fs.readdirSync(path.join(ROOT, 'scripts'))) {
    const text = fs.readFileSync(path.join(ROOT, 'scripts', file), 'utf8');
    for (const c of commands(text)) if (/\bbun\s+build\b/.test(c) && isCompile(c)) found.push({ where: `scripts/${file}`, command: c });
    // The JS API (Bun.build) has the same switches under other names; nothing uses it today.
    if (/\bBun\.build\s*\(/.test(text)) found.push({ where: `scripts/${file}`, command: 'Bun.build(' });
  }
  return found;
}

const RELEASE = load('release.yml');
const releaseText = fs.readFileSync(path.join(WORKFLOWS, 'release.yml'), 'utf8');

describe('C1: no compiled binary reads .env or bunfig.toml', () => {
  test('every compile command carries --no-compile-autoload-dotenv and --no-compile-autoload-bunfig', () => {
    const found = compileCommands();
    // Not vacuous: the release, ci and the package script each compile.
    expect(found.filter((f) => f.where.startsWith('release.yml')).length).toBeGreaterThanOrEqual(1);
    expect(found.filter((f) => f.where.startsWith('ci.yml')).length).toBeGreaterThanOrEqual(1);
    expect(found.filter((f) => f.where === 'package.json build').length).toBe(1);
    const missing = found.filter((f) => !f.command.includes('--no-compile-autoload-dotenv') || !f.command.includes('--no-compile-autoload-bunfig'));
    expect(missing).toEqual([]);
  });

  test('nothing turns any autoload on: workflows, package.json, scripts/', () => {
    // Any positive --compile-autoload-* flag, not only the two that default
    // to on: Bun 1.4.2 also has --compile-autoload-tsconfig and
    // --compile-autoload-package-json (runtime file reads, off by default).
    const positive = /(?<!no-)compile-autoload-[a-z-]+/;
    const files = [
      ...workflowFiles().map((f) => path.join(WORKFLOWS, f)),
      path.join(ROOT, 'package.json'),
      ...fs.readdirSync(path.join(ROOT, 'scripts')).map((f) => path.join(ROOT, 'scripts', f)),
    ];
    expect(files.some((f) => f.includes(`${path.sep}scripts${path.sep}`))).toBe(true);
    for (const file of files) {
      const hit = fs.readFileSync(file, 'utf8').match(positive)?.[0] ?? null;
      expect({ file: path.relative(ROOT, file), hit }).toEqual({ file: path.relative(ROOT, file), hit: null });
    }
  });

  test('ci.yml smokes the binary it compiled, autoload checks included', () => {
    const steps = load('ci.yml').jobs.test!.steps!.map((s) => s.run ?? '').join('\n');
    expect(steps).toContain('scripts/smoke-compiled.ts --binary dist/velxio-cli');
  });
});

describe('C2: a release that cannot change once published', () => {
  test('no workflow overwrites an asset or swallows a failure', () => {
    for (const f of workflowFiles()) {
      const text = fs.readFileSync(path.join(WORKFLOWS, f), 'utf8');
      expect({ f, clobber: text.includes('--clobber') }).toEqual({ f, clobber: false });
      expect({ f, swallowed: /\|\|\s*true\b/.test(text) }).toEqual({ f, swallowed: false });
      expect({ f, continueOnError: /continue-on-error:\s*true/.test(text) }).toEqual({ f, continueOnError: false });
    }
  });

  test('a v* tag starts it; by hand only with a tag, an override and a dry run', () => {
    expect(RELEASE.on.push).toEqual({ tags: ['v*'] });
    const inputs = (RELEASE.on.workflow_dispatch as { inputs: Record<string, { type?: string; default?: unknown }> }).inputs;
    expect(Object.keys(inputs).sort()).toEqual(['allow_stale_snapshot', 'dry_run', 'tag']);
    expect(inputs.allow_stale_snapshot!.default).toBe(false);
    expect(inputs.dry_run!.default).toBe(false);
  });

  test('verify, build, smoke, draft, publish, in that order', () => {
    expect(Object.keys(RELEASE.jobs)).toEqual(['verify', 'build', 'smoke', 'draft', 'publish']);
    expect(needsOf(RELEASE.jobs.build!)).toContain('verify');
    expect(needsOf(RELEASE.jobs.smoke!)).toContain('build');
    expect(needsOf(RELEASE.jobs.draft!)).toContain('smoke');
    expect(needsOf(RELEASE.jobs.publish!)).toEqual(expect.arrayContaining(['smoke', 'draft']));
  });

  test('verify checks the tag against package.json, runs the tests and the snapshot gate', () => {
    const run = RELEASE.jobs.verify!.steps!.map((s) => s.run ?? '').join('\n');
    expect(run).toContain('scripts/release.ts check-tag');
    expect(run).toContain('bun test');
    expect(run).toContain('tsc --noEmit');
    expect(run).toContain('update-snapshot.ts --check');
    // The tag, the commit and the mode come from release.ts resolve (its
    // tests run this very step), and the jobs read them from that step.
    const what = RELEASE.jobs.verify!.steps!.find((s) => s.id === 'what')!;
    expect(what.run!.trim()).toBe('bun scripts/release.ts resolve');
    expect(RELEASE.jobs.verify!.outputs).toEqual({
      tag: '${{ steps.what.outputs.tag }}',
      version: '${{ steps.what.outputs.version }}',
      sha: '${{ steps.what.outputs.sha }}',
      publish: '${{ steps.what.outputs.publish }}',
    });
  });

  test('drafting, attesting and publishing also need the event itself to allow it, not only verify\'s output', () => {
    // A dry run (or an output forged through GITHUB_OUTPUT) must not reach a
    // draft, an attestation or the release environment.
    const guard = /github\.event_name == 'push' \|\| !inputs\.dry_run/;
    expect(RELEASE.jobs.draft!.if).toMatch(guard);
    expect(RELEASE.jobs.publish!.if).toMatch(guard);
    const attest = RELEASE.jobs.build!.steps!.find((s) => (s.uses ?? '').startsWith('actions/attest-build-provenance@'))!;
    expect(attest.if).toMatch(guard);
  });

  test('the draft is created only when the tag points at the commit that was built', () => {
    const steps = RELEASE.jobs.draft!.steps!;
    const check = steps.findIndex((s) => /git rev-parse --verify "refs\/tags\/\$TAG\^\{commit\}"/.test(s.run ?? '') && (s.run ?? '').includes('"$SHA"'));
    const create = steps.findIndex((s) => (s.run ?? '').includes('gh release create'));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(check).toBeLessThan(create);
    expect(RELEASE.jobs.draft!.env).toMatchObject({ SHA: '${{ needs.verify.outputs.sha }}' });
    const checkout = steps.find((s) => (s.uses ?? '').startsWith('actions/checkout@'))!;
    expect(checkout.with).toMatchObject({ ref: '${{ needs.verify.outputs.sha }}', 'fetch-depth': 0 });
  });

  test('make_latest is computed, never hard-coded: an older line\'s patch does not become latest', () => {
    const run = RELEASE.jobs.publish!.steps!.map((s) => s.run ?? '').join('\n');
    expect(run).toContain('scripts/release.ts latest "$TAG"');
    expect(run).toMatch(/make_latest="\$MAKE_LATEST"/);
    expect(releaseText).not.toMatch(/make_latest=(true|legacy)\b/);
  });

  test('the build attests provenance and publishes the snapshot and SHA256SUMS as assets', () => {
    const build = RELEASE.jobs.build!;
    expect(build.permissions).toMatchObject({ 'id-token': 'write', attestations: 'write' });
    expect(build.steps!.some((s) => (s.uses ?? '').startsWith('actions/attest-build-provenance@'))).toBe(true);
    const run = build.steps!.map((s) => s.run ?? '').join('\n');
    expect(run).toContain('out/capabilities-snapshot.json');
    expect(run).toContain('SHA256SUMS');
    for (const target of ['bun-linux-x64', 'bun-linux-arm64', 'bun-darwin-x64', 'bun-darwin-arm64', 'bun-windows-x64']) expect(run).toContain(target);
  });

  test('the smoke starts every published binary on its own system', () => {
    const legs = RELEASE.jobs.smoke!.strategy!.matrix!.include!;
    expect(legs.map((l) => l.asset).sort()).toEqual(['Linux_64bit', 'Linux_ARM64', 'Windows_64bit', 'macOS_64bit', 'macOS_ARM64']);
    const runner = Object.fromEntries(legs.map((l) => [l.asset, l.runner]));
    expect(runner.Linux_64bit).toMatch(/^ubuntu-/);
    expect(runner.Linux_ARM64).toMatch(/^ubuntu-.*-arm$/);
    expect(runner.macOS_ARM64).toMatch(/^macos-\d+$/);
    expect(runner.macOS_64bit).toMatch(/^macos-.*intel$/);
    expect(runner.Windows_64bit).toMatch(/^windows-/);
    const run = RELEASE.jobs.smoke!.steps!.map((s) => s.run ?? '').join('\n');
    expect(run).toContain('scripts/smoke-compiled.ts');
    expect(run).toContain('--download-dir');
  });

  test('only a draft is created; publishing happens once, behind the release environment', () => {
    const draftRun = RELEASE.jobs.draft!.steps!.map((s) => s.run ?? '').join('\n');
    expect(draftRun).toMatch(/gh release create "\$TAG" --draft/);
    const publish = RELEASE.jobs.publish!;
    const env = typeof publish.environment === 'string' ? publish.environment : publish.environment?.name;
    expect(env).toBe('release');
    // The draft flag goes off in exactly one place, and it is the protected job.
    const flips = Object.entries(RELEASE.jobs).filter(([, j]) => (j.steps ?? []).some((s) => /draft=false|--draft=false/.test(s.run ?? '')));
    expect(flips.map(([id]) => id)).toEqual(['publish']);
    expect(releaseText).not.toMatch(/gh release (upload|edit|delete)\b/);
  });

  test('write access only where it is needed, and the workflow token default is read', () => {
    expect(RELEASE.permissions).toEqual({ contents: 'read' });
    const writers = Object.entries(RELEASE.jobs).filter(([, j]) => typeof j.permissions === 'object' && j.permissions.contents === 'write').map(([id]) => id);
    expect(writers.sort()).toEqual(['draft', 'publish']);
  });
});

describe('every workflow', () => {
  test('actions are pinned to a full commit sha', () => {
    for (const f of workflowFiles()) {
      for (const job of Object.values(load(f).jobs)) {
        for (const step of job.steps ?? []) {
          if (step.uses) expect({ f, uses: step.uses, pinned: /@[0-9a-f]{40}$/.test(step.uses) }).toEqual({ f, uses: step.uses, pinned: true });
        }
      }
    }
  });

  test('no input or event text is pasted into a shell script', () => {
    for (const f of workflowFiles()) {
      for (const job of Object.values(load(f).jobs)) {
        for (const step of job.steps ?? []) {
          expect({ f, step: step.name ?? step.run?.slice(0, 40), bad: /\$\{\{\s*(inputs|github\.event|github\.head_ref)/.test(step.run ?? '') }).toEqual({
            f,
            step: step.name ?? step.run?.slice(0, 40),
            bad: false,
          });
        }
      }
    }
  });
});

describe('C22: the installers are tested where they run, before a merge serves them', () => {
  const CI = load('ci.yml');
  const job = CI.jobs.installers as Job & { strategy?: { matrix?: { os?: string[] } } };
  const steps = (job?.steps ?? []) as Array<Step & { shell?: string }>;

  test('ci.yml runs them on every pull request, on Linux, macOS and Windows', () => {
    expect(Object.keys(CI.on)).toContain('pull_request');
    expect(job).toBeDefined();
    expect([...(job.strategy?.matrix?.os ?? [])].sort()).toEqual(['macos-latest', 'ubuntu-latest', 'windows-latest']);
    expect(job['runs-on']).toBe('${{ matrix.os }}');
  });

  test('install.sh off Windows; install.ps1 in both PowerShell editions on Windows', () => {
    const sh = steps.filter((s) => /scripts\/test-install\.sh/.test(s.run ?? ''));
    expect(sh.length).toBeGreaterThanOrEqual(1);
    for (const s of sh) expect(s.if).toBe("runner.os != 'Windows'");
    const ps = steps.filter((s) => /scripts\/test-install\.ps1/.test(s.run ?? ''));
    expect(ps.map((s) => s.shell).sort()).toEqual(['powershell', 'pwsh']);
    for (const s of ps) expect(s.if).toBe("runner.os == 'Windows'");
  });
});

describe('C3: the snapshot, refreshed by pull request, checked at release', () => {
  const SNAP = load('snapshot.yml');
  const snapText = fs.readFileSync(path.join(WORKFLOWS, 'snapshot.yml'), 'utf8');

  test('weekly and by hand', () => {
    const schedule = SNAP.on.schedule as Array<{ cron: string }>;
    expect(schedule).toHaveLength(1);
    // minute hour * * one-day-of-week: once a week.
    expect(schedule[0]!.cron).toMatch(/^\d+ \d+ \* \* [0-6]$/);
    expect('workflow_dispatch' in SNAP.on).toBe(true);
  });

  test('it compares, refreshes and opens a pull request, and never merges one', () => {
    const run = Object.values(SNAP.jobs).flatMap((j) => (j.steps ?? []).map((s) => s.run ?? '')).join('\n');
    expect(run).toContain('update-snapshot.ts --check');
    expect(run).toContain('gh pr create');
    expect(run).not.toMatch(/gh pr merge|--auto\b|--admin\b/);
    expect(run).not.toMatch(/git push[^\n]*\bmain\b/);
    expect(snapText).not.toContain('enablePullRequestAutoMerge');
  });

  test('the release gate fails on a different snapshot unless the emergency input says otherwise', () => {
    const gate = RELEASE.jobs.verify!.steps!.find((s) => (s.run ?? '').includes('update-snapshot.ts --check'))!;
    expect(gate.env).toMatchObject({ ALLOW_STALE: '${{ inputs.allow_stale_snapshot }}', CAPABILITIES_URL: '${{ vars.VELXIO_CAPABILITIES_URL }}' });
    expect(gate.run).toContain('exit 1');
  });
});

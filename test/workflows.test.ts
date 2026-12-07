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

  test('nothing turns the autoload back on', () => {
    for (const f of workflowFiles()) {
      const text = fs.readFileSync(path.join(WORKFLOWS, f), 'utf8');
      expect(text).not.toMatch(/(?<!no-)compile-autoload-(dotenv|bunfig)/);
    }
    expect(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).not.toMatch(/(?<!no-)compile-autoload-(dotenv|bunfig)/);
  });

  test('ci.yml smokes the binary it compiled, autoload checks included', () => {
    const steps = load('ci.yml').jobs.test!.steps!.map((s) => s.run ?? '').join('\n');
    expect(steps).toContain('scripts/smoke-compiled.ts --binary dist/velxio-cli');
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
});

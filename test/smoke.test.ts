import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkAutoload, checkLintAsks, checkSums } from '../scripts/smoke-compiled.ts';

const CLI = path.join(import.meta.dir, '..', 'src', 'cli.ts');

/**
 * scripts/smoke-compiled.ts is what stands between a compiled binary that
 * reads .env and bunfig.toml and a release. These tests keep it honest
 * without compiling anything: `bun src/cli.ts` started in a directory reads
 * that directory's .env and bunfig.toml exactly as a binary compiled without
 * --no-compile-autoload-dotenv --no-compile-autoload-bunfig does, and the
 * same command with --no-env-file and a config file from elsewhere reads
 * neither. ci.yml and release.yml run the check itself on the real binaries.
 */
describe('the compiled-binary smoke', () => {
  test('the autoload check fails on a CLI that reads .env and bunfig.toml from its working directory', async () => {
    const failures = await checkAutoload([process.execPath, CLI]);
    const text = failures.join('\n');
    expect(text).toContain('the bunfig.toml preload ran on `version`');
    expect(text).toContain('a token from .env was used');
    expect(text).toContain('the server named in .env received');
  });

  test('the autoload check passes on a CLI that reads neither', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-smoke-cfg-'));
    try {
      const emptyConfig = path.join(dir, 'bunfig.toml');
      fs.writeFileSync(emptyConfig, '');
      expect(await checkAutoload([process.execPath, '--no-env-file', `--config=${emptyConfig}`, CLI])).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the lint check asks the stub about a board no built-in list has, and --offline does not', async () => {
    expect(await checkLintAsks([process.execPath, '--no-env-file', CLI])).toEqual([]);
  });

  test('SHA256SUMS must list every asset with its hash', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-smoke-sums-'));
    try {
      fs.writeFileSync(path.join(dir, 'a'), 'alpha');
      fs.writeFileSync(path.join(dir, 'b'), 'beta');
      const hash = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');
      fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${hash('alpha')}  a\n${hash('beta')}  b\n`);
      expect(checkSums(dir)).toEqual([]);
      fs.writeFileSync(path.join(dir, 'b'), 'beta, changed after the sums were written');
      expect(checkSums(dir)).toEqual(['sums: b does not match its SHA256SUMS line']);
      fs.writeFileSync(path.join(dir, 'c'), 'not listed');
      expect(checkSums(dir)).toContain('sums: c is not listed in SHA256SUMS');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

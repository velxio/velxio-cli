import path from 'node:path';
import { CliError, EXIT } from '../errors.ts';
import { resolveServer, resolveToken } from '../credentials.ts';
import { startQueuedSession } from '../client/queue.ts';
import type { Session } from '../client/ws.ts';
import { VERSION } from '../version.ts';
import type { Output } from '../ui/types.ts';
import { makeRenderer, reportError, type CommonOptions } from './common.ts';
import { prepareRunAsking } from './boardGate.ts';

export interface RunOptions extends CommonOptions {
  elf?: string;
  firmware?: string;
  diagramFile?: string;
  projectFile?: string;
  scenario?: string;
  expectText?: string;
  failText?: string;
  timeout: number;
  timeoutExitCode: number;
  interactive?: boolean;
  serialLogFile?: string;
  screenshotPart?: string;
  screenshotTime?: number;
  screenshotFile?: string;
  screenshotTolerance?: number;
  vcdFile?: string;
  allowUnsupported?: boolean;
  /** Seconds to wait for room when the service refuses the run for now. */
  queueTimeout?: number;
}

export interface RunIo {
  out: Output;
  stdin?: AsyncIterable<Uint8Array> | null;
  stdinIsTTY: boolean;
  env?: NodeJS.ProcessEnv;
  /** cli.ts binds Ctrl-C to the session it gets here. */
  onSession?: (s: Session) => void;
}

export async function runCommand(dirArg: string, opts: RunOptions, io: RunIo): Promise<number> {
  const r = makeRenderer(opts, io.out);
  const env = io.env ?? process.env;
  try {
    if (opts.vcdFile) {
      throw new CliError('--vcd-file is not supported yet (arrives in phase 4)', { exitCode: EXIT.CONFIG, code: 'feature_unsupported', hints: ['drop --vcd-file to run without a VCD trace'] });
    }
    const token = resolveToken(opts.token, env, opts.server);
    const server = resolveServer(opts.server, env);
    const prepared = await prepareRunAsking(dirArg, {
      diagramFile: opts.diagramFile,
      projectFile: opts.projectFile,
      firmware: opts.firmware,
      elf: opts.elf,
      scenario: opts.scenario,
      expectText: opts.expectText,
      failText: opts.failText,
      timeout: opts.timeout,
      interactive: !!opts.interactive,
      screenshotPart: opts.screenshotPart,
      screenshotTime: opts.screenshotTime,
      screenshotFile: opts.screenshotFile,
      screenshotTolerance: opts.screenshotTolerance,
      allowUnsupported: !!opts.allowUnsupported,
      source: env.VELXIO_CLI_SOURCE === 'action' ? 'action' : 'cli',
      requireFirmware: true,
    }, { server: () => server });
    for (const w of prepared.warnings) r.warning(w, 'cli');
    if (!prepared.request.create.plan.length && !opts.failText && !opts.interactive) {
      r.warning({ code: 'nothing_to_check', message: 'no --expect-text, --fail-text or scenario: the run only prints the serial output and ends as a timeout (--timeout-exit-code 0 makes that exit 0)' }, 'cli');
    }
    if (opts.interactive && !io.stdinIsTTY) r.warning({ code: 'interactive_no_tty', message: '--interactive without a terminal: stdin is forwarded until it closes' }, 'cli');
    if (opts.interactive && prepared.request.create.plan.some((s) => s.kind === 'write-serial')) {
      r.note('interactive input and scenario write-serial steps share the primary UART in arrival order');
    }
    const serialLogFile = opts.serialLogFile ? path.resolve(prepared.project.dir, opts.serialLogFile) : null;
    const session = startQueuedSession(prepared.request, {
      queueTimeoutMs: opts.queueTimeout === undefined ? undefined : opts.queueTimeout * 1000,
      server,
      token,
      cliVersion: VERSION,
      timeoutExitCode: opts.timeoutExitCode,
      interactive: !!opts.interactive,
      serialLogFile,
      outputDir: prepared.project.dir,
      renderer: r,
      projectSummary: prepared.summary,
      stdin: opts.interactive ? io.stdin ?? null : null,
    });
    io.onSession?.(session);
    return await session.done;
  } catch (err) {
    return reportError(err, r);
  }
}

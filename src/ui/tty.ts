import type { LogMsg, RunAccepted, RunEnd, RunRejected, RunStateMsg, ScreenshotMsg, StepMsg, Welcome } from '../protocol/messages.ts';
import type { Warning } from '../errors.ts';
import { fmtMinutes, fmtSimMs, fmtSimUs, type Output, type ProjectSummary, type Renderer } from './types.ts';

/**
 * Human transcript. Serial bytes go to stdout untouched; everything else is
 * a status line on stderr. `quiet` keeps only serial, errors and the final
 * verdict line (a wrapper still learns PASS or FAIL and the run URL).
 */
export class TtyRenderer implements Renderer {
  readonly json = false;
  private lastState: string | null = null;
  private lastQueuePos: number | null = null;
  /** The last serial byte printed did not end its line. */
  private midLine = false;

  constructor(
    private readonly out: Output,
    private readonly quiet = false,
  ) {}

  /** Serial and status share a terminal: a status line starts its own line. */
  private err(text: string): void {
    this.out.stderr(this.midLine ? `\n${text}` : text);
    this.midLine = false;
  }

  private line(text: string): void {
    if (!this.quiet) this.err(text + '\n');
  }

  welcome(w: Welcome, cliVersion: string): void {
    const m = w.minutes as Partial<Welcome['minutes']> | null | undefined;
    if (!m || typeof m !== 'object') {
      this.line(`velxio-cli ${cliVersion} · plan ${w.plan}`);
      return;
    }
    const resets = typeof m.resets_at === 'string' && m.resets_at ? ` (resets ${m.resets_at.slice(0, 10)})` : '';
    this.line(`velxio-cli ${cliVersion} · plan ${w.plan} · ${fmtMinutes(m.remaining_ms ?? 0)} of ${fmtMinutes(m.cap_ms ?? 0)} min left${resets}`);
  }

  project(p: ProjectSummary): void {
    const fw = p.firmwareLabel ? ` · firmware ${p.firmwareLabel}` : '';
    const steps = p.steps ? ` · ${p.steps} step${p.steps === 1 ? '' : 's'}` : '';
    this.line(`project ${p.name} (${p.boardKind}, ${p.partCount} part${p.partCount === 1 ? '' : 's'})${fw}${steps}`);
  }

  accepted(a: RunAccepted): void {
    this.lastState = 'queued';
    this.lastQueuePos = a.queue_position;
    this.line(`run ${a.run_id} queued (position ${a.queue_position}) · budget ${fmtSimMs(a.budget_ms).replace(/\.(\d)0 s$/, '.$1 s')} simulated`);
  }

  state(s: RunStateMsg): void {
    if (s.state === this.lastState && (s.queue_position ?? null) === this.lastQueuePos) return;
    this.lastState = s.state;
    this.lastQueuePos = s.queue_position ?? null;
    if (s.state === 'queued') this.line(`queued (position ${s.queue_position ?? '?'})`);
    else if (s.state === 'loading') this.line('loading');
    else if (s.state === 'running') this.line('running');
  }

  serial(_boardId: string, bytes: Uint8Array): void {
    this.out.stdout(bytes);
    if (bytes.length) this.midLine = bytes[bytes.length - 1] !== 0x0a;
  }

  step(s: StepMsg, description: string): void {
    const tag = s.ok ? 'ok  ' : 'FAIL';
    const detail = s.detail ? `: ${s.detail}` : '';
    this.line(`${tag} ${description} at ${fmtSimUs(s.sim_us)}${detail}`);
  }

  screenshot(s: ScreenshotMsg, savedTo: string | null): void {
    const where = savedTo ?? '(not saved)';
    const kind = s.kind === 'diff' ? 'diff ' : 'shot ';
    this.line(`${kind}${s.part_id} -> ${where} (${fmtSimUs(s.sim_us)})`);
  }

  warning(w: Warning): void {
    this.line(`warning: ${w.message}${w.code && !w.message.includes(w.code) ? ` [${w.code}]` : ''}`);
  }

  log(l: LogMsg): void {
    this.line(`[${l.level}] ${l.message}`);
  }

  end(e: RunEnd, exitCode: number): void {
    // A frame may lack the reason or a number: print what is there, '-' for a missing number.
    const why = typeof e.reason === 'string' && e.reason ? e.reason : null;
    const tag = (h: string) => (why ? `${h} (${why})` : h);
    const head =
      e.status === 'passed' ? 'PASS' :
      e.status === 'failed' ? tag('FAIL') :
      e.status === 'timeout' ? 'TIMEOUT' :
      e.status === 'limit' ? `LIMIT (${why ?? 'wall_limit'})` :
      e.status === 'cancelled' ? tag('CANCELLED') :
      e.status === 'lost' ? tag('LOST') :
      tag('ERROR');
    const n = (v: unknown, f: (x: number) => string) => (typeof v === 'number' && Number.isFinite(v) ? f(v) : '-');
    const detail = e.reason_detail ? ` ${e.reason_detail} ·` : '';
    const sim = n(e.sim_ms, fmtSimMs);
    const when = e.status === 'timeout' ? `after ${sim} simulated` : `in ${sim} simulated`;
    const billed = `billed ${n(e.billed_ms, (ms) => `${Math.round(ms / 1000)} s`)}`;
    const wall = n(e.wall_ms, (ms) => `${(ms / 1000).toFixed(1)} s`);
    const url = e.run_url ? ` · ${e.run_url}` : '';
    this.err(`${head}${detail} ${when} (${wall} wall) · ${billed}${url} · exit ${exitCode}\n`);
  }

  rejected(r: RunRejected, exitCode: number): void {
    this.err(`rejected (${r.code}): ${r.message}\n`);
    for (const h of r.hints ?? []) this.err(`  hint: ${h}\n`);
    if (r.detail && Object.keys(r.detail).length) this.err(`  detail: ${JSON.stringify(r.detail)}\n`);
    this.err(`exit ${exitCode}\n`);
  }

  error(message: string, hints: string[], code: string, exitCode: number): void {
    this.err(`error${code && code !== 'config' ? ` (${code})` : ''}: ${message}\n`);
    for (const h of hints) this.err(`  hint: ${h}\n`);
    this.err(`exit ${exitCode}\n`);
  }

  note(text: string): void {
    this.line(text);
  }

  info(text: string): void {
    this.out.stdout(text + '\n');
  }
}

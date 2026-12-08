import os from 'node:os';
import { CliError, EXIT } from '../errors.ts';

const HTTP_TIMEOUT_MS = 15_000;

/**
 * `velxio-cli/0.2.4 (linux; x64; cli)`, sent on every HTTP request and on the
 * WebSocket upgrade so the server can tell versions, systems and the GitHub
 * Action apart. `action` when VELXIO_CLI_SOURCE=action (the Action sets it),
 * the same rule as run.create's options.source.
 */
export function userAgent(cliVersion: string, env: NodeJS.ProcessEnv = process.env): string {
  const source = env.VELXIO_CLI_SOURCE === 'action' ? 'action' : 'cli';
  return `velxio-cli/${cliVersion} (${os.platform()}; ${os.arch()}; ${source})`;
}

/** A site path ("/account/ci") or a full URL, made absolute against the configured server. */
export function siteUrl(server: string, u: string): string {
  try {
    return new URL(u, server).toString();
  } catch {
    return u;
  }
}

/** The hint under a refused token (HTTP 401, close 4401). */
export function tokenRefusedHint(server: string): string {
  return `check VELXIO_CLI_TOKEN, or mint a new token at ${siteUrl(server, '/account/ci')}`;
}

const PLAN_LABELS: Record<string, string> = { no_ai: 'No AI', maker: 'Maker', pro: 'Pro' };
const PLANS_WITH_CI = ['No AI', 'Maker', 'Pro'];
const PRICING_PATH = '/pricing?from=ci';

/** A `plans_with_ci` entry: a plan id ("no_ai"), a label ("No AI"), or {label|name|id}. */
function planLabel(p: unknown): string | null {
  if (typeof p === 'string') {
    const s = p.trim();
    return s ? (PLAN_LABELS[s.toLowerCase()] ?? s) : null;
  }
  if (p && typeof p === 'object') {
    const o = p as Record<string, unknown>;
    for (const key of ['label', 'name']) if (typeof o[key] === 'string' && (o[key] as string).trim()) return (o[key] as string).trim();
    return planLabel(o.id);
  }
  return null;
}

function orList(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

/**
 * The hint under a plan without CI (HTTP 402, close 4402). The 402 body may
 * name the plans that include CI (`plans_with_ci`) and where to get one
 * (`upgrade_url`, absolute or a site path); without them (older servers, a
 * close that has no body) the CLI names No AI, Maker and Pro and
 * <server>/pricing?from=ci.
 *
 * `afterLogin` is the sign-in case: no token was minted, so the user signs in
 * again after upgrading. Everywhere else the request carried a token, and a
 * plan that lapses does not revoke it: the same token works once the plan is
 * active (in the GitHub Action it is a repository secret, so a new login
 * there would only mint a token nobody uses).
 */
export function planRequiredHint(server: string, body: unknown = null, opts: { afterLogin?: boolean } = {}): string {
  const b = (body ?? {}) as Record<string, unknown>;
  const d = (b.detail && typeof b.detail === 'object' ? b.detail : b) as Record<string, unknown>;
  const named = Array.isArray(d.plans_with_ci) ? d.plans_with_ci.map(planLabel).filter((p): p is string => p !== null) : [];
  const url = typeof d.upgrade_url === 'string' && d.upgrade_url.trim() ? d.upgrade_url.trim() : PRICING_PATH;
  const then = opts.afterLogin ? ', then run velxio-cli login again' : '; this token works once the plan is active';
  return `CI needs ${orList(named.length ? named : PLANS_WITH_CI)}: ${siteUrl(server, url)}${then}`;
}

/** FastAPI puts the reason in `detail` (a string, or the 402 body's object). */
function errorDetail(body: unknown): string {
  const b = (body ?? {}) as Record<string, unknown>;
  const d = b.detail ?? b.error;
  if (typeof d === 'string') return d;
  if (d && typeof d === 'object' && typeof (d as Record<string, unknown>).error === 'string') return (d as Record<string, string>).error!;
  return '';
}

/**
 * Bearer GET against the API (whoami, capabilities, the handshake
 * diagnosis); maps HTTP status to exit codes: 401/402 exit 3, anything else
 * and the network exit 5. `code` tells the cases apart for the caller.
 */
export async function apiGet(server: string, pathname: string, token: string | null, cliVersion: string): Promise<unknown> {
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': userAgent(cliVersion), 'X-Velxio-Cli-Version': cliVersion };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${server}${pathname}`, { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (err) {
    throw new CliError(`cannot reach ${server}: ${(err as Error).message}`, {
      exitCode: EXIT.SERVER,
      code: 'connect',
      hints: [`is ${server} reachable? (--server, VELXIO_CLI_SERVER)`],
    });
  }
  if (res.status === 401 || res.status === 402) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // no body
    }
    const detail = errorDetail(body);
    const suffix = detail ? ` (${detail})` : '';
    throw new CliError(res.status === 401 ? `authentication failed${suffix}` : `plan not entitled to CI${suffix}`, {
      exitCode: EXIT.AUTH,
      code: 'auth',
      hints: res.status === 402 ? [planRequiredHint(server, body)] : [tokenRefusedHint(server)],
    });
  }
  if (!res.ok) {
    const retry = res.headers.get('retry-after');
    const code = res.status === 429 ? 'rate_limited' : res.status === 404 ? 'not_found' : 'server';
    const hints = res.status === 404 ? [`does ${server} run Velxio CI? (--server, VELXIO_CLI_SERVER)`] : [];
    throw new CliError(`${server}${pathname} answered ${res.status}${retry ? ` (retry after ${retry} s)` : ''}`, { exitCode: EXIT.SERVER, code, hints });
  }
  try {
    return await res.json();
  } catch {
    throw new CliError(`${server}${pathname} did not return JSON`, { exitCode: EXIT.SERVER, code: 'server' });
  }
}

export interface ApiReply {
  status: number;
  /** Parsed JSON, or null when the body was empty or not JSON. */
  body: unknown;
}

/**
 * Unauthenticated POST used by the device sign-in flow (1.7). It does NOT
 * map the status to an error: the flow branches on 200/402/403/410/428/429
 * itself. Only the network and a broken URL throw.
 */
export async function apiPost(server: string, pathname: string, payload: unknown, cliVersion: string, signal?: AbortSignal): Promise<ApiReply> {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(`${server}${pathname}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': userAgent(cliVersion), 'X-Velxio-Cli-Version': cliVersion },
      body: JSON.stringify(payload),
      signal: sig,
    });
  } catch (err) {
    if (signal?.aborted) throw new CliError('cancelled', { exitCode: EXIT.INTERRUPT, code: 'interrupted' });
    throw new CliError(`cannot reach ${server}: ${(err as Error).message}`, {
      exitCode: EXIT.SERVER,
      code: 'connect',
      hints: [`is ${server} reachable? (--server, VELXIO_CLI_SERVER)`],
    });
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

/** `{error}`, FastAPI's `{detail: {error}}` or `{detail: "..."}`. */
export function errorCode(body: unknown): string {
  return errorDetail(body);
}

/** A number carried either at the top level or inside FastAPI's `detail`. */
export function errorField(body: unknown, key: string): unknown {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b[key] !== undefined) return b[key];
  const d = b.detail;
  if (d && typeof d === 'object') return (d as Record<string, unknown>)[key];
  return undefined;
}

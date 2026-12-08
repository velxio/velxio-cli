/**
 * A stand-in for the Velxio CI API, for the smoke of a compiled binary
 * (scripts/smoke-compiled.ts). It is the script-driven twin of
 * test/helpers/fakeServer.ts and fakeAuth.ts, with no dependency outside Bun,
 * so every leg of the release matrix can start it with the runner's official
 * Bun (never with the binary under test). Loopback only: plain http is what
 * the CLI allows for 127.0.0.1.
 *
 * What it answers:
 *   GET  /api/pro/ci/ws             the run protocol: welcome, then `pass`
 *                                   (accepted, blobs, serial, run.end passed)
 *                                   or `quota` (run.rejected quota_exhausted)
 *   POST /api/pro/ci/auth/device    a device code
 *   POST /api/pro/ci/auth/token     pending on the first poll, the token on the second
 *   GET  /api/pro/ci/whoami         the identity, for the stub's token only
 *   GET  /api/pro/ci/capabilities   a board table with one row, STUB_LIVE_BOARD,
 *                                   ready here and in no built-in list (C4)
 *   GET  /download/<tag>/<file>     a file of `downloadDir`, for the installers
 *
 * Every request is logged, so a check can also assert that nothing arrived.
 */
import fs from 'node:fs';
import path from 'node:path';

export const STUB_TOKEN = 'vlxci_' + '5a0b'.repeat(10);
export const STUB_RUN_ID = 'r_smoke0000001';
/** A kind no built-in board list will ever have: lint must ask the stub about it. */
export const STUB_LIVE_BOARD = 'smoke-live-board';

const CAPABILITIES = {
  version: 1,
  boards: [
    { kind: STUB_LIVE_BOARD, label: 'Smoke live board', family: 'avr', engine: 'avr8js', wokwi_types: [], formats: ['hex'], status: 'ready', clock: 'sim', supported_in: null, warnings: [] },
  ],
};

export type StubMode = 'pass' | 'quota';

export interface StubRequest {
  method: string;
  path: string;
  authorization: string | null;
  cliVersion: string | null;
}

export interface StubOptions {
  /** Served under /download/<tag>/ when `tag` matches. */
  downloadDir?: string;
  tag?: string;
}

const WELCOME = {
  t: 'welcome',
  user: { id: 'u_smoke', email_masked: 'sm***@example.com' },
  plan: 'pro',
  minutes: { cap_ms: 120_000_000, used_ms: 0, remaining_ms: 120_000_000, resets_at: '2030-01-01T00:00:00Z' },
  limits: { max_firmware_bytes: 16777216, max_blob_total_bytes: 20971520, max_bundle_bytes: 2097152, max_timeout_ms: 600000, concurrency: 2, max_steps: 200, max_screenshots: 20 },
  min_cli_version: '0.1.0',
  warnings: [],
};

const WHOAMI = {
  user: WELCOME.user,
  plan: WELCOME.plan,
  minutes: WELCOME.minutes,
  limits: WELCOME.limits,
  min_cli_version: WELCOME.min_cli_version,
};

export function startStub(opts: StubOptions = {}) {
  let mode: StubMode = 'pass';
  let polls = 0;
  let seq = 0;
  const requests: StubRequest[] = [];
  const frames: Array<Record<string, unknown>> = [];
  const blobs = new Map<string, { chunks: number; got: number; bytes: number }>();
  let pendingBlob: string | null = null;

  const server = Bun.serve<{ mode: StubMode }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const authorization = req.headers.get('authorization');
      requests.push({ method: req.method, path: url.pathname, authorization, cliVersion: req.headers.get('x-velxio-cli-version') });

      if (url.pathname === '/api/pro/ci/ws') {
        if (authorization !== `Bearer ${STUB_TOKEN}`) return new Response('bad token', { status: 403 });
        if (srv.upgrade(req, { data: { mode }, headers: { 'Sec-WebSocket-Protocol': 'velxio-ci.v1' } })) return undefined;
        return new Response('expected a websocket', { status: 400 });
      }
      if (url.pathname === '/api/pro/ci/auth/device' && req.method === 'POST') {
        await req.text();
        return Response.json({
          device_code: 'd'.repeat(32),
          user_code: 'SMOK-E123',
          verification_uri: `${url.origin}/ci/device`,
          verification_uri_complete: `${url.origin}/ci/device?code=SMOK-E123`,
          expires_in: 120,
          interval: 0.05,
        });
      }
      if (url.pathname === '/api/pro/ci/auth/token' && req.method === 'POST') {
        await req.text();
        polls++;
        if (polls === 1) return Response.json({ error: 'authorization_pending' }, { status: 428 });
        return Response.json({ token: STUB_TOKEN, token_hint: STUB_TOKEN.slice(0, 12), name: 'velxio-cli smoke', expires_at: '2030-01-01T00:00:00Z', plan: 'pro' });
      }
      if (url.pathname === '/api/pro/ci/capabilities' && req.method === 'GET') return Response.json(CAPABILITIES);
      if (url.pathname === '/api/pro/ci/whoami') {
        if (authorization !== `Bearer ${STUB_TOKEN}`) return Response.json({ detail: { error: 'bad_token' } }, { status: 401 });
        return Response.json(WHOAMI);
      }
      if (url.pathname.startsWith('/download/') && opts.downloadDir && opts.tag) {
        const [tag, name, ...rest] = url.pathname.slice('/download/'.length).split('/');
        if (tag !== opts.tag || !name || rest.length || name.includes('..') || name.includes('\\')) return new Response('not found', { status: 404 });
        const file = path.join(opts.downloadDir, name);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response('not found', { status: 404 });
        return new Response(Bun.file(file));
      }
      return new Response('not found', { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const send = (o: Record<string, unknown>) => ws.send(JSON.stringify({ seq: ++seq, ...o }));
        if (typeof raw !== 'string') {
          if (!pendingBlob) return;
          const b = blobs.get(pendingBlob)!;
          b.got++;
          b.bytes += (raw as Uint8Array).byteLength;
          if (b.got >= b.chunks) {
            const name = pendingBlob;
            pendingBlob = null;
            send({ t: 'blob.ack', name });
          }
          return;
        }
        const msg = JSON.parse(raw) as Record<string, unknown>;
        frames.push(msg);
        switch (msg.t) {
          case 'hello':
            send(WELCOME);
            break;
          case 'run.create':
            if (ws.data.mode === 'quota') {
              send({ t: 'run.rejected', code: 'quota_exhausted', message: 'no CI minutes left this month (stub)', hints: [] });
              ws.close(1000, 'rejected');
              break;
            }
            send({ t: 'run.accepted', run_id: STUB_RUN_ID, budget_ms: 5000, reserved_ms: 5000, queue_position: 0, run_url: `/account/ci#${STUB_RUN_ID}` });
            break;
          case 'blob':
            blobs.set(msg.name as string, { chunks: msg.chunks as number, got: 0, bytes: 0 });
            pendingBlob = msg.name as string;
            break;
          case 'blobs.done':
            send({ t: 'run.state', state: 'running', sim_ms: 0, wall_ms: 5 });
            send({ t: 'serial', board_id: 'uno', data_b64: Buffer.from('hello from the stub\n').toString('base64'), sim_us: 1000 });
            send({ t: 'run.end', status: 'passed', reason: 'steps_done', exit_code: 0, sim_ms: 10, wall_ms: 20, billed_ms: 1000, minutes_used_month_ms: 1000, minutes_cap_ms: 120_000_000, run_url: `/account/ci#${STUB_RUN_ID}` });
            ws.close(1000, 'done');
            break;
          default:
            break;
        }
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    frames,
    blobs,
    setMode(next: StubMode) {
      mode = next;
    },
    get polls() {
      return polls;
    },
    stop: () => server.stop(true),
  };
}

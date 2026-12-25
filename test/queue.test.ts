import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { BLIND_TRIES, startQueuedSession, type QueueOptions } from '../src/client/queue.ts';
import { prepareRun } from '../src/client/request.ts';
import { TtyRenderer } from '../src/ui/tty.ts';
import { fakeServer, WELCOME, type FakeServerOptions, type Script } from './helpers/fakeServer.ts';

const DIR = path.join(import.meta.dir, 'fixtures', 'uno-blink');

/** A server whose first `busy` runs are refused with `code`; the next one passes. */
function busyServer(busy: number, code = 'concurrency', opts: FakeServerOptions = {}) {
  let created = 0;
  const script: Script = (_ws, msg, _state, send) => {
    if (msg.t === 'hello') send(WELCOME);
    if (msg.t === 'run.create') {
      created += 1;
      if (created <= busy) send({ t: 'run.rejected', code, message: 'Six runs are open now.' });
      else send({ t: 'run.accepted', run_id: 'r_1', budget_ms: 5000, run_url: '/account/ci#r_1', position: 0 });
    }
    if (msg.t === 'blobs.done') send({ t: 'run.end', status: 'passed', reason: 'expect_text', exit_code: 0, sim_ms: 100, wall_ms: 200, billed_ms: 1000, run_url: '/account/ci#r_1' });
  };
  const srv = fakeServer(script, opts);
  return { ...srv, created: () => created };
}

function start(url: string, extra: Partial<QueueOptions> = {}) {
  let text = '';
  const out = { stdout: () => {}, stderr: (s: string) => void (text += s) };
  const prepared = prepareRun(DIR, { timeout: 5000, interactive: false, allowUnsupported: false, source: 'cli', requireFirmware: true });
  const session = startQueuedSession(prepared.request, {
    server: url, token: `vlxci_${'a'.repeat(40)}`, cliVersion: '9.9.9', timeoutExitCode: 42, interactive: false,
    serialLogFile: null, outputDir: DIR, renderer: new TtyRenderer(out as never), projectSummary: prepared.summary,
    retryDelayMs: () => 5, ...extra,
  });
  return { session, text: () => text };
}

describe('a run waits for its turn', () => {
  test('refused for concurrency, it tries again and passes; the banner and the wait are said once', async () => {
    const srv = busyServer(3);
    try {
      const { session, text } = start(srv.url);
      expect(await session.done).toBe(0);
      expect(srv.created()).toBe(4);
      expect(text().match(/plan pro/g)).toHaveLength(1);
      expect(text().match(/Waiting for room/g)).toHaveLength(1);
      expect(text()).not.toContain('rejected');
    } finally {
      srv.stop();
    }
  });

  test('a restart and a full service wait too; a refusal of the project does not', async () => {
    for (const [code, exit, tries] of [['server_restarting', 0, 2], ['rate_limited', 0, 2], ['unsupported_part', 2, 1], ['quota_exhausted', 4, 1]] as const) {
      const srv = busyServer(1, code);
      try {
        expect(await start(srv.url).session.done).toBe(exit);
        expect(srv.created()).toBe(tries);
      } finally {
        srv.stop();
      }
    }
  });

  test('a socket closed 4429 (too many sockets for the token) waits too', async () => {
    const srv = busyServer(0, '', { closeOnOpen: [4429, 'too_many_sockets retry_after=5'], closeFirst: 6 });
    try {
      const { session, text } = start(srv.url);
      expect(await session.done).toBe(0);
      expect(text()).not.toContain('error');
    } finally {
      srv.stop();
    }
  });

  test('--queue-timeout 0 reports the refusal at once, and past the limit it is reported as it came', async () => {
    const srv = busyServer(99);
    try {
      const { session, text } = start(srv.url, { queueTimeoutMs: 0 });
      expect(await session.done).toBe(4);
      expect(srv.created()).toBe(1);
      expect(text()).toContain('rejected (concurrency): Six runs are open now.');
      const late = start(srv.url, { queueTimeoutMs: 120 });
      expect(await late.session.done).toBe(4);
      expect(late.text()).toContain('rejected (concurrency)');
    } finally {
      srv.stop();
    }
  });

  test('Ctrl-C while it waits ends it, exit 130', async () => {
    const srv = busyServer(99);
    try {
      const { session } = start(srv.url, { retryDelayMs: () => 60_000 });
      while (srv.created() < 1) await Bun.sleep(5);
      await Bun.sleep(30);
      session.cancel();
      expect(await session.done).toBe(130);
    } finally {
      srv.stop();
    }
  });

  test('a socket refused every time (a proxy) is given up after a few tries', async () => {
    const srv = busyServer(0, 'concurrency', { rejectUpgrade: 403, http: () => Response.json({ ci_enabled: true }) });
    try {
      const { session, text } = start(srv.url);
      expect(await session.done).toBe(5);
      expect(srv.httpRequests.filter((r) => r.path.endsWith('/whoami'))).toHaveLength(BLIND_TRIES);
      expect(text()).toContain('refused the CI socket although the token is valid');
    } finally {
      srv.stop();
    }
  });
});

test('a status line never ends up inside a serial line', () => {
  let text = '';
  const out = { stdout: (b: Uint8Array) => void (text += Buffer.from(b).toString()), stderr: (s: string) => void (text += s) };
  const r = new TtyRenderer(out as never);
  r.serial('uno', Buffer.from('T=24.0 H=4'));
  r.note('one');
  r.note('two');
  r.serial('uno', Buffer.from('0.0\n'));
  r.note('three');
  expect(text).toBe('T=24.0 H=4\none\ntwo\n0.0\nthree\n');
});

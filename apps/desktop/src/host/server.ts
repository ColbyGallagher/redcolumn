// The server process and the admin tasks, as the app runs them (plan 3.1 and 5.2). Both run in the
// bundled Node with the PostgreSQL package's `bin` as working folder and first on PATH, which is
// where the Visual C++ runtime they need is. No Electron imports; the launcher and clock are passed
// in. The message shapes are a copy of services/server/src/hostMessages.ts and hostAdmin.ts, which
// the app may not import.
import { spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { Clock } from './clock';
import type { ProjectCreation } from './config';
import { childEnv, rotateLog } from './postgres';

export type ServerFailureCode = 'port_in_use' | 'database' | 'database_sign_in_refused' | 'newer_database' | 'config' | 'unknown';

export interface HostTls {
  key: string;
  cert: string;
}

/** What the server says about itself (services/server/src/hostIdentity.ts). */
export interface HostIdentity {
  id: string;
  name: string;
  /** `host:port`. */
  addresses: string[];
}

export interface ServerStatus {
  people: number;
  connections: number;
  /** One of the connections is from another device. */
  elsewhere?: true;
}

/** How the process ended. `exited`: it said nothing first. */
export type ServerEnd =
  | { kind: 'stopped' }
  | { kind: 'failed'; code: ServerFailureCode }
  | { kind: 'migrations-pending'; count: number }
  | { kind: 'exited' };

/** What is used of a ChildProcess. */
export interface ServerChild extends EventEmitter {
  stdin?: Writable | null;
  stdout?: Readable | null;
  stderr?: Readable | null;
  send?(message: object, callback?: (error: Error | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type Launch = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; ipc: boolean }) => ServerChild;

export const launchProcess: Launch = (file, args, { cwd, env, ipc }) =>
  spawn(file, args, { cwd, env, windowsHide: true, stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'] });

/** Nothing of the person's NODE_* or PG* settings, and one `PATH`. */
export function serverEnv(base: NodeJS.ProcessEnv, pgBinDir: string): NodeJS.ProcessEnv {
  const env = childEnv(base);
  return { ...env, PATH: `${pgBinDir}${path.delimiter}${env.PATH}` };
}

export interface ProgramOptions {
  /** The bundled Node. */
  node: string;
  /** hosted.mjs or host-admin.mjs. */
  script: string;
  pgBinDir: string;
  clock: Clock;
  launch?: Launch;
  env?: NodeJS.ProcessEnv;
  /** Everything the program prints. */
  log?: (chunk: Buffer) => void;
}

function launch({ node, script, pgBinDir, launch = launchProcess, env = process.env, log }: ProgramOptions, ipc: boolean): ServerChild {
  const child = launch(node, [script], { cwd: pgBinDir, env: serverEnv(env, pgBinDir), ipc });
  if (ipc) child.stdout?.on('data', (chunk) => log?.(chunk));
  child.stderr?.on('data', (chunk) => log?.(chunk));
  return child;
}

/** The server gets this long to stop by itself (plan 3.3), and a failed one to end. */
export const STOP_LIMIT_MS = 15_000;
export const FAILED_LIMIT_MS = 10_000;
/** A server too busy to answer keeps its last count. */
const STATUS_LIMIT_MS = 5000;

export interface ServerHandle {
  /** Resolves once the server has looked at the data and found it as it needs it. */
  checked?: Promise<void>;
  /** `false` if the process ended without ever listening. */
  ready: Promise<boolean>;
  /** Resolves once the process has gone, however it went. */
  ended: Promise<ServerEnd>;
  status(): Promise<ServerStatus | null>;
  setTls(tls: HostTls): void;
  setIdentity(identity: HostIdentity): void;
  /** `false` if it did not say that it has taken the change. */
  setProjectCreation(value: ProjectCreation): Promise<boolean>;
  /** Asks it to stop, and ends it if it does not. */
  stop(): Promise<void>;
}

const count = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);
const CODES: ServerFailureCode[] = ['port_in_use', 'database', 'database_sign_in_refused', 'newer_database', 'config', 'unknown'];

export function startServerProcess(
  options: ProgramOptions & { settings: Record<string, string>; tls: HostTls; identity?: HostIdentity; projectCreation?: ProjectCreation; ownUser?: () => string | null },
): ServerHandle {
  const { clock, settings, tls, identity, projectCreation } = options;
  const child = launch(options, true);
  let said: ServerEnd = { kind: 'exited' };
  let gone = false;
  let looked!: () => void;
  const checked = new Promise<void>((resolve) => (looked = resolve));
  let listening!: (value: boolean) => void;
  const ready = new Promise<boolean>((resolve) => (listening = resolve));
  let end!: (value: ServerEnd) => void;
  const ended = new Promise<ServerEnd>((resolve) => (end = resolve));
  const over = new AbortController();
  let asked: ((status: ServerStatus | null) => void)[] = [];
  // In the order sent. One that was given up on stays, so that its late answer is not taken for another's.
  const changes: { value: ProjectCreation; answer: (taken: boolean) => void }[] = [];

  const finish = () => {
    if (gone) return;
    gone = true;
    over.abort();
    listening(false);
    for (const answer of asked.splice(0)) answer(null);
    for (const change of changes.splice(0)) change.answer(false);
    end(said);
  };
  const killAfter = (ms: number) =>
    void clock.sleep(ms, over.signal).then(() => {
      if (!gone) child.kill('SIGKILL');
    });
  // A channel that has closed reports it here; the exit follows.
  const send = (message: object) => void child.send?.(message, () => undefined);

  child.on('exit', finish);
  // 'error' alone means it never started; after a start it is followed by 'exit'.
  child.on('error', () => {
    if (!(child as { pid?: number }).pid) finish();
  });
  child.on('message', (message: { type?: unknown; code?: unknown; count?: unknown; people?: unknown; connections?: unknown; elsewhere?: unknown; value?: unknown } | null) => {
    if (message?.type === 'ready') listening(true);
    else if (message?.type === 'checked') looked();
    else if (message?.type === 'project-creation') {
      const oldest = changes.findIndex((c) => c.value === message.value);
      if (oldest >= 0) changes.splice(oldest, 1)[0]!.answer(true);
    }
    else if (message?.type === 'stopped') said = { kind: 'stopped' };
    else if (message?.type === 'migrations-pending') said = { kind: 'migrations-pending', count: count(message.count) ?? 0 };
    else if (message?.type === 'failed') {
      said = { kind: 'failed', code: CODES.find((c) => c === message.code) ?? 'unknown' };
      killAfter(FAILED_LIMIT_MS);
    } else if (message?.type === 'status') {
      const people = count(message.people);
      const connections = count(message.connections);
      if (people === null || connections === null) return;
      for (const answer of asked.splice(0)) answer({ people, connections, ...(message.elsewhere === true ? { elsewhere: true as const } : {}) });
    }
  });
  send({ type: 'start', env: settings, tls, ...(identity ? { identity } : {}), ...(projectCreation ? { projectCreation } : {}) });

  let stopping: Promise<void> | undefined;
  return {
    ready,
    checked,
    ended,
    status() {
      if (gone) return Promise.resolve(null);
      return new Promise((resolve) => {
        const answered = new AbortController();
        const answer = (status: ServerStatus | null) => {
          answered.abort();
          resolve(status);
        };
        asked.push(answer);
        void clock.sleep(STATUS_LIMIT_MS, answered.signal).then(() => {
          asked = asked.filter((a) => a !== answer);
          resolve(null);
        });
        const except = options.ownUser?.();
        send({ type: 'status', ...(except ? { except } : {}) });
      });
    },
    setTls: (next) => send({ type: 'tls', ...next }),
    setIdentity: (next) => send({ type: 'identity', ...next }),
    setProjectCreation(value) {
      if (gone) return Promise.resolve(false);
      return new Promise((resolve) => {
        const answered = new AbortController();
        const change = {
          value,
          answer: (taken: boolean) => {
            answered.abort();
            resolve(taken);
          },
        };
        changes.push(change);
        void clock.sleep(STATUS_LIMIT_MS, answered.signal).then(() => {
          if (!answered.signal.aborted) change.answer(false);
        });
        send({ type: 'project-creation', value });
      });
    },
    stop() {
      stopping ??= (async () => {
        if (gone) return;
        send({ type: 'stop' });
        killAfter(STOP_LIMIT_MS);
        await ended;
      })();
      return stopping;
    },
  };
}

export type AdminRequest =
  /** `setupUnfinished`: the server has never run, so an earlier try's account is replaced. */
  | { task: 'createAdmin'; databaseUrl: string; email: string; name: string; password: string; setupUnfinished?: boolean }
  | { task: 'backup'; databaseUrl: string; blobDir: string; outDir: string; pgBinDir: string }
  | { task: 'restore'; databaseUrl: string; blobDir: string; fromDir: string; pgBinDir: string }
  | { task: 'verify'; databaseUrl: string; blobDir: string }
  | { task: 'migrationStatus'; databaseUrl: string }
  | { task: 'listAccounts'; databaseUrl: string }
  | { task: 'resetPassword'; databaseUrl: string; email: string; password: string }
  | { task: 'addAdmin'; databaseUrl: string; email: string; name: string; password: string };

/** The successful result carries more, by task: see hostAdmin.ts. */
export type AdminResult = ({ ok: true } & Record<string, unknown>) | { ok: false; error: { code: string; [key: string]: unknown } };

const failed = (code: string): AdminResult => ({ ok: false, error: { code } });

/**
 * Runs one admin task. The request, with its passwords, goes in on stdin only. Never rejects:
 * `admin_failed` is a program that gave no result, `admin_timeout` and `cancelled` one that was ended.
 */
export function runAdminTask(
  options: ProgramOptions & { request: AdminRequest; signal?: AbortSignal; timeoutMs: number },
): Promise<AdminResult> {
  const { clock, request, signal, timeoutMs } = options;
  if (signal?.aborted) return Promise.resolve(failed('cancelled'));
  return new Promise((resolve) => {
    let child: ServerChild;
    try {
      child = launch(options, false);
    } catch {
      return resolve(failed('admin_failed'));
    }
    let out = '';
    let ended: string | undefined;
    const over = new AbortController();
    const kill = (why: string) => {
      ended = why;
      child.kill('SIGKILL');
    };
    const abort = () => kill('cancelled');
    signal?.addEventListener('abort', abort, { once: true });
    void clock.sleep(timeoutMs, over.signal).then(() => {
      if (!over.signal.aborted) kill('admin_timeout');
    });
    const finish = () => {
      over.abort();
      signal?.removeEventListener('abort', abort);
      if (ended) return resolve(failed(ended));
      try {
        const result = JSON.parse(out.trim().split('\n').at(-1)!) as AdminResult;
        resolve(result.ok === true || typeof result.error?.code === 'string' ? result : failed('admin_failed'));
      } catch {
        resolve(failed('admin_failed'));
      }
    };
    child.stdout?.on('data', (chunk) => (out = (out + chunk).slice(-1_000_000)));
    child.on('error', () => {
      if (!(child as { pid?: number }).pid) finish();
    });
    // 'close', not 'exit': the result line may still be in the pipe when the process has ended.
    child.on('close', finish);
    // A program that ends before reading must not turn into an uncaught error.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(JSON.stringify(request));
  });
}

/** server.log, rotated like postgres.log. A log that cannot be written is no reason to stop hosting. */
export function serverLogWriter(file: string, limit?: number): (chunk: Buffer) => void {
  let queue = Promise.resolve();
  return (chunk) => {
    queue = queue
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await rotateLog(file, limit).catch(() => undefined);
        await fs.appendFile(file, chunk);
      })
      .catch(() => undefined);
  };
}

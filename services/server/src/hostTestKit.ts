// Drives the hosted server as the desktop app does, for the tests of it from source and bundled.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FromServer, ToServer } from './hostMessages.ts';

/** Everything any server under test has written or sent, to be searched for secrets. */
export const transcript: string[] = [];

export interface Hosted {
  child: ChildProcess;
  messages: FromServer[];
  output: () => string;
  send: (message: ToServer | object) => void;
  /** The first message of this type, waited for. */
  next: <T extends FromServer['type']>(type: T, timeoutMs?: number) => Promise<Extract<FromServer, { type: T }>>;
  /** The exit code, or the signal that ended it, waited for. */
  ended: (timeoutMs?: number) => Promise<number | string>;
}

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  execArgv?: string[];
  /** Leaves stdout unread. */
  unread?: boolean;
}

export function spawnHosted(args: string[], options: SpawnOptions = {}): Hosted {
  const child = spawn(process.execPath, [...(options.execArgv ?? []), ...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  const keep = (chunk: Buffer) => {
    output += String(chunk);
    transcript.push(String(chunk));
  };
  if (!options.unread) child.stdout!.on('data', keep);
  child.stderr!.on('data', keep);
  const messages: FromServer[] = [];
  child.on('message', (message) => {
    messages.push(message as FromServer);
    transcript.push(JSON.stringify(message));
  });
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;

  return {
    child,
    messages,
    output: () => output,
    send: (message) => void child.send(message),
    async next<T extends FromServer['type']>(type: T, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = messages.find((message) => message.type === type);
        if (found) return found as Extract<FromServer, { type: T }>;
        const said = `no "${type}": got ${JSON.stringify(messages)}\n${output}`;
        assert.ok(child.exitCode === null && child.signalCode === null, `the server ended with ${said}`);
        assert.ok(Date.now() < deadline, said);
        await sleep(20);
      }
    },
    async ended(timeoutMs = 10_000) {
      const timer = new AbortController();
      const result = await Promise.race([exited, sleep(timeoutMs, null, { signal: timer.signal })]);
      timer.abort();
      assert.ok(result, `the server did not end within ${timeoutMs} ms:\n${output}`);
      return result[0] ?? result[1]!;
    },
  };
}

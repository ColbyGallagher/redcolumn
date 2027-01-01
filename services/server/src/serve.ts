// Starting and stopping the server. It is apart from index.ts so an entry can use it without
// index.ts's re-exports, which include the admin command line (cli.ts): bundled into one file,
// that would run instead of the server.
import type { Socket } from 'node:net';
import { checkPdfium } from '@nb/pdf-core/inspect';
import type pg from 'pg';
import type { Logger } from 'pino';
import { buildServer, type BuildServerOptions, type ServerInstance } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createDb } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { loadPdfiumWasm, setPdfiumWasmPath } from './pdfJob.ts';
import { acquireRecoveryLock, recoverInterruptedWork } from './recovery.ts';
import { ensureReaderRole } from './syncFeed.ts';

export interface StartOptions
  extends Pick<BuildServerOptions, 'blobStore' | 'pdfReading' | 'tls' | 'frontPage' | 'requestTimeoutMs' | 'maxConnections' | 'projectCreation' | 'hostIdentity'> {
  logger?: Logger;
  /** The pg client every connection is made with. */
  Client?: typeof pg.Client;
  /** Once aborted, no further migration is started, no work is recovered and no port is opened. */
  signal?: AbortSignal;
  /** Told of each connection as it is accepted, before any TLS handshake. */
  onConnection?: (socket: Socket) => void;
  /** Once the migrations this start applies are in, before it listens. */
  onMigrated?: () => unknown;
}

export async function startServer(
  env: NodeJS.ProcessEnv = process.env,
  options: StartOptions = {},
): Promise<
  { stop: () => Promise<void>; address: string } & Pick<ServerInstance, 'app' | 'ws' | 'setProjectCreation'>
> {
  const { Client, signal, onConnection, onMigrated, logger: givenLogger, ...overrides } = options;
  const config = loadConfig(env);
  // For a server with no `@nb/pdf-core` to find PDFium in. A file that cannot be used would fail every
  // upload for good, so it stops the server here.
  const wasmPath = env.PDFIUM_WASM_PATH?.trim();
  if (wasmPath) {
    setPdfiumWasmPath(wasmPath);
    try {
      await checkPdfium(await loadPdfiumWasm());
    } catch (err) {
      throw new ConfigError(`Cannot load PDFium from ${wasmPath}: ${(err as Error).message}`);
    }
  }
  const logger = givenLogger ?? createLogger(config.logLevel);
  const { db, pool, close } = createDb(config.databaseUrl, Client);

  if (config.autoMigrate) {
    const result = await runMigrations(pool, undefined, signal);
    if (result.appliedNow.length > 0) {
      logger.info({ applied: result.appliedNow }, 'Applied database migrations');
    }
    await onMigrated?.();
  }
  // Document content is read through this database role, under row-level security.
  await ensureReaderRole(pool);
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }

  const { app, blobStore, jobRunner, ws, setProjectCreation } = buildServer({ config, db, pool, logger, ...overrides });
  if (onConnection) app.server.on('connection', onConnection);
  // Held by the one server that may settle interrupted work. Another starts without doing so.
  const lock = await acquireRecoveryLock(config.databaseUrl, logger, undefined, Client);
  const stop = async () => {
    await app.close();
    await lock?.release();
    await close();
  };

  try {
    signal?.throwIfAborted();
    // Before listening, so nothing under way now is taken for something a stop interrupted.
    const recovered = lock && (await recoverInterruptedWork({ db, blobStore, jobRunner, blobDir: config.blobDir, logger }));
    signal?.throwIfAborted();
    const address = await app.listen({ host: config.host, port: config.port });
    logger.info({ address }, 'Server listening');
    await recovered?.queueRevisions();
    return { stop, address, app, ws, setProjectCreation };
  } catch (err) {
    await stop();
    throw err;
  }
}

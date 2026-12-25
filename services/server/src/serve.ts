// Starting and stopping the server. It is apart from index.ts so an entry can use it without
// index.ts's re-exports, which include the admin command line (cli.ts): bundled into one file,
// that would run instead of the server.
import { buildServer, type BuildServerOptions } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createDb } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { loadPdfiumWasm, setPdfiumWasmPath } from './pdfJob.ts';
import { acquireRecoveryLock, recoverInterruptedWork } from './recovery.ts';
import { ensureReaderRole } from './syncFeed.ts';

export async function startServer(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Pick<BuildServerOptions, 'blobStore' | 'pdfReading'> = {},
): Promise<{ stop: () => Promise<void>; address: string }> {
  const config = loadConfig(env);
  // For a server with no `@nb/pdf-core` to find PDFium in. A file that cannot be used would fail every
  // upload for good, so it stops the server here.
  const wasmPath = env.PDFIUM_WASM_PATH?.trim();
  if (wasmPath) {
    setPdfiumWasmPath(wasmPath);
    try {
      if (!WebAssembly.validate(await loadPdfiumWasm())) throw new Error('it is not a WebAssembly file');
    } catch (err) {
      throw new ConfigError(`Cannot load PDFium from ${wasmPath}: ${(err as Error).message}`);
    }
  }
  const logger = createLogger(config.logLevel);
  const { db, pool, close } = createDb(config.databaseUrl);

  if (config.autoMigrate) {
    const result = await runMigrations(pool);
    if (result.appliedNow.length > 0) {
      logger.info({ applied: result.appliedNow }, 'Applied database migrations');
    }
  }
  // Document content is read through this database role, under row-level security.
  await ensureReaderRole(pool);

  const { app, blobStore, jobRunner } = buildServer({ config, db, pool, logger, ...overrides });
  // Held by the one server that may settle interrupted work. Another starts without doing so.
  const lock = await acquireRecoveryLock(config.databaseUrl, logger);
  const stop = async () => {
    await app.close();
    await lock?.release();
    await close();
  };

  try {
    // Before listening, so nothing under way now is taken for something a stop interrupted.
    const recovered = lock && (await recoverInterruptedWork({ db, blobStore, jobRunner, blobDir: config.blobDir, logger }));
    const address = await app.listen({ host: config.host, port: config.port });
    logger.info({ address }, 'Server listening');
    await recovered?.queueRevisions();
    return { stop, address };
  } catch (err) {
    await stop();
    throw err;
  }
}

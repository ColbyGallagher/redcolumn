import { pathToFileURL } from 'node:url';
import { buildServer, type BuildServerOptions } from './app.ts';
import { loadConfig } from './config.ts';
import { createDb } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { acquireRecoveryLock, recoverInterruptedWork } from './recovery.ts';
import { ensureReaderRole } from './syncFeed.ts';

export * from './admin.ts';
export * from './app.ts';
export * from './auth.ts';
export * from './blobStore.ts';
export * from './broadcaster.ts';
export * from './cli.ts';
export * from './config.ts';
export * from './db.ts';
export * from './hostIdentity.ts';
export * from './logger.ts';
export * from './migrate.ts';
export * from './oidc.ts';
export * from './oidcRoutes.ts';
export * from './pdfJob.ts';
export * from './pipeline.ts';
export * from './recovery.ts';
export * from './uploadRoutes.ts';
export * from './ws.ts';

export async function startServer(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Pick<BuildServerOptions, 'blobStore' | 'pdfReading' | 'hostIdentity'> = {},
): Promise<{ stop: () => Promise<void>; address: string }> {
  const config = loadConfig(env);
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

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { stop } = await startServer();
  const shutdown = async () => {
    await stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

import { pathToFileURL } from 'node:url';
import { startServer } from './serve.ts';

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
export * from './serve.ts';
export * from './uploadRoutes.ts';
export * from './ws.ts';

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

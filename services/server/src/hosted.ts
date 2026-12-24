// The server as the desktop app runs it: bundled to host/dist/hosted.mjs by
// apps/desktop/scripts/build-host.mjs and run by plain Node. Settings come from the environment, and
// SIGINT or SIGTERM stops it.
//
// It must not import index.ts or cli.ts, which run the admin command line once bundled.
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.ts';

// The bundle carries PDFium beside dist/, and names it even when the file is missing, so that the
// server does not start. Run from source (hosted.ts), it finds its own.
const env = { ...process.env };
if (import.meta.url.endsWith('.mjs') && !env.PDFIUM_WASM_PATH?.trim()) {
  env.PDFIUM_WASM_PATH = fileURLToPath(new URL('../pdfium.wasm', import.meta.url));
}

// The parent process's messages and TLS belong here, in place of the environment and the signals.
const { stop } = await startServer(env);
const shutdown = async () => {
  await stop();
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

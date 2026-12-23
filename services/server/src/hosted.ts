// The server as the desktop app runs it: bundled to host/dist/hosted.mjs by
// apps/desktop/scripts/build-host.mjs and run by plain Node. Settings come from the environment, and
// SIGINT or SIGTERM stops it.
//
// It must not import index.ts or cli.ts, which run the admin command line once bundled.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.ts';

// The bundle carries PDFium beside dist/. A source checkout has nothing there and finds its own.
const bundledWasm = fileURLToPath(new URL('../pdfium.wasm', import.meta.url));

// The parent process's messages and TLS belong here, in place of the environment and the signals.
const { stop } = await startServer({
  ...(existsSync(bundledWasm) ? { PDFIUM_WASM_PATH: bundledWasm } : {}),
  ...process.env,
});
const shutdown = async () => {
  await stop();
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

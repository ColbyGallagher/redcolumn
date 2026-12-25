// Stands in for the app in controller.integration.test.ts, so that it can be killed: a controller
// on the real parts that does what it is told over IPC.
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { POSTGRES_PACKAGE } from '../src/host/component';
import { HostController, type SetUpInput } from '../src/host/controller';
import { createHostParts } from '../src/host/parts';
import { testCipher } from './test-cipher';

const { RC_ROOT, RC_HOST_DIR, RC_PG_ZIP, RC_PG_BIN, RC_DAMAGED } = process.env;

if (process.send) {
  const parts = createHostParts({
    localAppData: RC_ROOT!,
    nodePath: process.execPath,
    hostDir: RC_HOST_DIR!,
    cipher: testCipher,
    // The package's own file in place of the download, when there is one.
    fetch: async () =>
      new Response(Readable.toWeb(createReadStream(RC_PG_ZIP!)) as ReadableStream, { headers: { 'content-length': String(POSTGRES_PACKAGE.size) } }),
  });
  if (!RC_PG_ZIP) {
    parts.install = async () => RC_PG_BIN!;
    // With the package itself the test damages a file instead.
    parts.installed = async () => (RC_DAMAGED ? null : RC_PG_BIN!);
  }
  const controller = new HostController(parts, {
    beforeMigrate: async () => {
      throw new Error('nothing here should need migrating');
    },
    log: (event, code) => console.log(event, code ?? ''),
  });
  controller.onChange((state) => process.send!({ state }));
  process.on('message', async ({ command, input }: { command: 'setUp' | 'start' | 'stop' | 'shutdown'; input?: SetUpInput }) => {
    try {
      await controller.initialize();
      const result = command === 'setUp' ? await controller.setUp(input!) : await controller[command]();
      process.send!({ done: command, result });
    } catch (err) {
      process.send!({ done: command, error: (err as { code?: string }).code ?? String(err) });
    }
  });
  process.on('disconnect', () => process.exit(0));
}

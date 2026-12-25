// Stands in for the app in controller.integration.test.ts, so that it can be killed: a controller
// on the real parts that does what it is told over IPC.
import { createReadStream, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { POSTGRES_PACKAGE } from '../src/host/component';
import { HostController, type SetUpInput } from '../src/host/controller';
import { createHostParts } from '../src/host/parts';
import { PORTS, useOwnPorts } from './own-ports';
import { testCipher } from './test-cipher';

const { RC_ROOT, RC_HOST_DIR, RC_PG_ZIP, RC_PG_BIN, RC_DAMAGED, RC_NO_CONFIG } = process.env;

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
  useOwnPorts(parts, PORTS.controller);
  // For the test, which talks to the server as well: beside the bundle, in the run's own folder.
  const { startServer } = parts;
  parts.startServer = (binDir, settings, tls) => {
    writeFileSync(path.join(path.dirname(RC_HOST_DIR!), 'certificate.pem'), tls.cert);
    return startServer(binDir, settings, tls);
  };
  if (!RC_PG_ZIP) {
    parts.install = async () => RC_PG_BIN!;
    // With the package itself the test damages a file instead.
    parts.installed = async () => (RC_DAMAGED ? null : RC_PG_BIN!);
  }
  // Setup gets as far as the account and fails.
  if (RC_NO_CONFIG) parts.writeConfig = async () => Promise.reject(new Error('host.json cannot be written'));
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

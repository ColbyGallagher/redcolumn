// What the controller runs on for real: the files of config.ts, the PostgreSQL package and programs,
// and the bundled server. No Electron imports: the app passes safeStorage and its download fetch.
// Nothing calls this yet; the screens (H3.3) will.
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { connect } from 'node:tls';
import { candidateAddresses } from './addresses';
import { spkiPin } from './certificate';
import { systemClock } from './clock';
import { checkPostgres, installPostgres, POSTGRES_PACKAGE, type DownloadFetch, type PostgresComponent } from './component';
import {
  acquireInstanceLock,
  databaseUnopenable,
  HostError,
  hostPaths,
  instanceExists,
  loadOrCreateSecrets,
  readHostConfig,
  readSecrets,
  removeSetupRecord,
  setAsideDatabase,
  setupPending,
  writeHostConfig,
  writeSetupRecord,
  type SecretCipher,
} from './config';
import type { HostParts } from './controller';
import { childEnv, choosePort, Postgres, readDatabasePort, writeDatabasePort } from './postgres';
import { runProcess } from './run';
import { runAdminTask, serverLogWriter, startServerProcess } from './server';
import { finishRemoval, removalUnfinished } from './removal';
import { finishRestore, lockAndFinish, restoreUnfinished, stopLeftStaging } from './restore-switch';
import { isServerProcess } from './serverProcess';
import { toolPath } from './toolPath';

export interface HostPartsOptions {
  /** %LOCALAPPDATA%. */
  localAppData: string;
  /** The bundled node.exe (assistantNodePath). */
  nodePath: string;
  /** resources/host, as scripts/build-host.mjs makes it. */
  hostDir: string;
  cipher: SecretCipher;
  /** For the download: electronDownloadFetch(net.request). */
  fetch: DownloadFetch;
  /** Whether the firewall lets the server listen on the network (plan 4.8). Not until it says so. */
  listenOnNetwork?: () => Promise<boolean>;
  /** Development only (offer.ts): the one address to give out, whether or not the server listens on the network. */
  testAddress?: string | null;
  /** Development only (offer.ts): the first port the server tries. */
  serverPort?: number;
  /** Who this app is signed in to the server as, left out of the people it counts. */
  ownUserId?: () => string | null;
  component?: PostgresComponent;
  allowUrl?: (url: URL) => boolean;
}

const PROBE_LIMIT_MS = 10_000;

/**
 * `GET /readyz` on this computer. `certificate` is the one the server was just given, self-signed, and the
 * only one accepted: nothing is sent to a server without it.
 */
export function probeReady(port: number, certificate: string, signal: AbortSignal, timeoutMs = PROBE_LIMIT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('cancelled'));
    const pin = spkiPin(certificate);
    // Electron's BoringSSL takes a certificate that is not an authority's as `ca` only with
    // `allowPartialTrustChain`; Node takes it either way.
    const socket = connect({ host: '127.0.0.1', port, minVersion: 'TLSv1.2', ca: certificate, allowPartialTrustChain: true });
    let answer = '';
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      socket.destroy();
      if (ok) resolve();
      else reject(new Error('not ready'));
    };
    const abort = () => finish(false);
    const timer = setTimeout(abort, timeoutMs);
    signal.addEventListener('abort', abort);
    socket.once('secureConnect', () => {
      // Verified by now; the key as well, since that is what the host is known by.
      const held = socket.getPeerX509Certificate();
      if (!held || spkiPin(held.raw) !== pin) return finish(false);
      socket.write(`GET /readyz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      answer += chunk;
      if (answer.includes('\r\n')) finish(answer.startsWith('HTTP/1.1 200 '));
    });
    socket.on('error', abort);
    socket.on('close', abort);
  });
}

/** Whether nothing has the port. It listens on 127.0.0.1 only: more would ask the firewall. */
async function serverPortFree(port: number): Promise<boolean> {
  // A program listening on every address does not stop a listener on one, on Windows.
  const answers = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port, timeout: 2000 });
    const done = (value: boolean) => (socket.destroy(), resolve(value));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(true));
  });
  if (answers) return false;
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

export function createHostParts(options: HostPartsOptions): HostParts {
  const { localAppData, nodePath, hostDir, cipher, component = POSTGRES_PACKAGE } = options;
  const paths = hostPaths(localAppData);
  const installDir = path.join(paths.root, 'postgres');
  const clock = systemClock;
  const log = serverLogWriter(paths.serverLog);
  const program = async (binDir: string, script: string) => ({ node: nodePath, script: path.join(hostDir, 'dist', script), pgBinDir: await toolPath(binDir), clock, log });

  /** postmaster.pid, or `null` only when there is none: one that cannot be read throws. */
  async function postmaster(): Promise<{ pid: number; startedAt: number } | null> {
    let text: string;
    try {
      text = await fs.readFile(path.join(paths.pgdata, 'postmaster.pid'), 'utf8');
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT') return null;
      throw new HostError('files_failed', code);
    }
    const lines = text.split('\n');
    const pid = Number(lines[0]);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, startedAt: Number(lines[2]) } : null;
  }

  const parts: HostParts = {
    clock,
    paths,
    build: component.build,
    // Whoever takes the instance first finishes a removal, or what a restore was doing, when the app ended.
    lock: () =>
      lockAndFinish(
        () => acquireInstanceLock(paths),
        async () => {
          if (await removalUnfinished(paths)) return finishRemoval(paths);
          await finishRestore(paths, {
            stopStaging: (at) =>
              stopLeftStaging(at, cipher, async (password, port) => {
                const binDir = await parts.installed();
                if (!binDir) throw new HostError('stop_failed');
                await parts.database(binDir, password, port, at).stop();
              }),
          });
        },
      ),
    restoreUnfinished: () => restoreUnfinished(paths),
    removalUnfinished: () => removalUnfinished(paths),
    readConfig: () => readHostConfig(paths),
    writeConfig: (config) => writeHostConfig(paths, config),
    instanceExists: () => instanceExists(paths),
    setupPending: () => setupPending(paths),
    beginSetup: () => writeSetupRecord(paths),
    endSetup: () => removeSetupRecord(paths),
    databaseUnopenable: () => databaseUnopenable(paths, cipher),
    setAsideDatabase: () => setAsideDatabase(paths, cipher),
    loadOrCreateSecrets: () => loadOrCreateSecrets(paths, cipher),
    readSecrets: () => readSecrets(paths, cipher),
    async checkFolders() {
      await toolPath(paths.postgresBuild(component.build));
      await toolPath(paths.pgdata);
    },
    install: ({ full, signal, onProgress }) =>
      installPostgres({ installDir, stagingDir: paths.staging, fetch: options.fetch, allowUrl: options.allowUrl, component, full, signal, onProgress }),
    installed: () => checkPostgres(installDir, { component }).catch(() => null),
    database: (binDir, password, port, at = paths) => new Postgres({ binDir, paths: at, password, port }),
    readDatabasePort: () => readDatabasePort(paths),
    writeDatabasePort: (port) => writeDatabasePort(paths, port),
    chooseDatabasePort: choosePort,
    serverPortFree,
    firstServerPort: options.serverPort,
    postmasterPid: async () => (await postmaster())?.pid ?? null,
    async checkPostmaster(pid) {
      const server = await postmaster();
      if (server?.pid !== pid) return 'unknown';
      return isServerProcess({ ...server, pgdata: paths.pgdata }, { run: runProcess, env: childEnv(process.env) });
    },
    processAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    startServer: async (binDir, settings, tls, identity, projectCreation) =>
      startServerProcess({ ...(await program(binDir, 'hosted.mjs')), settings, tls, identity, projectCreation, ownUser: options.ownUserId }),
    runAdmin: async (binDir, request, { signal, timeoutMs }) =>
      runAdminTask({ ...(await program(binDir, 'host-admin.mjs')), request, signal, timeoutMs }),
    probe: probeReady,
    network: async (starting) => ({
      candidates: options.testAddress ? [options.testAddress] : candidateAddresses(),
      // Looked at as the server starts only: nothing changes where it listens afterwards.
      listen: starting ? ((await options.listenOnNetwork?.()) ?? false) : false,
      ...(options.testAddress ? { reachable: true } : {}),
    }),
  };
  return parts;
}

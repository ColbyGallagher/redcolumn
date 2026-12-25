// Hosting with the real programs, for the integration tests: PostgreSQL, the bundled server and
// host-admin.mjs, and the backup process as a Node process of its own. A test makes a `world` with one
// bundle and as many workspaces (each a %LOCALAPPDATA% of its own) as it needs.
import assert from 'node:assert/strict';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostBackups } from '../src/host/backup-service';
import { hostPaths, readSecrets } from '../src/host/config';
import { openSession } from '../src/host/pgClient';
import { createHostParts } from '../src/host/parts';
import { makeTempDir, removeTempDir } from '../src/safe';
import { useOwnPorts } from './own-ports';
import { testCipher } from './test-cipher';

const binDir = process.env.REDCOLUMN_PG_BIN;
export const skipReal = process.platform !== 'win32' ? 'Windows only' : binDir ? false : 'REDCOLUMN_PG_BIN does not name a PostgreSQL bin folder';

export const INPUT = { displayName: 'Studio PC', name: 'Sam Example', email: 'sam@example.com', password: 'correct horse battery' };
export const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** The backup process as a Node process of its own. */
export function startBackupProcess(children?: ChildProcess[]) {
  const child = fork(fileURLToPath(new URL('./backup-child.ts', import.meta.url)), [], {
    execArgv: ['--experimental-strip-types', '--import', new URL('./resolve-ts.mjs', import.meta.url).href],
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  children?.push(child);
  return {
    post: (message: unknown) => void (child.connected && child.send(message as never)),
    onMessage: (listener: (message: unknown) => void) => void child.on('message', listener),
    onExit: (listener: () => void) => void child.once('exit', listener),
    kill: () => void child.kill(),
  };
}

export async function realWorld(firstPort: number) {
  const root = makeTempDir('redcolumn-real-');
  const bundle = path.join(root, 'bundle');
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/build-host.mjs', import.meta.url)), `--out=${bundle}`], { stdio: 'ignore' });
  const children: ChildProcess[] = [];
  const services: HostBackups[] = [];

  const startProcess = () => startBackupProcess(children);

  /** A computer of its own: its hosting folder is under `root/<name>`. */
  function workspace(name: string) {
    const localAppData = path.join(root, name);
    const paths = hostPaths(localAppData);
    const parts = createHostParts({
      localAppData,
      nodePath: process.execPath,
      hostDir: bundle,
      cipher: testCipher,
      fetch: async () => Promise.reject(new Error('nothing is downloaded')),
    });
    useOwnPorts(parts, firstPort);
    parts.install = async () => binDir!;
    parts.installed = async () => binDir!;
    let certificate = '';
    const { startServer } = parts;
    parts.startServer = (dir, settings, tls) => ((certificate = tls.cert), startServer(dir, settings, tls));
    const open = () => {
      const service = new HostBackups({
        parts,
        startProcess,
        admin: { node: process.execPath, args: [path.join(bundle, 'dist', 'host-admin.mjs')] },
        cipher: testCipher,
      });
      services.push(service);
      return service;
    };

    async function sql(query: string) {
      const secrets = await readSecrets(paths, testCipher);
      const config = await parts.readConfig();
      const session = await openSession(config!.postgres.port, secrets.postgresPassword, 'redcolumn');
      try {
        return await session.query(query);
      } finally {
        session.close();
      }
    }

    async function request(method: string, url: string, body?: object, cookie?: string) {
      const { port } = (await parts.readConfig())!;
      return new Promise<{ status: number; body: Record<string, unknown>; cookie: string }>((resolve, reject) => {
        const text = body && JSON.stringify(body);
        const sent = https.request(
          {
            host: '127.0.0.1', port, method, path: url, ca: certificate,
            headers: { ...(text && { 'content-type': 'application/json' }), ...(cookie && { cookie }) },
          },
          (response) => {
            let data = '';
            response.on('data', (chunk) => (data += chunk));
            response.on('end', () =>
              resolve({ status: response.statusCode!, body: JSON.parse(data || '{}'), cookie: String(response.headers['set-cookie']?.[0] ?? '').split(';')[0]! }),
            );
          },
        );
        sent.on('error', reject);
        sent.end(text);
      });
    }

    async function signIn() {
      const answer = await request('POST', '/auth/login', { email: INPUT.email, password: INPUT.password });
      assert.equal(answer.status, 200);
      return answer.cookie;
    }

    /** A project made through the server, and files stored and listed as the server does. */
    async function addWork(projectName: string, count: number) {
      const made = await request('POST', '/api/projects', { name: projectName }, await signIn());
      assert.equal(made.status, 201);
      const { id } = made.body.project as { id: string };
      const hashes: Record<string, string> = {};
      for (let i = 0; i < count; i++) {
        const data = randomBytes(i === 0 ? 3 * 1024 * 1024 + 11 : 4000 + i);
        const hash = sha(data);
        const key = `projects/${id}/${hash}`;
        await fs.mkdir(path.join(paths.blobs, 'projects', id), { recursive: true });
        await fs.writeFile(path.join(paths.blobs, ...key.split('/')), data);
        await sql(`INSERT INTO assets VALUES ('${id}', '${hash}', ${data.length}, 'application/pdf', '${key}')`);
        hashes[key] = hash;
      }
      return { id, hashes };
    }

    return { localAppData, paths, parts, bundle, open, startProcess, sql, request, signIn, addWork };
  }

  async function close() {
    for (const service of services) await service.shutdown().catch(() => undefined);
    for (const child of children) child.kill();
    for (let attempt = 0; ; attempt++) {
      try {
        removeTempDir(root);
        break;
      } catch (err) {
        if (attempt > 40) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  return { root, bundle, workspace, close };
}

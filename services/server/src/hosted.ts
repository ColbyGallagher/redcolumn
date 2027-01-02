// The server as the desktop app runs it: bundled to host/dist/hosted.mjs by
// apps/desktop/scripts/build-host.mjs and started by the app with an IPC channel. Everything it is
// told arrives as a message (hostMessages.ts), never in the environment or the arguments, and it
// stops by itself when the channel closes.
//
// It must not import index.ts or cli.ts, which run the admin command line once bundled.
import { writeSync } from 'node:fs';
import type { Server as HttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import { createSecureContext } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from './config.ts';
import { connectionLimit, throttled } from './connectionLimit.ts';
import { createPool } from './db.ts';
import { createHostIdentity } from './hostIdentity.ts';
import { parseToServer, type FailureCode, type FromServer, type HostProjectCreation, type HostTls, type ToServer } from './hostMessages.ts';
import { watchDatabase } from './hostWatch.ts';
import { createLogger } from './logger.ts';
import { checkMigrations, MigrationRefusal } from './migrate.ts';
import { pipeLog } from './pipeLog.ts';
import { scramClient, SIGN_IN_REFUSED } from './scramClient.ts';
import { startServer } from './serve.ts';

/** How long open requests get when the server stops. */
const GRACE_MS = 2000;
/** The process ends this long after it was told to stop, whatever is still going on. */
const STOP_DEADLINE_MS = 10_000;
/**
 * How long closing gets before the last message is sent without it: a database that has stopped
 * answering, its connections still open, never takes their goodbyes.
 */
const CLOSE_LIMIT_MS = STOP_DEADLINE_MS - 2000;
/**
 * The same, once nobody is there to wait. Both are timers in this process, so neither runs while the
 * event loop is busy (reading a large PDF). On Windows the process ends with its parent anyway, when it
 * was not started detached. On macOS and Linux it ends this long after the loop is next free.
 */
const ABANDONED_DEADLINE_MS = 4000;
/**
 * A request must arrive whole, headers and body, within this. The largest body taken is 64 MiB (a
 * chunk of an upload may be that, though apps send 4 MiB), which takes 537 s at 1 Mbit/s.
 */
const REQUEST_TIMEOUT_MS = 10 * 60_000;
/** Each app holds up to six HTTP connections and a few WebSockets, so this is room for sixty and more. */
const MAX_CONNECTIONS = 1024;
/**
 * From one address (connectionLimit.ts), enough for several people behind one router. It keeps one
 * machine from holding them all by itself, though not one that has several addresses. Not limited
 * behind a proxy.
 */
const MAX_PER_ADDRESS = 256;

const MESSAGES: Record<FailureCode, string> = {
  port_in_use: 'The port is already in use.',
  database: 'The database cannot be reached.',
  database_sign_in_refused: 'The database did not sign in as expected, so it was not sent anything.',
  newer_database: 'The database was made by a newer version of redcolumn.',
  config: 'The settings are not valid.',
  unknown: 'The server stopped because of an unexpected error.',
};

if (!process.send) {
  writeSync(2, 'This server is started by the redcolumn desktop app, which talks to it over an IPC channel.\n');
  process.exit(1);
}

// pg, among others, takes settings from the environment when it is given none. NODE_OPTIONS has
// already had its effect by now, so whoever starts this process leaves it out.
for (const name of Object.keys(process.env)) {
  if (/^(PG|NODE_|NAPI_)/i.test(name)) delete process.env[name];
}

const log = pipeLog();
const logger = createLogger('info', log);
// Node would print these itself, through process.stderr, which can stop the process (pipeLog.ts).
process.removeAllListeners('warning');
process.on('warning', (warning) => logger.warn({ warning: warning.message }, warning.name));
process.on('uncaughtException', (err) => fail('unknown', err));
process.on('unhandledRejection', (err) => fail('unknown', err));

const aborted = new AbortController();
const SignInClient = scramClient((reason) => fail('database_sign_in_refused', reason));
let started: Promise<void> | null = null;
let server: Awaited<ReturnType<typeof startServer>> | null = null;
let tls: HostTls | null = null;
/** What /config.json says about this computer, as the app last told it. */
const identity = createHostIdentity();
/** The app repeats it every minute: a bad one is warned about once, until a good one comes. */
let identityRefused = false;
/** Who may create projects, as the app last said. The host alone until it says otherwise. */
let projectCreation: HostProjectCreation = 'admins';
/** The values in the start message, kept out of the log. */
let sent: string[] = [];
let ending: Promise<void> | null = null;
let deadline: NodeJS.Timeout | undefined;
let unwatch: (() => void) | undefined;
/** Every connection, TLS handshake or not. Node's closeAllConnections knows only those past it. */
const sockets = new Set<Socket>();
/** Whether a new connection may stay. */
let admit: (socket: Socket) => boolean = () => true;
const limitReached = throttled(60_000, (address: string | undefined) =>
  logger.warn({ address }, 'Closed a new connection: too many are open'),
);

/** Resolves once the message is on its way, or cannot be sent. */
function send(message: FromServer): Promise<void> {
  return new Promise((resolve) => {
    if (!process.connected) return resolve();
    process.send!(message, undefined, undefined, () => resolve());
  });
}

async function exit(code: number): Promise<never> {
  // A log pipe nobody reads keeps a write waiting, and process.exit waits for that write for ever.
  if (!(await log.flush(500))) process.kill(process.pid, 'SIGKILL');
  process.exit(code);
}

function setDeadline(ms: number): void {
  clearTimeout(deadline);
  // Ending now is safe for the database: each migration is one transaction, which PostgreSQL rolls
  // back if its connection ends before COMMIT, and unfinished work is taken up at the next start.
  deadline = setTimeout(() => process.kill(process.pid, 'SIGKILL'), ms);
  deadline.unref();
}

/** Stops listening, gives open requests a moment and closes WebSockets with code 1001. */
async function closeServer(): Promise<void> {
  unwatch?.();
  if (!server) return;
  const { app, ws, stop } = server;
  for (const client of ws.wss.clients) client.close(1001, 'Server shutting down');
  const force = setTimeout(() => {
    for (const socket of sockets) socket.destroy();
  }, GRACE_MS);
  await stop();
  clearTimeout(force);
}

/** Sends `last` once the server is closed, and exits. Only the first call counts. */
function end(code: number, last: FromServer): Promise<void> {
  ending ??= (async () => {
    aborted.abort();
    setDeadline(process.connected ? STOP_DEADLINE_MS : ABANDONED_DEADLINE_MS);
    // A start under way opens no port and closes what it has opened.
    const closed = (async () => {
      await started;
      await closeServer();
    })().catch((err: unknown) => logger.error({ err }, 'Failed to stop cleanly'));
    const limit = new AbortController();
    await Promise.race([closed, sleep(CLOSE_LIMIT_MS, undefined, { signal: limit.signal }).catch(() => {})]);
    limit.abort();
    await send(last);
    await exit(code);
  })();
  return ending;
}

function errorCode(err: unknown): string {
  return String((err as { code?: unknown } | null)?.code ?? '');
}

function track(socket: Socket): void {
  if (!admit(socket)) {
    socket.destroy();
    return;
  }
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
}

function withoutSettings(text: string): string {
  return sent.reduce((rest, value) => rest.replaceAll(value, '[setting]'), text);
}

/**
 * `reason` is shown to the person, so it holds no value from the settings. Returns at once: a start
 * under way calls this, and ending waits for that start.
 */
function fail(code: FailureCode, err?: unknown, reason = MESSAGES[code]): void {
  if (ending) return;
  // Not the error itself, whose other properties can hold what it was given. A ConfigError quotes the
  // setting, which can be a secret, so every setting is taken out of what is logged.
  const { name, message, stack } = err instanceof Error ? err : ({} as Error);
  logger.error(
    {
      code,
      errorCode: errorCode(err) || undefined,
      errorName: name,
      errorMessage: message && withoutSettings(message),
      stack: err instanceof ConfigError || !stack ? undefined : withoutSettings(stack),
    },
    reason,
  );
  // At once, so that no port opens while the end is still on its way.
  aborted.abort();
  // Later, so that `started` is set even when this is called while it is being made.
  setImmediate(() => void end(1, { type: 'failed', code, message: reason }));
}

function usable(pair: HostTls): boolean {
  try {
    createSecureContext(pair);
    return true;
  } catch {
    return false;
  }
}

function setContext(next: HostTls): void {
  (server!.app.server as unknown as HttpsServer).setSecureContext({ ...next, minVersion: 'TLSv1.2' });
}

async function connectOnce(databaseUrl: string): Promise<void> {
  const client = new SignInClient({ connectionString: databaseUrl, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('SELECT 1');
  } finally {
    client.end().catch(() => {});
  }
}

async function start(message: Extract<ToServer, { type: 'start' }>): Promise<void> {
  // Only what was sent: nothing is taken from the environment.
  const env: Record<string, string> = { AUTO_MIGRATE: 'false', ...message.env };
  // The bundle carries PDFium beside dist/, and names it even when the file is missing, so that the
  // server does not start. Run from source (hosted.ts), it finds its own.
  if (import.meta.url.endsWith('.mjs')) env.PDFIUM_WASM_PATH = fileURLToPath(new URL('../pdfium.wasm', import.meta.url));
  // As sent and as the server reads them, without the spaces around. Longest first: one value can be
  // part of another.
  sent = Object.values(message.env)
    .flatMap((value) => [value, value.trim()])
    .filter((value) => value.length >= 8)
    .sort((a, b) => b.length - a.length);
  tls = message.tls;
  const used = tls;
  let databaseUrl = '';
  try {
    if (!usable(used)) throw new ConfigError('The key and certificate cannot be used');
    const config = loadConfig(env);
    databaseUrl = config.databaseUrl;
    // Behind a proxy every connection comes from its address.
    if (!config.trustProxy) {
      admit = connectionLimit({ perAddress: MAX_PER_ADDRESS, total: MAX_CONNECTIONS, onRefused: limitReached });
    }
    await connectOnce(databaseUrl);
    if (aborted.signal.aborted) return;
    // From here on, so that a database that stops answering during the start is noticed too.
    unwatch = watchDatabase(
      () => connectOnce(databaseUrl),
      (err) => fail('database', err, 'The connection to the database was lost.'),
    );
    if (!config.autoMigrate) {
      const pool = createPool(databaseUrl, SignInClient);
      const found = await checkMigrations(pool).finally(() => pool.end());
      if (found.unknown.length) throw new MigrationRefusal('database_newer', 'The database is newer than this build');
      if (found.mismatched.length) throw new Error(`Migrations differ: ${found.mismatched.join(', ')}`);
      if (found.pending.length) {
        setImmediate(() => void end(0, { type: 'migrations-pending', count: found.pending.length }));
        return;
      }
      await send({ type: 'checked' });
    }
    if (aborted.signal.aborted) return;
    server = await startServer(env, {
      tls: used,
      hostIdentity: identity.get,
      projectCreation,
      Client: SignInClient,
      logger,
      signal: aborted.signal,
      onMigrated: () => send({ type: 'checked' }),
      frontPage: true,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      maxConnections: MAX_CONNECTIONS,
      onConnection: track,
    });
    // Node closes what is over the limit itself, without a word.
    server.app.server.on('drop', (dropped?: { remoteAddress?: string }) => limitReached(dropped?.remoteAddress));
    if (aborted.signal.aborted) return;
    if (tls !== used) setContext(tls);
    // Changed while it was starting.
    server.setProjectCreation(projectCreation);
    await send({ type: 'ready', port: (server.app.server.address() as { port: number }).port });
  } catch (err) {
    if (aborted.signal.aborted) return;
    fail(await failureCode(err, databaseUrl), err);
  }
}

/** What Postgres and pg say when a connection that was made goes away. */
function isLostConnection(err: unknown): boolean {
  if (/^(57P0[123]|08\w{3}|ECONNRESET|EPIPE|ETIMEDOUT)$/.test(errorCode(err))) return true;
  return err instanceof Error && /Connection terminated|not queryable/.test(err.message);
}

async function failureCode(err: unknown, databaseUrl: string): Promise<FailureCode> {
  if (err instanceof MigrationRefusal) return err.code === 'database_newer' ? 'newer_database' : 'unknown';
  if (err instanceof ConfigError) return 'config';
  if (errorCode(err) === SIGN_IN_REFUSED) return 'database_sign_in_refused';
  if (errorCode(err) === 'EADDRINUSE' || (err as { syscall?: string }).syscall === 'listen') return 'port_in_use';
  // Lost during the start: it may well be back by now.
  if (isLostConnection(err)) return 'database';
  if (databaseUrl && !(await connectOnce(databaseUrl).then(() => true, () => false))) return 'database';
  return 'unknown';
}

function onMessage(value: unknown): void {
  const parsed = parseToServer(value);
  if (!parsed || ending) return;
  if ('invalid' in parsed) {
    if (parsed.invalid === 'start' && !started) fail('config', undefined, parsed.reason);
    else logger.warn({ reason: parsed.reason }, 'Ignored a message from the app');
    return;
  }
  const { message } = parsed;
  if (message.type === 'start') {
    if (message.identity && !started) identity.set(message.identity);
    if (message.projectCreation && !started) projectCreation = message.projectCreation;
    started ??= start(message);
  } else if (message.type === 'stop') {
    void end(0, { type: 'stopped' });
  } else if (message.type === 'status') {
    if (server) void send({ type: 'status', ...server.ws.counts(message.except) });
  } else if (message.type === 'project-creation') {
    projectCreation = message.value;
    server?.setProjectCreation(projectCreation);
    void send({ type: 'project-creation', value: projectCreation });
  } else if (message.type === 'identity') {
    const taken = identity.set(message);
    if (!taken && !identityRefused) logger.warn('Saying nothing about where this computer is, or what was said before: the app sent nothing usable');
    identityRefused = !taken;
  } else if (message.type === 'tls') {
    const next = { key: message.key, cert: message.cert };
    if (!usable(next)) {
      logger.warn('Kept the old certificate: the new one cannot be used');
      return;
    }
    tls = next;
    if (server) setContext(next);
  }
}

function abandoned(): void {
  if (ending) setDeadline(ABANDONED_DEADLINE_MS);
  else void end(0, { type: 'stopped' });
}

process.on('message', onMessage);
process.on('disconnect', abandoned);
process.on('SIGINT', () => void end(0, { type: 'stopped' }));
process.on('SIGTERM', () => void end(0, { type: 'stopped' }));
if (!process.connected) abandoned();

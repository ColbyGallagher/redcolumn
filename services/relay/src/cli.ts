#!/usr/bin/env -S node --experimental-strip-types
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_SESSION_BURST, DEFAULT_SESSIONS_PER_HOUR } from './rateLimit.ts';
import { createRelay, DEFAULT_MAX_STREAMS, relayServer } from './server.ts';
import { diskBacking, memoryBacking, RelayStore } from './store.ts';

/**
 * Starts a relay: `pnpm relay` from the repository root, or `node --experimental-strip-types
 * services/relay/src/cli.ts`. Every option can also come from the environment (in brackets).
 *
 *   --port 8787            [RELAY_PORT]   where to listen
 *   --host 0.0.0.0         [RELAY_HOST]
 *   --data ./relay-data    [RELAY_DATA]   where sessions are kept; --memory keeps them in memory
 *   --web apps/web/dist    [RELAY_WEB]    also serve the built web app (by default the
 *                                        repository's own build, when there is one)
 *   --cert, --key          [RELAY_TLS_CERT, RELAY_TLS_KEY]  serve HTTPS (browsers need it on a LAN)
 *   --origins a,b          [RELAY_ALLOWED_ORIGINS]  web app origins allowed to call it (default: any)
 *   --max-file-mb 200      [RELAY_MAX_FILE_MB]
 *   --max-total-gb 20      [RELAY_MAX_TOTAL_GB]
 *   --upload-timeout-min 15 [RELAY_UPLOAD_TIMEOUT_MIN]  how long one upload may take to arrive
 *   --session-burst 20     [RELAY_SESSION_BURST]  sessions one address may start at once (0: no limit)
 *   --sessions-per-hour 60 [RELAY_SESSIONS_PER_HOUR]  how fast that allowance comes back
 *   --max-streams 5000     [RELAY_MAX_STREAMS]  event streams open at once, all sessions together
 *   --trust-proxy          [RELAY_TRUST_PROXY=1]  reached only through a proxy: count addresses
 *                                        from X-Forwarded-For
 */

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    host: { type: 'string' },
    data: { type: 'string' },
    memory: { type: 'boolean' },
    web: { type: 'string' },
    cert: { type: 'string' },
    key: { type: 'string' },
    origins: { type: 'string' },
    'max-file-mb': { type: 'string' },
    'max-total-gb': { type: 'string' },
    'max-streams': { type: 'string' },
    'upload-timeout-min': { type: 'string' },
    'session-burst': { type: 'string' },
    'sessions-per-hour': { type: 'string' },
    'trust-proxy': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});

if (values.help) {
  console.log('redcolumn relay: Live Sessions without a Microsoft account. See docs/self-host/relay.md.');
  process.exit(0);
}

const env = process.env;
const port = Number(values.port ?? env.RELAY_PORT ?? 8787);
const host = values.host ?? env.RELAY_HOST ?? '0.0.0.0';
const memory = values.memory || env.RELAY_MEMORY === '1';
const dataDir = path.resolve(values.data ?? env.RELAY_DATA ?? 'relay-data');
// The repository's own web build, when it has been built and nothing else is named.
const builtWeb = path.resolve(import.meta.dirname, '../../../apps/web/dist');
const webDir = values.web ?? env.RELAY_WEB ?? (fs.existsSync(path.join(builtWeb, 'index.html')) ? builtWeb : null);
const cert = values.cert ?? env.RELAY_TLS_CERT;
const key = values.key ?? env.RELAY_TLS_KEY;
const origins = (values.origins ?? env.RELAY_ALLOWED_ORIGINS ?? '*').split(',').map((s) => s.trim()).filter(Boolean);
const mb = Number(values['max-file-mb'] ?? env.RELAY_MAX_FILE_MB ?? 200);
const gb = Number(values['max-total-gb'] ?? env.RELAY_MAX_TOTAL_GB ?? 20);
const uploadMin = values['upload-timeout-min'] ?? env.RELAY_UPLOAD_TIMEOUT_MIN;
const sessionBurst = Number(values['session-burst'] ?? env.RELAY_SESSION_BURST ?? DEFAULT_SESSION_BURST);
const sessionsPerHour = Number(values['sessions-per-hour'] ?? env.RELAY_SESSIONS_PER_HOUR ?? DEFAULT_SESSIONS_PER_HOUR);
const trustProxy = values['trust-proxy'] || env.RELAY_TRUST_PROXY === '1';
const maxStreams = Number(values['max-streams'] ?? env.RELAY_MAX_STREAMS ?? DEFAULT_MAX_STREAMS);
for (const [name, n] of [['--session-burst', sessionBurst], ['--sessions-per-hour', sessionsPerHour], ['--max-streams', maxStreams]] as const) {
  if (!Number.isFinite(n) || n < 0) {
    console.error(`${name} must be a number, 0 or more.`);
    process.exit(1);
  }
}

if (webDir && !fs.existsSync(path.join(webDir, 'index.html'))) {
  console.error(`No built web app in ${webDir} (run \`pnpm build\` first).`);
  process.exit(1);
}

const store = new RelayStore(memory ? memoryBacking() : diskBacking(dataDir), { maxFileBytes: mb * 1024 * 1024, maxTotalBytes: gb * 1024 * 1024 * 1024 });
await store.load();
const relay = createRelay({ store, allowedOrigins: origins, webDir, sessionRate: { burst: sessionBurst, perHour: sessionsPerHour }, trustProxy, maxStreams, log: (line) => console.log(`${new Date().toISOString()} ${line}`) });
const server = relayServer(relay, { ...(cert && key ? { tls: { cert: fs.readFileSync(cert), key: fs.readFileSync(key) } } : {}), ...(uploadMin ? { uploadTimeoutMs: Number(uploadMin) * 60_000 } : {}) });
server.listen(port, host, () => {
  const scheme = cert && key ? 'https' : 'http';
  console.log(`redcolumn relay on ${scheme}://${host === '0.0.0.0' ? 'localhost' : host}:${port} (${memory ? 'in memory' : dataDir}, ${store.folderCount} sessions)${webDir ? ', serving the web app' : ''}`);
  if (scheme === 'http' && host !== '127.0.0.1' && host !== 'localhost') {
    console.log('Note: browsers only encrypt sessions on https or localhost. On a network, use --cert/--key or the compose file with Caddy.');
  }
});
const stop = () => {
  relay.close();
  server.close(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// The messages between the desktop app and the server process it runs (hosted.ts), sent over Node's
// IPC channel. This file imports nothing, so that the app, which may not import the server, can hold
// a copy of the same shape.

export interface HostTls {
  /** PEM. */
  key: string;
  cert: string;
}

export type ToServer =
  | { type: 'start'; env: Record<string, string>; tls: HostTls }
  | ({ type: 'tls' } & HostTls)
  | { type: 'status' }
  | { type: 'stop' };

export type FailureCode =
  | 'port_in_use'
  | 'database'
  /** It did not ask for SCRAM-SHA-256, or did not prove that it knows the password. */
  | 'database_sign_in_refused'
  | 'newer_database'
  | 'config'
  | 'unknown';

export type FromServer =
  | { type: 'ready'; port: number }
  | { type: 'status'; people: number; connections: number }
  | { type: 'migrations-pending'; count: number }
  | { type: 'failed'; code: FailureCode; message: string }
  | { type: 'stopped' };

/** The only settings a start message may carry. */
export const HOST_SETTINGS = [
  'DATABASE_URL',
  'HOST',
  'PORT',
  'BLOB_DIR',
  'COOKIE_SECURE',
  'TRUST_PROXY',
  'TOTP_ENCRYPTION_KEY',
  'PUBLIC_ORIGIN',
  'AUTO_MIGRATE',
  'DESKTOP_DIRECT_AUTH',
] as const;

const REQUIRED_SETTINGS = ['DATABASE_URL', 'BLOB_DIR'] as const;
const MAX_VALUE_LENGTH = 4096;

/** `reason` never holds a value from the message. */
export type Parsed = { message: ToServer } | { invalid: 'start' | 'tls'; reason: string } | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPem(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('-----BEGIN ') && value.length <= 16 * MAX_VALUE_LENGTH;
}

/** Null for a message of an unknown type, which is ignored. */
export function parseToServer(value: unknown): Parsed {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'status':
    case 'stop':
      return { message: { type: value.type } };
    case 'tls': {
      const { key, cert } = value;
      if (!isPem(key) || !isPem(cert)) return { invalid: 'tls', reason: 'The key and certificate must be PEM text.' };
      return { message: { type: 'tls', key, cert } };
    }
    case 'start': {
      const { env, tls } = value;
      const invalid = (reason: string): Parsed => ({ invalid: 'start', reason });
      if (!isRecord(env)) return invalid('The settings are missing.');
      const allowed = new Set<string>(HOST_SETTINGS);
      const settings: Record<string, string> = {};
      for (const [name, setting] of Object.entries(env)) {
        if (!allowed.has(name)) return invalid('A setting was sent that the server does not take.');
        if (typeof setting !== 'string' || setting.length > MAX_VALUE_LENGTH || setting.includes('\0')) {
          return invalid(`${name} must be text.`);
        }
        settings[name] = setting;
      }
      const missing = REQUIRED_SETTINGS.find((name) => !settings[name]?.trim());
      if (missing) return invalid(`${missing} is required.`);
      if (!isRecord(tls) || !isPem(tls.key) || !isPem(tls.cert)) return invalid('The key and certificate must be PEM text.');
      return { message: { type: 'start', env: settings, tls: { key: tls.key, cert: tls.cert } } };
    }
    default:
      return null;
  }
}

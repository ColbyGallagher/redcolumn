// The messages between the desktop app and the server process it runs (hosted.ts), sent over Node's
// IPC channel. This file imports nothing, so that the app, which may not import the server, can hold
// a copy of the same shape.

export interface HostTls {
  /** PEM. */
  key: string;
  cert: string;
}

/** What the server says about itself in /config.json. hostIdentity.ts decides what is usable. */
export interface HostIdentityMessage {
  id: string;
  name: string;
  addresses: string[];
}

/** Who may create projects (projectCreation.ts, which this file may not import). */
export type HostProjectCreation = 'everyone' | 'admins';

export type ToServer =
  | { type: 'start'; env: Record<string, string>; tls: HostTls; identity?: HostIdentityMessage; projectCreation?: HostProjectCreation }
  /** Answered with the same, once taken. */
  | { type: 'project-creation'; value: HostProjectCreation }
  | ({ type: 'tls' } & HostTls)
  | ({ type: 'identity' } & HostIdentityMessage)
  /** `except`: a user id, whose connections are not counted: the host's own app, to the person hosting. */
  | { type: 'status'; except?: string }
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
  /** The data has been looked at and is as this build needs it. The server is being started. */
  | { type: 'checked' }
  /** `elsewhere`: one of the connections is from another device. */
  | { type: 'status'; people: number; connections: number; elsewhere?: true }
  | { type: 'project-creation'; value: HostProjectCreation }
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

/** The three fields, or null when they are not the right shape. */
function identityOf(value: unknown): HostIdentityMessage | null {
  if (!isRecord(value)) return null;
  const { id, name, addresses } = value;
  if (typeof id !== 'string' || typeof name !== 'string' || !Array.isArray(addresses) || addresses.length > 64) return null;
  return addresses.every((a) => typeof a === 'string') ? { id, name, addresses } : null;
}

const isProjectCreation = (value: unknown): value is HostProjectCreation => value === 'everyone' || value === 'admins';

/** Null for a message of an unknown type, or a bad identity or choice, which are ignored. */
export function parseToServer(value: unknown): Parsed {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'status': {
      const { except } = value;
      return { message: { type: 'status', ...(typeof except === 'string' && except && except.length <= 100 ? { except } : {}) } };
    }
    case 'stop':
      return { message: { type: 'stop' } };
    case 'project-creation':
      return isProjectCreation(value.value) ? { message: { type: 'project-creation', value: value.value } } : null;
    case 'identity': {
      const identity = identityOf(value);
      return identity && { message: { type: 'identity', ...identity } };
    }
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
      const { projectCreation } = value;
      if (projectCreation !== undefined && !isProjectCreation(projectCreation)) return invalid('The choice of who may create projects is not one of the two.');
      // A bad one is no reason not to host: the server then says nothing about itself.
      const identity = identityOf(value.identity);
      return {
        message: {
          type: 'start',
          env: settings,
          tls: { key: tls.key, cert: tls.cert },
          ...(identity ? { identity } : {}),
          ...(projectCreation ? { projectCreation } : {}),
        },
      };
    }
    default:
      return null;
  }
}

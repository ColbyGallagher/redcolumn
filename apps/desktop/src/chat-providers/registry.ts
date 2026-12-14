import path from 'node:path';
import { KeyBroker } from './keys';
import { CHAT_HOSTS, type KeyProvider } from './hosts';

/**
 * The chat services the main process makes calls for. The page names a service by id
 * (window.redcolumn.chat, ipc.ts); each one keeps its own sign-in. The API-key services are built
 * in; another (Glean) adds itself with registerChatBroker from its own folder.
 */

/** What the page learns about a sign-in: never the key or token. */
export interface ChatAccountInfo {
  provider: string;
  /** The address the calls go to (shown with Sign Out). */
  address: string;
  method: string;
  /** The model the person typed at sign-in, when the service asked for one. */
  model?: string;
}

export interface ChatBroker {
  account(): Promise<ChatAccountInfo | null>;
  /** Checks and saves what the sign-in form sent (a key, an address, a token...). */
  connect(values: Readonly<Record<string, string>>): Promise<ChatAccountInfo | { error: string }>;
  /** Signs in through the service in the system browser, where it offers that. */
  browse?(values: Readonly<Record<string, string>>): Promise<ChatAccountInfo>;
  signOut(): Promise<void>;
  /** One call from the service's table; the body streams to onChunk, then the status comes back (401 with no sign-in). */
  request(id: string, call: unknown, body: unknown, onChunk: (text: string) => void): Promise<{ status: number; retryAfter: string | null }>;
  cancel(id: string): void;
}

export interface ChatBrokerContext {
  /** The app's user data folder, where sign-ins are saved. */
  userData: string;
  /** Encrypts with the OS key store, or null when it is not available. */
  encrypt: (text: string) => Buffer | null;
  decrypt: (data: Buffer) => string;
  openExternal: (url: string) => Promise<void>;
  fetch?: typeof fetch;
}

type Factory = (context: ChatBrokerContext) => ChatBroker;

const factories = new Map<string, Factory>();

export function registerChatBroker(id: string, factory: Factory) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(id) || Object.hasOwn(CHAT_HOSTS, id)) throw new Error(`Bad chat service id: ${id}`);
  factories.set(id, factory);
}

/** Every service's broker: the API-key ones (sharing one saved file) and those registered. */
export function createChatBrokers(context: ChatBrokerContext): Map<string, ChatBroker> {
  const keys = new KeyBroker({ file: path.join(context.userData, 'chat-keys.json'), encrypt: context.encrypt, decrypt: context.decrypt, fetch: context.fetch });
  const brokers = new Map<string, ChatBroker>();
  for (const provider of Object.keys(CHAT_HOSTS) as KeyProvider[]) brokers.set(provider, keys.broker(provider));
  for (const [id, factory] of factories) brokers.set(id, factory(context));
  return brokers;
}

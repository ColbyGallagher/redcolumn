/**
 * Where each API-key chat service is, and the only calls the app makes to it. No imports: the web
 * app's Chat panel uses it too (apps/web/src/chat/providers/), so the desktop main process (which
 * holds the keys and makes the calls) and a browser tab (which keeps a key in memory) agree on the
 * addresses, the paths and the headers. A key is only ever sent to the address it was entered with.
 */

export const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export type KeyProvider = 'claude' | 'openai' | 'compatible';
export type ChatCall = 'chat' | 'models';

interface HostEntry {
  /** The service's API address; null when the person must type one (an OpenAI-compatible server). */
  defaultBase: string | null;
  /** False when a server may need no key (a local Ollama or LM Studio). */
  keyRequired: boolean;
  calls: Record<ChatCall, { method: 'GET' | 'POST'; path: string }>;
  /** The headers that carry the key, and any the API requires. */
  headers(key: string, browser: boolean): Record<string, string>;
}

const OPENAI_CALLS = { chat: { method: 'POST', path: '/chat/completions' }, models: { method: 'GET', path: '/models' } } as const;
const bearer = (key: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});

export const CHAT_HOSTS: Record<KeyProvider, HostEntry> = {
  // Anthropic Messages API: https://docs.anthropic.com/en/api/messages, /en/api/models-list.
  claude: {
    defaultBase: 'https://api.anthropic.com/v1',
    keyRequired: true,
    calls: { chat: { method: 'POST', path: '/messages' }, models: { method: 'GET', path: '/models?limit=100' } },
    // Anthropic answers a page's own request (CORS) only when it says so with this header.
    headers: (key, browser) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01', ...(browser ? { 'anthropic-dangerous-direct-browser-access': 'true' } : {}) }),
  },
  // OpenAI Chat Completions: https://platform.openai.com/docs/api-reference/chat, /models.
  openai: { defaultBase: 'https://api.openai.com/v1', keyRequired: true, calls: OPENAI_CALLS, headers: bearer },
  // Any server that speaks the same API: OpenRouter (Hermes and others), Ollama, LM Studio, vLLM.
  compatible: { defaultBase: null, keyRequired: false, calls: OPENAI_CALLS, headers: bearer },
};

export function isKeyProvider(value: unknown): value is KeyProvider {
  return typeof value === 'string' && Object.hasOwn(CHAT_HOSTS, value);
}

export function isChatCall(value: unknown): value is ChatCall {
  return value === 'chat' || value === 'models';
}

/** A request body larger than this is refused: a long conversation with a few pictures stays below it. */
export const MAX_CHAT_BODY = 8_000_000;

/**
 * The API address from what the person typed: an https URL (any path, such as
 * https://openrouter.ai/api/v1), or plain http on this computer only (Ollama, LM Studio). No user
 * name, query or fragment. Null when it is none of these.
 */
export function chatBase(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** A key as typed: printable ASCII with no spaces, or empty. */
export function cleanKey(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const key = input.trim();
  return key === '' || /^[\x21-\x7e]{8,4096}$/.test(key) ? key : null;
}

export interface ChatRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

/** The request for one call, or null when it is not one the table allows. */
export function chatRequest(provider: KeyProvider, base: string, key: string, call: unknown, body: unknown, browser: boolean): ChatRequest | null {
  const host = CHAT_HOSTS[provider];
  if (!isChatCall(call)) return null;
  const { method, path } = host.calls[call];
  const headers = { ...host.headers(key, browser), accept: 'application/json, text/event-stream' };
  if (method === 'GET') return { url: `${base}${path}`, method, headers };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const json = JSON.stringify(body);
  if (json.length > MAX_CHAT_BODY) return null;
  return { url: `${base}${path}`, method, headers: { ...headers, 'content-type': 'application/json' }, body: json };
}

/** Why a sign-in was refused, for the page to say in the person's language. */
export type KeyError = 'address' | 'noAddress' | 'key' | 'noKey' | 'unreachable' | 'rejected';

/** The sign-in form's values checked: the address (the service's own when none was typed), the key and an optional model. */
export function keyValues(provider: KeyProvider, values: Readonly<Record<string, string | undefined>>): { base: string; key: string; model: string } | { error: KeyError } {
  const host = CHAT_HOSTS[provider];
  const typed = values.address?.trim() ?? '';
  const base = typed ? chatBase(typed) : host.defaultBase;
  if (!base) return { error: typed ? 'address' : 'noAddress' };
  const key = cleanKey(values.key ?? '');
  if (key === null) return { error: 'key' };
  if (host.keyRequired && !key) return { error: 'noKey' };
  return { base, key, model: (values.model ?? '').trim().slice(0, 200) };
}

/** What a check of the key against the model list means: 401 and 403 refuse it; a server with no list (404) is taken as it is. */
export function keyCheck(status: number | null): KeyError | null {
  if (status === null) return 'unreachable';
  return status === 401 || status === 403 ? 'rejected' : null;
}

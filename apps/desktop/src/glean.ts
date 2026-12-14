import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeAtomic } from './atomic';
import { listenForCode, SignInRefused } from './loopback';
import { GLEAN_API, gleanOrigin, gleanUploads, isGleanPath, LOOPBACK, type GleanPath } from './gleanOrigin';
import { pkcePair } from './pkce';

export { gleanOrigin, type GleanPath };

/**
 * Glean sign-in and the Glean calls the Chat panel makes (apps/web/src/chat/glean.ts). Like the
 * Microsoft Graph broker (graph.ts), the page never holds the token: it asks the main process for
 * each call, and only POSTs to the paths in GLEAN_API (chat and the agent list) on the instance
 * the person signed in to are sent it. The token is saved encrypted with the operating
 * system's key store (safeStorage), as the Microsoft sign-in is.
 *
 * Glean's REST API only answers Glean's own websites (CORS), so the page could not call it anyway.
 */


/** A request body larger than this is refused: a long conversation with tool results stays far below it. */
const MAX_BODY = 8_000_000;

/** Scopes asked for in an OAuth sign-in, when the instance offers them. */
const SCOPES = ['chat', 'agents', 'offline_access'];

/** An https URL, or http on this computer: where a token may be sent. */
function safeEndpoint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return url.href;
  } catch {
    // Not a URL.
  }
  return null;
}

interface Saved {
  origin: string;
  method: 'token' | 'oauth';
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  clientId?: string;
  tokenEndpoint?: string;
}

/** What the page is told about the sign-in: never the token. */
export interface GleanAccount {
  origin: string;
  method: 'token' | 'oauth';
}

export interface GleanReply {
  status: number;
  retryAfter: string | null;
}

export interface GleanDeps {
  /** The saved sign-in, in the app's user data folder. */
  file: string;
  /** Encrypts with the OS key store, or null when it is not available (the file is then plain, mode 600). */
  encrypt: (text: string) => Buffer | null;
  decrypt: (data: Buffer) => string;
  openExternal: (url: string) => Promise<void>;
  fetch?: typeof fetch;
  /**
   * The apps registered with each Glean instance (OAuth Dynamic Client Registration), reused for
   * every sign-in to that instance and kept after Sign Out. Beside `file` when not given.
   */
  clientsFile?: string;
  /** How long a browser sign-in may take. */
  signInTimeoutMs?: number;
}

/** An OAuth endpoint refused; `code` is its `error` (RFC 6749 5.2), when it sent one. */
export class GleanOAuthError extends Error {
  readonly code: string;
  constructor(code: string, reason: string) {
    super(`Glean sign-in failed: ${reason}`);
    this.code = code;
  }
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !json || typeof json !== 'object') {
    const code = typeof json?.error === 'string' ? json.error : '';
    const reason = typeof json?.error_description === 'string' ? json.error_description : code || `${res.status}`;
    throw new GleanOAuthError(code, reason);
  }
  return json;
}

/** The app as registered with one Glean instance. */
interface RegisteredClient {
  clientId: string;
  /** The registration endpoint it came from: a different one means a different server. */
  registrationEndpoint: string;
  /** The loopback redirect it was registered with; sign-in listens on the same port. */
  redirectUri: string;
  /** RFC 7592 client configuration endpoint and its token, when the server gave them. */
  registrationClientUri?: string;
  registrationAccessToken?: string;
}

/** Errors that mean the instance no longer knows the registered client, so it is registered again. */
const CLIENT_REJECTED = new Set(['invalid_client', 'unauthorized_client']);

function clientRejected(err: unknown): boolean {
  return (err instanceof SignInRefused || err instanceof GleanOAuthError) && CLIENT_REJECTED.has(err.code);
}

export class GleanBroker {
  private deps: GleanDeps;
  private saved: Saved | null | undefined;
  private flow: { close: (reason?: Error) => void } | null = null;
  private requests = new Map<string, AbortController>();
  private refreshing: Promise<Saved | null> | null = null;

  constructor(deps: GleanDeps) {
    this.deps = deps;
  }

  private get fetch() {
    return this.deps.fetch ?? fetch;
  }

  private async load(): Promise<Saved | null> {
    if (this.saved !== undefined) return this.saved;
    try {
      const raw = await fs.readFile(this.deps.file);
      const text = raw.subarray(0, 4).toString() === 'enc:' ? this.deps.decrypt(raw.subarray(4)) : raw.toString('utf8');
      const saved = JSON.parse(text) as Partial<Saved>;
      const origin = gleanOrigin(saved.origin);
      this.saved = origin && origin === saved.origin && typeof saved.accessToken === 'string' && saved.accessToken && (saved.method === 'token' || saved.method === 'oauth') ? (saved as Saved) : null;
    } catch {
      this.saved = null;
    }
    return this.saved;
  }

  private async store(saved: Saved) {
    await fs.mkdir(path.dirname(this.deps.file), { recursive: true });
    const json = JSON.stringify(saved);
    const encrypted = this.deps.encrypt(json);
    await writeAtomic(this.deps.file, encrypted ? Buffer.concat([Buffer.from('enc:'), encrypted]) : json, { mode: 0o600 });
    this.saved = saved;
  }

  async account(): Promise<GleanAccount | null> {
    const saved = await this.load();
    return saved ? { origin: saved.origin, method: saved.method } : null;
  }

  async signOut() {
    this.flow?.close();
    for (const controller of this.requests.values()) controller.abort();
    this.saved = null;
    await fs.unlink(this.deps.file).catch(() => undefined);
  }

  /**
   * Signs in with a token the person made in Glean (a user-scoped Client API token). It is checked
   * against the instance first, so a typo is caught here and not on the first message.
   */
  async useToken(instance: unknown, token: unknown): Promise<GleanAccount> {
    const origin = gleanOrigin(instance);
    if (!origin) throw new Error('That is not a Glean instance name or address.');
    if (typeof token !== 'string' || !/^[\x21-\x7e]{8,4096}$/.test(token.trim())) throw new Error('That token is not valid.');
    const accessToken = token.trim();
    const check = async (apiPath: GleanPath) => {
      const res = await this.fetch(`${origin}${GLEAN_API[apiPath]}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: '{}',
      }).catch(() => null);
      if (!res) throw new Error('Glean could not be reached at that address.');
      await res.body?.cancel().catch(() => undefined);
      return res.status;
    };
    let status = await check('agents');
    // An instance without the Platform API: ask the older agent list instead.
    if (status === 404) status = await check('agents/legacy');
    if (status === 401) throw new Error('Glean did not accept that token.');
    await this.store({ origin, method: 'token', accessToken });
    return { origin, method: 'token' };
  }

  private get clientsFile() {
    return this.deps.clientsFile ?? path.join(path.dirname(this.deps.file), 'glean-clients.json');
  }

  private async readClients(): Promise<Record<string, RegisteredClient>> {
    try {
      const raw = await fs.readFile(this.clientsFile);
      const text = raw.subarray(0, 4).toString() === 'enc:' ? this.deps.decrypt(raw.subarray(4)) : raw.toString('utf8');
      const json = JSON.parse(text) as unknown;
      return json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, RegisteredClient>) : {};
    } catch {
      return {};
    }
  }

  private async writeClients(clients: Record<string, RegisteredClient>) {
    await fs.mkdir(path.dirname(this.clientsFile), { recursive: true });
    const json = JSON.stringify(clients);
    const encrypted = this.deps.encrypt(json);
    await writeAtomic(this.clientsFile, encrypted ? Buffer.concat([Buffer.from('enc:'), encrypted]) : json, { mode: 0o600 });
  }

  /** The client registered with this instance's registration endpoint, if it is still usable. */
  private async savedClient(origin: string, registrationEndpoint: string): Promise<RegisteredClient | null> {
    const client = (await this.readClients())[origin];
    if (!client || typeof client.clientId !== 'string' || !client.clientId || client.registrationEndpoint !== registrationEndpoint) return null;
    const redirect = safeEndpoint(client.redirectUri);
    if (!redirect || !LOOPBACK.has(new URL(redirect).hostname)) return null;
    // RFC 7592: ask the server whether it still has the client, when it said where to ask.
    const configUri = safeEndpoint(client.registrationClientUri);
    if (configUri && client.registrationAccessToken) {
      const res = await this.fetch(configUri, { headers: { authorization: `Bearer ${client.registrationAccessToken}` } }).catch(() => null);
      await res?.body?.cancel().catch(() => undefined);
      if (res && (res.status === 401 || res.status === 403 || res.status === 404)) {
        await this.forgetClient(origin);
        return null;
      }
    }
    return client;
  }

  private async forgetClient(origin: string) {
    const clients = await this.readClients();
    if (!(origin in clients)) return;
    delete clients[origin];
    await this.writeClients(clients);
  }

  private async register(origin: string, registrationEndpoint: string, redirectUri: string, scope: string): Promise<RegisteredClient> {
    const json = await readJson(
      await this.fetch(registrationEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'redcolumn', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope }),
      }),
    );
    const clientId = typeof json.client_id === 'string' ? json.client_id : '';
    if (!clientId) throw new Error('Glean did not register the app for sign-in.');
    const configUri = safeEndpoint(json.registration_client_uri);
    const client: RegisteredClient = {
      clientId,
      registrationEndpoint,
      redirectUri,
      ...(configUri && typeof json.registration_access_token === 'string' && json.registration_access_token ? { registrationClientUri: configUri, registrationAccessToken: json.registration_access_token } : {}),
    };
    await this.writeClients({ ...(await this.readClients()), [origin]: client });
    return client;
  }

  /**
   * Signs in through Glean's own OAuth server in the system browser: authorization code with PKCE
   * (RFC 7636), the redirect caught on a loopback port (RFC 8252), and the app registered as a
   * public client by Dynamic Client Registration (RFC 7591) because no client id can be shipped
   * that works for every Glean instance. The registration is made once per instance and reused;
   * it is made again only when the instance rejects it (invalid_client or unauthorized_client,
   * or RFC 7592 says it is gone), or the port it was registered with is taken. An instance whose
   * admin has turned registration off answers with an error, and the person pastes a token instead.
   */
  async signIn(instance: unknown): Promise<GleanAccount> {
    const origin = gleanOrigin(instance);
    if (!origin) throw new Error('That is not a Glean instance name or address.');
    const meta = await readJson(await this.fetch(`${origin}/.well-known/oauth-authorization-server`).catch(() => {
      throw new Error('Glean could not be reached at that address.');
    }));
    const authorize = safeEndpoint(meta.authorization_endpoint);
    const tokenEndpoint = safeEndpoint(meta.token_endpoint);
    const register = safeEndpoint(meta.registration_endpoint);
    if (!authorize || !tokenEndpoint) throw new Error('This Glean instance does not offer sign-in for apps. Paste a token instead.');
    if (!register) throw new Error('This Glean instance does not let apps register for sign-in. Paste a token instead.');
    const supported = Array.isArray(meta.scopes_supported) ? meta.scopes_supported.filter((s): s is string => typeof s === 'string') : null;
    // Instances list the scopes in lower case; Glean's docs write them in capitals. Ask in the instance's spelling.
    const scope = SCOPES.map((s) => (supported ? supported.find((x) => x.toLowerCase() === s) : s)).filter((s): s is string => !!s).join(' ');
    const endpoints = { origin, authorize, tokenEndpoint, register, scope };
    const saved = await this.savedClient(origin, register);
    try {
      return await this.authorizeWith(endpoints, saved);
    } catch (err) {
      // A saved registration the instance no longer accepts: register again, once.
      if (!saved || !clientRejected(err)) throw err;
      await this.forgetClient(origin);
      return this.authorizeWith(endpoints, null);
    }
  }

  private async authorizeWith(
    { origin, authorize, tokenEndpoint, register, scope }: { origin: string; authorize: string; tokenEndpoint: string; register: string; scope: string },
    saved: RegisteredClient | null,
  ): Promise<GleanAccount> {
    this.flow?.close();
    const state = randomBytes(16).toString('base64url');
    let client = saved;
    let loop: Awaited<ReturnType<typeof listenForCode>>;
    try {
      loop = await listenForCode(state, this.deps.signInTimeoutMs, client ? Number(new URL(client.redirectUri).port) : 0);
    } catch (err) {
      if (!client || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      // The registered port is taken: a new port needs a new registration.
      client = null;
      loop = await listenForCode(state, this.deps.signInTimeoutMs);
    }
    const flow = { close: loop.close };
    this.flow = flow;
    try {
      client ??= await this.register(origin, register, loop.redirectUri, scope);
      const { verifier, challenge } = pkcePair();
      const url = new URL(authorize);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', client.clientId);
      url.searchParams.set('redirect_uri', loop.redirectUri);
      url.searchParams.set('scope', scope);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');
      await this.deps.openExternal(url.href);
      const code = await loop.code;
      const json = await readJson(
        await this.fetch(tokenEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: loop.redirectUri, client_id: client.clientId, code_verifier: verifier }),
        }),
      );
      await this.store({ origin, method: 'oauth', clientId: client.clientId, tokenEndpoint, ...tokens(json) });
      return { origin, method: 'oauth' };
    } finally {
      loop.close();
      if (this.flow === flow) this.flow = null;
    }
  }

  /**
   * Renews the access token. Calls that find it expired at the same time share one renewal: a
   * refresh token is often good for one use only, so a second renewal with it would fail and sign
   * the person out. A call holding a token another call has already replaced gets the new one.
   */
  private refresh(saved: Saved): Promise<Saved | null> {
    const current = this.saved;
    if (current && current !== saved && current.origin === saved.origin && current.accessToken !== saved.accessToken) return Promise.resolve(current);
    this.refreshing ??= this.renew(saved).finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async renew(saved: Saved): Promise<Saved | null> {
    if (saved.method !== 'oauth' || !saved.refreshToken || !saved.clientId || !saved.tokenEndpoint) return null;
    try {
      const json = await readJson(
        await this.fetch(saved.tokenEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: saved.refreshToken, client_id: saved.clientId }),
        }),
      );
      // Signed out (or in again) while this was on its way: the answer is not kept.
      if (this.saved !== saved) return null;
      const next = { ...saved, ...tokens(json, saved.refreshToken) };
      await this.store(next);
      return next;
    } catch {
      return null;
    }
  }

  /**
   * One Glean call for the page. The body streams to `onChunk` as it arrives (chat replies are
   * newline-delimited JSON). 401 when there is no sign-in or it could not be renewed.
   */
  async request(id: string, apiPath: unknown, body: unknown, onChunk: (text: string) => void): Promise<GleanReply> {
    if (!isGleanPath(apiPath)) throw new Error('That request is not allowed.');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('That request is not allowed.');
    // Pictures for chat go as multipart/form-data (Glean's uploadchatfiles); everything else is JSON.
    const uploads = apiPath === 'files' ? gleanUploads(body) : null;
    if (apiPath === 'files' && !uploads) throw new Error('That request is not allowed.');
    const json = uploads ? '' : JSON.stringify(body);
    if (json.length > MAX_BODY) throw new Error('That conversation is too long to send.');
    const payload = (): { body: string | FormData; headers: Record<string, string> } => {
      if (!uploads) return { body: json, headers: { 'content-type': 'application/json' } };
      const form = new FormData();
      for (const u of uploads) form.append('files', new Blob([Buffer.from(u.data, 'base64')], { type: u.mimeType }), u.name);
      return { body: form, headers: {} };
    };
    let saved = await this.load();
    if (!saved) return { status: 401, retryAfter: null };
    if (saved.expiresAt && saved.expiresAt < Date.now() + 60_000) saved = (await this.refresh(saved)) ?? saved;
    const controller = new AbortController();
    this.requests.get(id)?.abort();
    this.requests.set(id, controller);
    try {
      const send = (token: string) => {
        const { body: sent, headers } = payload();
        return this.fetch(`${saved!.origin}${GLEAN_API[apiPath]}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, ...headers, accept: 'application/json, text/plain' },
          body: sent,
          signal: controller.signal,
        });
      };
      let res = await send(saved.accessToken);
      if (res.status === 401) {
        const renewed = await this.refresh(saved);
        if (renewed) {
          await res.body?.cancel().catch(() => undefined);
          res = await send(renewed.accessToken);
        }
      }
      if (res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          if (text) onChunk(text);
        }
        const rest = decoder.decode();
        if (rest) onChunk(rest);
      }
      return { status: res.status, retryAfter: res.headers.get('retry-after') };
    } finally {
      if (this.requests.get(id) === controller) this.requests.delete(id);
    }
  }

  cancel(id: unknown) {
    if (typeof id === 'string') this.requests.get(id)?.abort();
  }
}

function tokens(json: Record<string, unknown>, previousRefresh?: string): Pick<Saved, 'accessToken' | 'refreshToken' | 'expiresAt'> {
  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) throw new Error('Glean sign-in did not return a token.');
  const refreshToken = typeof json.refresh_token === 'string' ? json.refresh_token : previousRefresh;
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : null;
  return { accessToken, ...(refreshToken ? { refreshToken } : {}), ...(expiresIn ? { expiresAt: Date.now() + expiresIn * 1000 } : {}) };
}

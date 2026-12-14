import { msg } from '@nb/i18n';
import { DriveAuthError, DriveForbiddenError, type DriveApi, type DriveFile, type DrivePermission, type DriveProps } from './DriveApi';
import { desktop } from '../../desktop/host';
import { requireOnline } from '../../offline/network';
import { logCloudAction } from './cloudLog';
import { DROPBOX_SIGN_IN_CHANNEL, type DropboxRedirectAnswer } from './dropboxChannel';
import { noteCloudActivity } from './idle';

/**
 * Projects in Dropbox, over its HTTP API v2 with a PKCE sign-in (no client secret). The app key
 * comes from the build (VITE_DROPBOX_APP_KEY, not secret: browser apps ship it). Setup is in
 * docs/CLOUD-SETUP.md.
 *
 * Dropbox works in the browser only: its sign-in must return to an https (or localhost) address,
 * which the desktop app's pages do not have, and the desktop app's own policy keeps its pages from
 * reaching any cloud host other than Microsoft's.
 */
const BUILD_APP_KEY = import.meta.env.VITE_DROPBOX_APP_KEY as string | undefined;
/** Development and end-to-end builds only (never a release): a test may set the app key in this browser. */
const TEST_HOOK = import.meta.env.DEV || import.meta.env.VITE_E2E === '1';
const TEST_APP_KEY = 'nb.e2e.dropboxAppKey';

const API = 'https://api.dropboxapi.com';
const CONTENT = 'https://content.dropboxapi.com';
const AUTHORIZE = 'https://www.dropbox.com/oauth2/authorize';
/** What the app asks Dropbox for: its files and their sharing, and who is signed in. */
export const DROPBOX_SCOPES = ['account_info.read', 'files.metadata.read', 'files.metadata.write', 'files.content.read', 'files.content.write', 'sharing.read', 'sharing.write'];
/** Where new Project folders go in the person's Dropbox. */
const ROOT = '/redcolumn';
/** Dropbox takes up to 150 MB in one upload; bigger files go up in pieces through an upload session. */
const SIMPLE_UPLOAD_MAX = 150 * 1024 * 1024;
const CHUNK = 32 * 1024 * 1024;
/** Where Drive-style properties live inside a JSON file (Dropbox has no free-form file properties). */
const PROPS_KEY = '_nb';
/** The only files `remove` deletes: Project check-out locks (Dropbox may add " (1)" on a name clash). */
const REMOVABLE = /^lock-[^/\\]+\.json$/i;
const STAY_KEY = 'nb.dropbox.staySignedIn';
const TOKENS_KEY = 'nb.dropbox.tokens';
/** How many times a call waits out Dropbox's "too many requests" before giving up. */
const RATE_LIMIT_TRIES = 3;

/** The app key, when Dropbox is set up for this build. */
export function dropboxAppKey(): string | null {
  if (BUILD_APP_KEY) return BUILD_APP_KEY;
  if (!TEST_HOOK) return null;
  try {
    return localStorage.getItem(TEST_APP_KEY);
  } catch {
    return null;
  }
}

/** Dropbox is set up for this build and this is the browser app (see above for the desktop app). */
export const dropboxConfigured = (): boolean => !!dropboxAppKey() && !desktop();

/** The page Dropbox's sign-in window returns to. */
export const dropboxRedirectUri = (): string => new URL(`${import.meta.env.BASE_URL ?? '/'}dropbox-redirect.html`, window.location.origin).href;

// ---- PKCE ----

/** Bytes as unpadded base64url. */
export function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** A new PKCE code verifier (or `state`): 32 random bytes, 43 characters. */
export const newVerifier = (): string => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** The PKCE code challenge for a verifier: base64url(SHA-256(verifier)). */
export async function codeChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

/** The address of Dropbox's sign-in page for this app. */
export function authorizeUrl(o: { appKey: string; redirectUri: string; challenge: string; state: string; authorize?: string }): string {
  const url = new URL(o.authorize ?? AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: o.appKey,
    response_type: 'code',
    code_challenge: o.challenge,
    code_challenge_method: 'S256',
    // A refresh token, so the sign-in outlasts the four-hour access token.
    token_access_type: 'offline',
    redirect_uri: o.redirectUri,
    state: o.state,
    scope: DROPBOX_SCOPES.join(' '),
  }).toString();
  return url.href;
}

// ---- Tokens ----

/** The Dropbox account signed in on this browser. */
export interface DropboxUser {
  accountId: string;
  email: string;
  name: string;
}

interface Tokens {
  access: string;
  refresh: string;
  /** When the access token runs out (ms since 1970). */
  expiresAt: number;
  user: DropboxUser;
}

export interface DropboxAuthOptions {
  appKey?: () => string | null;
  /** Dropbox's API address; only tests change it. */
  api?: string;
  /** Where the tokens are kept. */
  storage?: () => Storage | null;
  now?: () => number;
}

/** Where the tokens are kept: this tab unless the person chose to stay signed in. */
function tokenStorage(): Storage | null {
  try {
    return staySignedInToDropbox() ? localStorage : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Dropbox tokens: kept in this tab (or this browser, by choice), sent only to Dropbox's API hosts,
 * refreshed with the refresh token, and revoked on sign-out.
 */
export class DropboxAuth {
  private appKey: () => string | null;
  private api: string;
  private storage: () => Storage | null;
  private now: () => number;
  private refreshing: Promise<string> | null = null;

  constructor(o: DropboxAuthOptions = {}) {
    this.appKey = o.appKey ?? dropboxAppKey;
    this.api = o.api ?? API;
    this.storage = o.storage ?? tokenStorage;
    this.now = o.now ?? Date.now;
  }

  private read(): Tokens | null {
    try {
      const t = JSON.parse(this.storage()?.getItem(TOKENS_KEY) ?? 'null') as Tokens | null;
      return t && typeof t.access === 'string' && typeof t.refresh === 'string' && t.user ? t : null;
    } catch {
      return null;
    }
  }

  private write(t: Tokens | null) {
    try {
      if (t) this.storage()?.setItem(TOKENS_KEY, JSON.stringify(t));
      else this.storage()?.removeItem(TOKENS_KEY);
    } catch {
      // Storage is blocked: the sign-in lasts until the page closes at most.
    }
  }

  user(): DropboxUser | null {
    return this.read()?.user ?? null;
  }

  /** An access token, refreshed first when it has run out (or is about to). */
  async accessToken(): Promise<string> {
    const t = this.read();
    if (!t) throw new DriveAuthError(msg('Sign in to Dropbox to open Dropbox Projects.'));
    if (t.expiresAt - 60_000 > this.now()) return t.access;
    return this.refresh();
  }

  /** A new access token from the refresh token (one request at a time). */
  refresh(): Promise<string> {
    this.refreshing ??= this.doRefresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async doRefresh(): Promise<string> {
    const t = this.read();
    const appKey = this.appKey();
    if (!t || !appKey) throw new DriveAuthError(msg('Sign in to Dropbox to open Dropbox Projects.'));
    const body = await this.token({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: appKey });
    if (!body) {
      // The refresh token was revoked or has lapsed: only a new sign-in helps.
      this.write(null);
      emitUser();
      throw new DriveAuthError(msg('Dropbox sign-in has expired.'));
    }
    this.write({ ...t, access: body.access_token, expiresAt: this.now() + body.expires_in * 1000 });
    return body.access_token;
  }

  /** Calls Dropbox's token endpoint; null when Dropbox refuses the grant. */
  private async token(form: Record<string, string>): Promise<{ access_token: string; expires_in: number; refresh_token?: string; account_id?: string } | null> {
    let res: Response;
    try {
      res = await fetch(`${this.api}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), cache: 'no-store' });
    } catch {
      throw new TypeError(msg('Offline: could not sign in to Dropbox.'));
    }
    if (res.status === 400 || res.status === 401) return null;
    if (!res.ok) throw new Error(msg('Dropbox sign-in failed ({status}).', { status: res.status }));
    return res.json() as Promise<{ access_token: string; expires_in: number; refresh_token?: string; account_id?: string }>;
  }

  /** Trades the one-time code from the sign-in window for tokens, and learns who signed in. */
  async exchange(code: string, verifier: string, redirectUri: string): Promise<DropboxUser> {
    const appKey = this.appKey();
    if (!appKey) throw new Error(msg('Dropbox is not set up for this site.'));
    const body = await this.token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: appKey, redirect_uri: redirectUri });
    if (!body?.refresh_token) throw new DriveAuthError(msg('Dropbox sign-in failed.'));
    let res: Response;
    try {
      res = await fetch(`${this.api}/2/users/get_current_account`, { method: 'POST', headers: { authorization: `Bearer ${body.access_token}` }, cache: 'no-store' });
    } catch {
      throw new TypeError(msg('Offline: could not sign in to Dropbox.'));
    }
    if (!res.ok) throw new DriveAuthError(msg('Dropbox sign-in failed ({status}).', { status: res.status }));
    const account = (await res.json()) as { account_id: string; email: string; name?: { display_name?: string } };
    const user = { accountId: account.account_id, email: account.email.toLowerCase(), name: account.name?.display_name || account.email };
    this.write({ access: body.access_token, refresh: body.refresh_token, expiresAt: this.now() + body.expires_in * 1000, user });
    emitUser();
    return user;
  }

  /** Revokes the tokens at Dropbox (best effort) and forgets them here. */
  async revoke(): Promise<void> {
    const t = this.read();
    this.write(null);
    emitUser();
    if (!t) return;
    await fetch(`${this.api}/2/auth/token/revoke`, { method: 'POST', headers: { authorization: `Bearer ${t.access}` }, cache: 'no-store' }).catch(() => {});
  }
}

const auth = new DropboxAuth();
const userListeners = new Set<() => void>();
let userSnapshot: DropboxUser | null | undefined;
function emitUser() {
  userSnapshot = undefined;
  for (const l of userListeners) l();
}

/** The Dropbox account signed in here, if any. */
export function dropboxUser(): DropboxUser | null {
  if (userSnapshot === undefined) userSnapshot = typeof window === 'undefined' ? null : auth.user();
  return userSnapshot;
}

export function subscribeDropboxUser(listener: () => void): () => void {
  userListeners.add(listener);
  return () => userListeners.delete(listener);
}

/** Whether the Dropbox sign-in is kept in this browser across visits (off unless the person chose it). */
export function staySignedInToDropbox(): boolean {
  try {
    return localStorage.getItem(STAY_KEY) === '1';
  } catch {
    return false;
  }
}

/** Chooses where the next Dropbox sign-in is kept: this tab (the default) or this browser. */
export function setStaySignedInToDropbox(stay: boolean) {
  try {
    if (stay) localStorage.setItem(STAY_KEY, '1');
    else localStorage.removeItem(STAY_KEY);
  } catch {
    // Storage is blocked; the sign-in stays per tab.
  }
}

/** Waits for the sign-in window's answer with this `state` (other answers are ignored). */
function redirectAnswer(state: string): { done: Promise<string>; stop: () => void } {
  const channel = new BroadcastChannel(DROPBOX_SIGN_IN_CHANNEL);
  let stop = () => channel.close();
  const done = new Promise<string>((resolve, reject) => {
    // A window closed without answering leaves nothing to wait for; give up after a long while.
    const timer = setTimeout(() => reject(new DriveAuthError(msg('Dropbox sign-in was closed.'))), 10 * 60_000);
    stop = () => {
      clearTimeout(timer);
      channel.close();
    };
    channel.onmessage = (e: MessageEvent<DropboxRedirectAnswer>) => {
      if (!e.data || e.data.state !== state) return;
      stop();
      if (e.data.code) resolve(e.data.code);
      else reject(new DriveAuthError(/access_denied|cancel/i.test(e.data.error ?? '') ? msg('Dropbox sign-in was closed.') : msg('Dropbox sign-in failed{value}', { value: e.data.error ? `: ${e.data.error}` : '.' })));
    };
  });
  return { done, stop };
}

/**
 * Signs in to Dropbox in a window of its own (call it from a click, so the window may open), or
 * does nothing when already signed in. `stay` keeps the sign-in in this browser across visits.
 */
export async function signInWithDropbox(stay?: boolean): Promise<DropboxUser> {
  const current = auth.user();
  if (current) return current;
  requireOnline(msg('Signing in to Dropbox'));
  const appKey = dropboxAppKey();
  if (!appKey) throw new Error(msg('Dropbox is not set up for this site.'));
  if (desktop()) throw new Error(msg('Dropbox Projects open in the browser version of redcolumn.'));
  if (stay !== undefined) setStaySignedInToDropbox(stay);
  // Opened first, while the click still counts, then sent to Dropbox once the challenge is ready.
  const popup = window.open('about:blank', 'nb-dropbox-sign-in', 'popup,width=560,height=720');
  if (!popup) throw new DriveAuthError(msg('The Dropbox sign-in window was blocked. Allow pop-ups for this site, then try again.'));
  const verifier = newVerifier();
  const state = newVerifier();
  const answer = redirectAnswer(state);
  try {
    const challenge = await codeChallenge(verifier);
    popup.location.href = authorizeUrl({ appKey, redirectUri: dropboxRedirectUri(), challenge, state });
    const code = await answer.done;
    return await auth.exchange(code, verifier, dropboxRedirectUri());
  } finally {
    answer.stop();
  }
}

/** Signs out of Dropbox here: the tokens are revoked at Dropbox and forgotten. */
export async function signOutOfDropbox(): Promise<void> {
  await auth.revoke();
  // Kept in either place by an earlier choice.
  for (const store of [localStorage, sessionStorage]) {
    try {
      store.removeItem(TOKENS_KEY);
    } catch {
      // Nothing stored.
    }
  }
}

// ---- Errors ----

/** Dropbox refused a call; `summary` is its `error_summary` (as "path/conflict/file/.."). */
export class DropboxError extends Error {
  readonly summary: string;
  readonly status: number;
  constructor(message: string, summary: string, status: number) {
    super(message);
    this.summary = summary;
    this.status = status;
  }
}

async function failure(res: Response, what: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error_summary?: string } | null;
  const summary = body?.error_summary ?? '';
  if (res.status === 401) {
    if (/missing_scope/.test(summary)) return new DropboxError(msg('Dropbox did not let redcolumn {what}: the Dropbox app is missing a permission. Whoever set up redcolumn needs to turn it on.', { what }), summary, res.status);
    return new DriveAuthError(msg('Dropbox sign-in has expired.'));
  }
  // Sharing needs a verified email address (ShareFolderError.email_unverified in Dropbox's API spec).
  if (/email_unverified/.test(summary)) return new DriveForbiddenError(msg('Dropbox did not let redcolumn {what}: the Dropbox account\'s email address is not verified yet. Verify it in Dropbox, then try again.', { what }));
  // Dropbox answers 409 for most refusals, including a folder that is only shared to view.
  if (res.status === 403 || /no_write_permission|insufficient_permissions|access_denied|no_permission|not_a_member/.test(summary)) {
    return new DriveForbiddenError(msg('Not allowed to {what} in Dropbox.', { what }));
  }
  if (/not_found/.test(summary)) return new DropboxError(msg('Dropbox could not find what was needed to {what}.', { what }), summary, res.status);
  if (/conflict/.test(summary)) return new DropboxError(msg('Dropbox could not {what}: the file changed in Dropbox since redcolumn last read it. Refresh and try again.', { what }), summary, res.status);
  if (/insufficient_space/.test(summary)) return new DropboxError(msg('Dropbox could not {what}: the Dropbox is full.', { what }), summary, res.status);
  if (res.status === 429 || /too_many_write_operations/.test(summary)) return new DropboxError(msg('Dropbox is busy. Try again in a minute.'), summary, res.status);
  const reason = summary.replace(/\/[./]*$/, '') || String(res.status);
  return new DropboxError(msg('Dropbox could not {what} ({reason}).', { what, reason }), summary, res.status);
}

// ---- The drive ----

/** A file or folder as Dropbox describes it. */
interface Entry {
  '.tag': 'file' | 'folder' | 'deleted';
  id: string;
  name: string;
  path_lower?: string;
  rev?: string;
  size?: number;
  server_modified?: string;
  sharing_info?: { parent_shared_folder_id?: string; shared_folder_id?: string; read_only?: boolean };
  shared_folder_id?: string;
}

interface SharedFolder {
  shared_folder_id: string;
  name: string;
  path_lower?: string;
  preview_url?: string;
  access_type: { '.tag': string };
}

interface Access {
  access_type: { '.tag': string };
  is_inherited?: boolean;
}

interface Members {
  users?: (Access & { user: { account_id: string; email?: string; display_name?: string } })[];
  groups?: (Access & { group: { group_id: string; group_name?: string } })[];
  invitees?: (Access & { invitee: { '.tag': string; email?: string } })[];
  cursor?: string;
}

interface SharedLink {
  url: string;
  link_permissions?: { effective_audience?: { '.tag': string }; link_access_level?: { '.tag': string } };
}

/** Folder links the app has seen, by Project ID, for "Open in Dropbox". */
const folderLinks = new Map<string, string>();

/** A web link to a Dropbox Project's folder, once the app has seen one. */
export const dropboxFolderUrl = (folderId: string): string => folderLinks.get(folderId) ?? 'https://www.dropbox.com/home';

/** Whether a Project ID is a Dropbox shared folder's. */
export const isDropboxId = (id: string): boolean => /^dbx:\d+$/.test(id);

/** What stands in for Dropbox in tests: its API and content servers, how long to wait between job checks, and upload sizes. */
export interface DropboxTestOptions {
  api?: string;
  content?: string;
  pollMs?: number;
  /** How long to wait before retrying a call Dropbox said was too busy, when it names no wait. */
  retryMs?: number;
  simpleUploadMax?: number;
  chunk?: number;
}

/** The tokens a DropboxDrive uses. */
export interface DropboxTokens {
  accessToken(): Promise<string>;
  refresh(): Promise<string>;
}

/** A name Dropbox accepts in every client: no reserved characters, no edge dots or spaces. */
function safeName(name: string): string {
  const safe = name.replace(/["*:<>?/\\|\u0000-\u001f]/g, '_').replace(/^\s+|[\s.]+$/g, '').slice(0, 200).replace(/[\s.]+$/, '');
  return safe || 'redcolumn project';
}

const isJson = (name: string) => /\.(json|nbseat)$/i.test(name);

/** JSON for the Dropbox-API-Arg header, which must be plain ASCII. */
const headerJson = (arg: unknown) => JSON.stringify(arg).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const accessRole = (tag: string): DrivePermission['role'] => (tag === 'owner' ? 'owner' : tag === 'editor' ? 'writer' : 'reader');

/**
 * Dropbox as a DriveApi, so Projects run on it unchanged. What it papers over:
 *
 * - A Project is a Dropbox shared folder; its ID is `dbx:` and the shared folder's ID, which every
 *   member can open (the app mounts it in their Dropbox first if need be). People join by being
 *   invited by email: a Dropbox link does not let anyone into the folder through the API.
 * - Dropbox has no free-form file properties. JSON files carry theirs inside under `_nb`, hidden
 *   from callers; PDFs are recognised by extension.
 * - A file's version is its Dropbox `rev`. Replacing a file names the rev it replaces, so a change
 *   made meanwhile elsewhere is reported as a conflict, never silently overwritten.
 */
export class DropboxDrive implements DriveApi {
  /** Dropbox holds Projects only (not Live Sessions), so it names itself apart from a session `backend`. */
  readonly provider = 'dropbox' as const;
  private tokens: DropboxTokens;
  private api: string;
  private content: string;
  private pollMs: number;
  private retryMs: number;
  private simpleMax: number;
  private chunk: number;
  /** Where each folder is, for uploads into it (`ns:<id>` for a shared folder). */
  private paths = new Map<string, string>();
  /** The name of each file listed or added, so deletes can be limited to app files. */
  private names = new Map<string, string>();
  /** The last known rev of each file. */
  private revs = new Map<string, string>();
  /** The shared folder each file is in. */
  private parents = new Map<string, string>();
  /** Last known content and properties of JSON files, by file ID. */
  private json = new Map<string, { version: string; body: Record<string, unknown>; props: DriveProps }>();
  private writes = new Map<string, Promise<unknown>>();
  /** Shared folders (by shared folder ID), read and mounted once. */
  private folders = new Map<string, Promise<SharedFolder>>();
  /** Project folders made but not yet shared, by name. */
  private unshared = new Map<string, string>();

  /** `tokens` and `options` stand in for the sign-in and Dropbox's servers in tests. */
  constructor(tokens?: DropboxTokens, options: DropboxTestOptions = {}) {
    this.tokens = tokens ?? auth;
    // Dropbox's own servers, unless a test brings its own tokens and servers.
    this.api = tokens && options.api ? options.api : API;
    this.content = tokens && options.content ? options.content : CONTENT;
    this.pollMs = options.pollMs ?? 1000;
    this.retryMs = options.retryMs ?? 1000;
    this.simpleMax = options.simpleUploadMax ?? SIMPLE_UPLOAD_MAX;
    this.chunk = options.chunk ?? CHUNK;
  }

  folderUrl(folderId: string): string {
    return dropboxFolderUrl(folderId);
  }

  /**
   * One call to Dropbox with the access token, which goes nowhere else. A lapsed token is
   * refreshed once; "too many requests" is waited out as Dropbox asks, a few times.
   */
  private async call(url: string, init: RequestInit, what: string): Promise<Response> {
    if (!url.startsWith(`${this.api}/`) && !url.startsWith(`${this.content}/`)) throw new Error(msg('redcolumn did not {what}: that address is not Dropbox.', { what }));
    let refreshed = false;
    let waits = 0;
    for (;;) {
      noteCloudActivity();
      const token = refreshed ? await this.tokens.refresh() : await this.tokens.accessToken();
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${token}`);
      let res: Response;
      try {
        res = await fetch(url, { cache: 'no-store', ...init, method: 'POST', headers });
      } catch {
        throw new TypeError(msg('Offline: could not {what}.', { what }));
      }
      if (res.ok) return res;
      if (res.status === 401 && !refreshed) {
        const summary = ((await res.clone().json().catch(() => null)) as { error_summary?: string } | null)?.error_summary ?? '';
        if (!/missing_scope/.test(summary)) {
          refreshed = true;
          continue;
        }
      }
      // Too many requests (429), or a write refused with too_many_write_operations (409), which
      // Dropbox's API spec says to retry.
      const busy = res.status === 429 || (res.status === 409 && /too_many_write_operations/.test(((await res.clone().json().catch(() => null)) as { error_summary?: string } | null)?.error_summary ?? ''));
      if (busy && waits < RATE_LIMIT_TRIES) {
        waits++;
        const header = res.headers.get('retry-after');
        const seconds = header === null ? NaN : Number(header);
        await new Promise((r) => setTimeout(r, Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 60) * 1000 : this.retryMs));
        continue;
      }
      throw await failure(res, what);
    }
  }

  /** An RPC call (arguments and answer in JSON). */
  private async rpc<T>(endpoint: string, arg: unknown, what: string): Promise<T> {
    const res = await this.call(`${this.api}/2/${endpoint}`, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(arg) }, what);
    return (await res.json()) as T;
  }

  /** A content call: arguments in the Dropbox-API-Arg header, bytes in the body. */
  private contentCall(endpoint: string, arg: unknown, body: Blob | null, what: string): Promise<Response> {
    const headers: Record<string, string> = { 'dropbox-api-arg': headerJson(arg) };
    if (body) headers['content-type'] = 'application/octet-stream';
    return this.call(`${this.content}/2/${endpoint}`, { headers, ...(body ? { body } : {}) }, what);
  }

  /** The shared folder's details, mounting it in this person's Dropbox first if it is not yet. */
  private sharedFolder(id: string): Promise<SharedFolder> {
    let known = this.folders.get(id);
    if (!known) {
      known = (async () => {
        let folder: SharedFolder;
        try {
          folder = await this.rpc<SharedFolder>('sharing/get_folder_metadata', { shared_folder_id: id }, 'open the Project folder');
          if (!folder.path_lower) {
            folder = await this.rpc<SharedFolder>('sharing/mount_folder', { shared_folder_id: id }, 'add the Project folder to your Dropbox');
          }
        } catch (err) {
          if (err instanceof DriveAuthError || err instanceof TypeError) throw err;
          if (err instanceof DropboxError && /already_mounted/.test(err.summary)) folder = await this.rpc<SharedFolder>('sharing/get_folder_metadata', { shared_folder_id: id }, 'open the Project folder');
          else throw new DriveForbiddenError(msg('This Project is in a Dropbox folder you have not been invited to. Ask its owner to invite you by email, then open the link again.'));
        }
        if (folder.preview_url) folderLinks.set(`dbx:${id}`, folder.preview_url);
        return folder;
      })();
      known.catch(() => this.folders.delete(id));
      this.folders.set(id, known);
    }
    return known;
  }

  /** The shared folder ID in a Project ID. */
  private sharedId(folderId: string): string {
    if (!isDropboxId(folderId)) throw new Error(msg('Share the Project folder in Dropbox first.'));
    return folderId.slice(4);
  }

  /** Where a folder is, as a path Dropbox takes. */
  private async pathOf(folderId: string): Promise<string> {
    if (isDropboxId(folderId)) {
      await this.sharedFolder(folderId.slice(4));
      return `ns:${folderId.slice(4)}`;
    }
    const path = this.paths.get(folderId);
    if (!path) throw new Error(msg('Dropbox has not opened that folder yet.'));
    return path;
  }

  private toFile(e: Entry, props: DriveProps): DriveFile {
    const pdf = /\.pdf$/i.test(e.name);
    return {
      id: e.id,
      name: e.name,
      mimeType: e['.tag'] === 'folder' ? 'folder' : pdf ? 'application/pdf' : isJson(e.name) ? 'application/json' : 'application/octet-stream',
      version: e.rev ?? '0',
      size: e.size ?? 0,
      // A file's Dropbox time, set by Dropbox on upload: the order check-out claims are decided in.
      createdTime: e.server_modified ?? '',
      properties: props,
    };
  }

  private note(e: Entry) {
    this.names.set(e.id, e.name);
    if (e.rev) this.revs.set(e.id, e.rev);
    const parent = e.sharing_info?.parent_shared_folder_id;
    if (parent) this.parents.set(e.id, parent);
  }

  /** Splits a JSON file into its body and the properties kept inside it. */
  private parse(id: string, version: string, bytes: ArrayBuffer) {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    const { [PROPS_KEY]: props, ...body } = parsed;
    const entry = { version, body, props: (props as DriveProps | undefined) ?? {} };
    this.json.set(id, entry);
    return entry;
  }

  private async readJson(e: Entry) {
    const cached = this.json.get(e.id);
    if (cached && cached.version === e.rev) return cached;
    const res = await this.contentCall('files/download', { path: e.id }, null, 'download a Project file');
    return this.parse(e.id, e.rev ?? '', await res.arrayBuffer());
  }

  async list(folderId: string): Promise<DriveFile[]> {
    const path = await this.pathOf(folderId);
    const entries: Entry[] = [];
    let page = await this.rpc<{ entries: Entry[]; cursor: string; has_more: boolean }>('files/list_folder', { path, limit: 2000 }, 'read the Project folder');
    entries.push(...page.entries);
    while (page.has_more) {
      page = await this.rpc<{ entries: Entry[]; cursor: string; has_more: boolean }>('files/list_folder/continue', { cursor: page.cursor }, 'read the Project folder');
      entries.push(...page.entries);
    }
    const out: DriveFile[] = [];
    for (const e of entries) {
      if (e['.tag'] === 'deleted') continue;
      if (e['.tag'] === 'folder') {
        out.push(this.toFile(e, {}));
        continue;
      }
      this.note(e);
      const props = isJson(e.name) ? (await this.readJson(e)).props : /\.pdf$/i.test(e.name) ? { nbRole: 'document', nbBy: '' } : {};
      out.push(this.toFile(e, props));
    }
    return out;
  }

  async download(fileId: string): Promise<ArrayBuffer> {
    const cached = this.json.get(fileId);
    if (cached && cached.version === this.revs.get(fileId)) return new TextEncoder().encode(JSON.stringify(cached.body)).buffer as ArrayBuffer;
    const res = await this.contentCall('files/download', { path: fileId }, null, 'download a Project file');
    const bytes = await res.arrayBuffer();
    if (!isJson(this.names.get(fileId) ?? '')) return bytes;
    const meta = JSON.parse(res.headers.get('dropbox-api-result') ?? '{}') as Entry;
    if (meta.rev) this.revs.set(fileId, meta.rev);
    return new TextEncoder().encode(JSON.stringify(this.parse(fileId, meta.rev ?? '', bytes).body)).buffer as ArrayBuffer;
  }

  /** Makes the Project folder in the person's Dropbox (in /redcolumn). Made but not yet shared, it is reused. */
  async createFolder(name: string): Promise<string> {
    const pending = this.unshared.get(name);
    if (pending) return pending;
    const { metadata } = await this.rpc<{ metadata: Entry }>('files/create_folder_v2', { path: `${ROOT}/${safeName(name)}`, autorename: true }, 'create the Project folder');
    this.paths.set(metadata.id, metadata.path_lower ?? metadata.id);
    this.unshared.set(name, metadata.id);
    logCloudAction('dropbox', 'create folder', metadata.name);
    return metadata.id;
  }

  /**
   * Uploads bytes to a path: in one request up to 150 MB, in pieces through an upload session
   * above that. `mode` adds a new file (taking a free name) or replaces the given rev only.
   */
  private async upload(path: string, body: Blob, mode: { '.tag': 'add' } | { '.tag': 'update'; update: string }, what: string): Promise<Entry> {
    const commit = { path, mode, autorename: mode['.tag'] === 'add', mute: true, strict_conflict: true };
    if (body.size <= this.simpleMax) return (await (await this.contentCall('files/upload', commit, body, what)).json()) as Entry;
    const first = body.slice(0, this.chunk);
    const { session_id } = (await (await this.contentCall('files/upload_session/start', { close: false }, first, what)).json()) as { session_id: string };
    let offset = first.size;
    while (body.size - offset > this.chunk) {
      await this.contentCall('files/upload_session/append_v2', { cursor: { session_id, offset }, close: false }, body.slice(offset, offset + this.chunk), what);
      offset += this.chunk;
    }
    return (await (await this.contentCall('files/upload_session/finish', { cursor: { session_id, offset }, commit }, body.slice(offset), what)).json()) as Entry;
  }

  async createFile(folderId: string, name: string, mimeType: string, body: Blob, properties: DriveProps): Promise<DriveFile> {
    const folder = await this.pathOf(folderId);
    let safe = name.replace(/["*:<>?/\\|]/g, '_');
    // Documents are recognised by their extension, as Dropbox keeps no properties on them.
    if (mimeType === 'application/pdf' && !/\.pdf$/i.test(safe)) safe += '.pdf';
    let parsed: Record<string, unknown> | null = null;
    if (isJson(safe)) {
      parsed = JSON.parse(await body.text()) as Record<string, unknown>;
      body = new Blob([JSON.stringify({ ...parsed, [PROPS_KEY]: properties })], { type: 'application/json' });
    }
    const entry = await this.upload(`${folder}/${safe}`, body, { '.tag': 'add' }, `upload ${name}`);
    this.note(entry);
    if (isDropboxId(folderId) && !entry.sharing_info?.parent_shared_folder_id) this.parents.set(entry.id, folderId.slice(4));
    logCloudAction('dropbox', 'upload', entry.name);
    if (parsed) this.json.set(entry.id, { version: entry.rev ?? '', body: parsed, props: properties });
    return this.toFile(entry, parsed ? properties : /\.pdf$/i.test(entry.name) ? { nbRole: 'document', nbBy: '' } : {});
  }

  private serial<T>(fileId: string, job: () => Promise<T>): Promise<T> {
    const run = (this.writes.get(fileId) ?? Promise.resolve()).then(job, job);
    this.writes.set(fileId, run.catch(() => {}));
    return run;
  }

  /** Replaces a file's content at the rev last read; a newer rev in Dropbox is a conflict error. */
  private async replace(fileId: string, body: Blob, what: string): Promise<Entry> {
    const rev = this.revs.get(fileId);
    if (!rev) throw new Error(msg('Dropbox has not listed that file yet.'));
    const entry = await this.upload(fileId, body, { '.tag': 'update', update: rev }, what);
    this.revs.set(fileId, entry.rev ?? rev);
    return entry;
  }

  private async writeJson(fileId: string, body: Record<string, unknown>, props: DriveProps, what: string): Promise<string> {
    const entry = await this.replace(fileId, new Blob([JSON.stringify({ ...body, [PROPS_KEY]: props })], { type: 'application/json' }), what);
    this.json.set(fileId, { version: entry.rev ?? '', body, props });
    return entry.rev ?? '';
  }

  /** Replaces a file's content: JSON keeps the properties stored inside it; anything else goes up as is. */
  updateContent(fileId: string, body: Blob): Promise<string> {
    return this.serial(fileId, async () => {
      const name = this.names.get(fileId) ?? 'a file';
      if (body.type !== 'application/json') {
        const entry = await this.replace(fileId, body, 'save your changes');
        logCloudAction('dropbox', 'replace', name);
        return entry.rev ?? '';
      }
      const cur = this.json.get(fileId);
      // Written unread, the file would lose its properties, and with them its role in the Project.
      if (!cur) throw new Error(msg('Dropbox has not read that file yet.'));
      const version = await this.writeJson(fileId, JSON.parse(await body.text()) as Record<string, unknown>, cur.props, 'save your changes');
      logCloudAction('dropbox', 'replace', name);
      return version;
    });
  }

  updateProperties(fileId: string, properties: DriveProps): Promise<string> {
    return this.serial(fileId, async () => {
      const cur = this.json.get(fileId);
      if (!cur) throw new Error(msg('Dropbox has not read that file yet.'));
      return this.writeJson(fileId, cur.body, { ...cur.props, ...properties }, 'update your status');
    });
  }

  /** Shares the folder (once), waiting for Dropbox to finish if it takes the job away to do. */
  private async share(folderId: string): Promise<SharedFolder> {
    const path = await this.pathOf(folderId);
    type Launch = SharedFolder & { '.tag': 'complete' | 'async_job_id' | 'in_progress' | 'failed'; async_job_id?: string };
    let job: Launch;
    try {
      job = await this.rpc<Launch>('sharing/share_folder', { path, acl_update_policy: { '.tag': 'owner' }, member_policy: { '.tag': 'anyone' }, shared_link_policy: { '.tag': 'members' }, force_async: false }, 'share the Project folder');
    } catch (err) {
      // Shared already (an earlier try that stopped half way): carry on with that share.
      if (!(err instanceof DropboxError) || !/already_shared/.test(err.summary)) throw err;
      const meta = await this.rpc<Entry>('files/get_metadata', { path }, 'share the Project folder');
      const id = meta.sharing_info?.shared_folder_id ?? meta.shared_folder_id;
      if (!id) throw err;
      return this.sharedFolder(id);
    }
    const jobId = job.async_job_id;
    for (let tries = 0; job['.tag'] === 'async_job_id' || job['.tag'] === 'in_progress'; tries++) {
      if (tries > 120) throw new Error(msg('Dropbox took too long to share the Project folder. Try again.'));
      if (tries) await new Promise((r) => setTimeout(r, this.pollMs));
      job = await this.rpc<Launch>('sharing/check_share_job_status', { async_job_id: jobId }, 'share the Project folder');
    }
    if (job['.tag'] !== 'complete') throw new Error(msg('Dropbox could not share the Project folder.'));
    return job;
  }

  /**
   * Makes the Project folder a Dropbox shared folder; its ID (`dbx:` and the shared folder's ID)
   * becomes the Project's. Also makes a link for the folder's members (to open it in Dropbox):
   * people are let in by email invitation, never by the link.
   */
  async shareWithLink(fileId: string, role: 'reader' | 'writer'): Promise<string> {
    const shared = isDropboxId(fileId) ? await this.sharedFolder(fileId.slice(4)) : await this.share(fileId);
    const id = `dbx:${shared.shared_folder_id}`;
    this.paths.set(id, `ns:${shared.shared_folder_id}`);
    for (const [name, made] of this.unshared) if (made === fileId) this.unshared.delete(name);
    const settings = { audience: { '.tag': 'members' }, access: { '.tag': role === 'writer' ? 'editor' : 'viewer' } };
    try {
      const link = await this.rpc<SharedLink>('sharing/create_shared_link_with_settings', { path: shared.path_lower ?? `ns:${shared.shared_folder_id}`, settings }, 'make a link to the Project folder');
      folderLinks.set(id, link.url);
    } catch (err) {
      // The link is a convenience: the Project works without it (a basic account may not set who it is for).
      if (err instanceof DriveAuthError || err instanceof TypeError) throw err;
    }
    logCloudAction('dropbox', 'share by link', `${shared.name} (${role === 'writer' ? 'can edit' : 'can view'})`);
    return id;
  }

  /** Invites someone by email to the shared folder. Without a role they may only read, so a missing role fails safe. */
  async shareWithUser(folderId: string, email: string, message: string, role: 'reader' | 'writer' = 'reader'): Promise<void> {
    await this.rpc(
      'sharing/add_folder_member',
      { shared_folder_id: this.sharedId(folderId), members: [{ member: { '.tag': 'email', email }, access_level: { '.tag': role === 'writer' ? 'editor' : 'viewer' } }], quiet: false, custom_message: message },
      `invite ${email}`,
    );
    logCloudAction('dropbox', 'invite', `${email} (${role === 'reader' ? 'can view' : 'can edit'})`);
  }

  /** Who the folder is shared with: members, groups, people invited, and links to it. */
  async listPermissions(folderId: string): Promise<DrivePermission[]> {
    const id = this.sharedId(folderId);
    const shared = await this.sharedFolder(id);
    const out: DrivePermission[] = [];
    let page = await this.rpc<Members>('sharing/list_folder_members', { shared_folder_id: id, limit: 200 }, 'see who the folder is shared with');
    for (;;) {
      for (const u of page.users ?? []) {
        const role = accessRole(u.access_type['.tag']);
        out.push({ id: `user:${u.user.account_id}`, kind: role === 'owner' ? 'owner' : 'user', name: u.user.display_name || u.user.email || msg('Someone'), ...(u.user.email ? { email: u.user.email } : {}), role, inherited: !!u.is_inherited });
      }
      for (const g of page.groups ?? []) out.push({ id: `group:${g.group.group_id}`, kind: 'user', name: g.group.group_name || msg('A group'), role: accessRole(g.access_type['.tag']), inherited: !!g.is_inherited });
      for (const i of page.invitees ?? []) {
        if (i.invitee.email) out.push({ id: `email:${i.invitee.email}`, kind: 'user', name: i.invitee.email, email: i.invitee.email, role: accessRole(i.access_type['.tag']), inherited: !!i.is_inherited });
      }
      if (!page.cursor) break;
      page = await this.rpc<Members>('sharing/list_folder_members/continue', { cursor: page.cursor }, 'see who the folder is shared with');
    }
    if (shared.path_lower) {
      const { links } = await this.rpc<{ links: SharedLink[] }>('sharing/list_shared_links', { path: shared.path_lower, direct_only: true }, 'see who the folder is shared with');
      for (const l of links) {
        const audience = l.link_permissions?.effective_audience?.['.tag'];
        const name = audience === 'public' ? msg('Anyone with the link') : audience === 'team' ? msg('Your team, with the link') : msg('Members of the folder, with the link');
        out.push({ id: `link:${l.url}`, kind: 'link', name, role: l.link_permissions?.link_access_level?.['.tag'] === 'editor' ? 'writer' : 'reader', inherited: false });
      }
    }
    return out;
  }

  /** The member an ID from `listPermissions` names, as Dropbox takes it. */
  private member(permissionId: string) {
    const [kind, ...rest] = permissionId.split(':');
    const value = rest.join(':');
    return kind === 'email' ? { '.tag': 'email', email: value } : { '.tag': 'dropbox_id', dropbox_id: value };
  }

  async setPermissionRole(folderId: string, permissionId: string, role: 'reader' | 'writer'): Promise<void> {
    const level = { '.tag': role === 'writer' ? 'editor' : 'viewer' };
    if (permissionId.startsWith('link:')) await this.rpc('sharing/modify_shared_link_settings', { url: permissionId.slice(5), settings: { access: level } }, 'change who can edit the folder');
    else await this.rpc('sharing/update_folder_member', { shared_folder_id: this.sharedId(folderId), member: this.member(permissionId), access_level: level }, 'change who can edit the folder');
    logCloudAction('dropbox', 'change access', role === 'reader' ? 'can view' : 'can edit');
  }

  async removePermission(folderId: string, permissionId: string): Promise<void> {
    if (permissionId.startsWith('link:')) await this.rpc('sharing/revoke_shared_link', { url: permissionId.slice(5) }, 'stop sharing the folder');
    // Dropbox finishes removing a member in the background.
    else await this.rpc('sharing/remove_folder_member', { shared_folder_id: this.sharedId(folderId), member: this.member(permissionId), leave_a_copy: false }, 'stop sharing the folder');
    logCloudAction('dropbox', 'stop sharing', permissionId.split(':')[0] ?? '');
  }

  /**
   * Deletes a file. Only the app's own lock files can go, and only ones listed in or added to a
   * folder this object opened; anything else is refused here, whatever the caller asks. One already
   * gone counts as deleted.
   */
  async remove(fileId: string): Promise<void> {
    const name = this.names.get(fileId);
    if (!name || !REMOVABLE.test(name)) throw new Error(msg('redcolumn only deletes its own lock files.'));
    try {
      await this.serial(fileId, () => this.rpc('files/delete_v2', { path: fileId }, 'delete a file'));
    } catch (err) {
      if (!(err instanceof DropboxError) || !/not_found/.test(err.summary)) throw err;
    }
    logCloudAction('dropbox', 'delete', name);
    this.json.delete(fileId);
    this.revs.delete(fileId);
    this.names.delete(fileId);
  }

  /** The owner of the shared folder a file is in owns the Project; a file outside any shared folder is in this person's own Dropbox. */
  async ownedByMe(fileId: string): Promise<boolean> {
    if (!this.names.has(fileId)) throw new Error(msg('Dropbox has not listed that file yet.'));
    const parent = this.parents.get(fileId);
    if (!parent) return true;
    return (await this.sharedFolder(parent)).access_type['.tag'] === 'owner';
  }

  /**
   * The Project ID behind a Dropbox link to a shared folder, for someone already in it. Anyone
   * else is told to ask the owner for an invitation.
   */
  async idFromLink(url: string): Promise<string> {
    const notInvited = () => new DriveForbiddenError(msg('This Project is in a Dropbox folder you have not been invited to. Ask its owner to invite you by email, then open the link again.'));
    let link: Entry;
    try {
      link = await this.rpc<Entry>('sharing/get_shared_link_metadata', { url }, 'open the Dropbox link');
    } catch (err) {
      if (err instanceof DriveAuthError || err instanceof TypeError) throw err;
      throw notInvited();
    }
    if (link['.tag'] !== 'folder' || !link.path_lower) throw notInvited();
    const meta = await this.rpc<Entry>('files/get_metadata', { path: link.path_lower }, 'open the Dropbox link');
    const id = meta.sharing_info?.shared_folder_id ?? meta.shared_folder_id;
    if (!id) throw notInvited();
    return `dbx:${id}`;
  }
}

/** A Dropbox link to a folder (`www.dropbox.com/scl/fo/…` or `/sh/…`), or null. */
export function parseDropboxLink(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === 'https:' && /^(www\.)?dropbox\.com$/i.test(url.hostname) && /^\/(scl\/fo|sh)\//.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

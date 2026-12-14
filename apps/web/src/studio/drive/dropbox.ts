import { msg } from '@nb/i18n';
import { DriveAuthError } from './DriveApi';
import { desktop } from '../../desktop/host';
import { requireOnline } from '../../offline/network';
import { settings } from '../../settings/settings';
import { DROPBOX_SIGN_IN_CHANNEL, type DropboxRedirectAnswer } from './dropboxChannel';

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

export const API = 'https://api.dropboxapi.com';
const AUTHORIZE = 'https://www.dropbox.com/oauth2/authorize';
/** What the app asks Dropbox for: its files and their sharing, and who is signed in. */
export const DROPBOX_SCOPES = ['account_info.read', 'files.metadata.read', 'files.metadata.write', 'files.content.read', 'files.content.write', 'sharing.read', 'sharing.write'];
const STAY_KEY = 'nb.dropbox.staySignedIn';
const TOKENS_KEY = 'nb.dropbox.tokens';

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

/** The signed-in session DropboxDrive uses (dropboxDrive.ts). */
export const dropboxAuth = new DropboxAuth();
const auth = dropboxAuth;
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

/**
 * Waits for the sign-in window's answer with this `state` (other answers are ignored), at most
 * `waitMs` (Preferences › Advanced › Connections): a window closed without answering sends nothing,
 * and the page cannot see it close (it is on Dropbox's site), so only a time limit ends the wait.
 */
export function redirectAnswer(state: string, waitMs = settings.get().dropboxSignInMinutes * 60_000): { done: Promise<string>; stop: () => void } {
  const channel = new BroadcastChannel(DROPBOX_SIGN_IN_CHANNEL);
  let stop = () => channel.close();
  const done = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DriveAuthError(msg('Dropbox sign-in was closed.'))), waitMs);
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

/** Folder links the app has seen, by Project ID, for "Open in Dropbox". */
export const dropboxFolderLinks = new Map<string, string>();

/** A web link to a Dropbox Project's folder, once the app has seen one. */
export const dropboxFolderUrl = (folderId: string): string => dropboxFolderLinks.get(folderId) ?? 'https://www.dropbox.com/home';

/** Whether a Project ID is a Dropbox shared folder's. */
export const isDropboxId = (id: string): boolean => /^dbx:\d+$/.test(id);


/** A Dropbox link to a folder (`www.dropbox.com/scl/fo/…` or `/sh/…`), or null. */
export function parseDropboxLink(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === 'https:' && /^(www\.)?dropbox\.com$/i.test(url.hostname) && /^\/(scl\/fo|sh)\//.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

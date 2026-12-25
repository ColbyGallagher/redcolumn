import { msg } from '@nb/i18n';
import { DriveAuthError } from './DriveApi';
import { desktop } from '../../desktop/host';
import { requireOnline } from '../../offline/network';
import { DROPBOX_SIGN_IN_CHANNEL, type DropboxRedirectAnswer } from './dropboxChannel';
import { dropboxFetch, readDropboxJson } from './dropboxHttp';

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

/**
 * Whether an address is one the sign-in may return to: https (or http on this computer for
 * development), the redirect page, and nothing else in it (no sign-in details, query or fragment).
 * The same address goes to Dropbox's sign-in page and to its token endpoint, which compares them exactly.
 */
export function isValidRedirectUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    const secure = url.protocol === 'https:' || (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'));
    return secure && !url.username && !url.password && !url.search && !url.hash && /\/dropbox-redirect\.html$/.test(url.pathname) && !url.pathname.includes('//') && url.origin + url.pathname === uri;
  } catch {
    return false;
  }
}

// ---- PKCE ----

/** Bytes as unpadded base64url. */
export function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** A new PKCE code verifier (or `state`): 32 bytes from the browser's random source, 43 characters (RFC 7636 allows 43 to 128). */
export const newVerifier = (): string => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** The PKCE code challenge for a verifier: base64url(SHA-256(verifier)). */
export async function codeChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

/** The address of Dropbox's sign-in page for this app. */
export function authorizeUrl(o: { appKey: string; redirectUri: string; challenge: string; state: string }): string {
  if (!isValidRedirectUri(o.redirectUri)) throw new Error(msg('Dropbox sign-in cannot return to this address.'));
  const url = new URL(AUTHORIZE);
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

/** What the token endpoint answers with that the app uses. */
interface TokenAnswer {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}

/** Token and account answers are small; anything bigger is not Dropbox. */
const MAX_AUTH_ANSWER = 64 * 1024;
/** Dropbox's access tokens last four hours; a longer or missing lifetime is not believed. */
const MAX_EXPIRES_SECONDS = 4 * 60 * 60;
const DEFAULT_EXPIRES_SECONDS = 60 * 60;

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
  /** Forgets the tokens everywhere they could be kept (this tab and this browser). */
  clearAll?: () => void;
}

/**
 * Where the tokens are kept: this tab unless the person chose to stay signed in. A sign-in that is
 * already here stays where it is until it ends, so turning the choice on or off mid-session never
 * strands it. Tokens left in this browser while the choice is off are not a sign-in: they go.
 */
function tokenStorage(): Storage | null {
  try {
    if (!staySignedInToDropbox()) {
      try {
        localStorage.removeItem(TOKENS_KEY);
      } catch {
        // Blocked: this tab's storage is still usable.
      }
      return sessionStorage;
    }
    return sessionStorage.getItem(TOKENS_KEY) ? sessionStorage : localStorage;
  } catch {
    return null;
  }
}

/** Forgets the tokens in both places (this tab's and this browser's). */
function clearTokenStores() {
  for (const store of [() => localStorage, () => sessionStorage]) {
    try {
      store().removeItem(TOKENS_KEY);
    } catch {
      // Nothing stored, or storage is blocked.
    }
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
  private clearAll: () => void;
  private refreshing: Promise<string> | null = null;
  /** Counts sign-ins and sign-outs, so a refresh that finishes after one cannot bring old tokens back. */
  private epoch = 0;

  constructor(o: DropboxAuthOptions = {}) {
    this.appKey = o.appKey ?? dropboxAppKey;
    this.api = o.api ?? API;
    this.storage = o.storage ?? tokenStorage;
    this.now = o.now ?? Date.now;
    this.clearAll = o.clearAll ?? clearTokenStores;
  }

  private read(): Tokens | null {
    try {
      const t = JSON.parse(this.storage()?.getItem(TOKENS_KEY) ?? 'null') as Tokens | null;
      const u = t?.user;
      return t && typeof t.access === 'string' && t.access && typeof t.refresh === 'string' && t.refresh && Number.isFinite(t.expiresAt) && u && typeof u.accountId === 'string' && typeof u.email === 'string' && typeof u.name === 'string' ? t : null;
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
    if (this.refreshing) return this.refreshing;
    // Cleared only by itself: a refresh of an earlier sign-in that ends late must not clear a newer one.
    const p: Promise<string> = this.doRefresh().finally(() => {
      if (this.refreshing === p) this.refreshing = null;
    });
    this.refreshing = p;
    return p;
  }

  private async doRefresh(): Promise<string> {
    const t = this.read();
    const appKey = this.appKey();
    if (!t || !appKey) throw new DriveAuthError(msg('Sign in to Dropbox to open Dropbox Projects.'));
    const epoch = this.epoch;
    const body = await this.token({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: appKey });
    // Signed out (or in again) while Dropbox was answering: that answer belongs to the old sign-in.
    if (epoch !== this.epoch) throw new DriveAuthError(msg('Sign in to Dropbox to open Dropbox Projects.'));
    if (!body) {
      // The refresh token was revoked or has lapsed: only a new sign-in helps.
      this.write(null);
      emitUser();
      throw new DriveAuthError(msg('Dropbox sign-in has expired.'));
    }
    // Dropbox may rotate the refresh token: keep the new one when it sends one.
    this.write({ ...t, access: body.access_token, refresh: body.refresh_token ?? t.refresh, expiresAt: this.now() + body.expires_in * 1000 });
    return body.access_token;
  }

  /** Calls Dropbox's token endpoint (the form goes in the body, never the address); null when Dropbox refuses the grant. */
  private async token(form: Record<string, string>): Promise<TokenAnswer | null> {
    const res = await dropboxFetch(`${this.api}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }, 'sign in to Dropbox');
    if (res.status === 400 || res.status === 401) return null;
    if (!res.ok) throw new Error(msg('Dropbox sign-in failed ({status}).', { status: res.status }));
    const body = (await readDropboxJson(res, MAX_AUTH_ANSWER)) as Partial<TokenAnswer> | null;
    // Only what is needed, and only if it is shaped right: an answer that is not is a failed sign-in.
    if (!body || typeof body.access_token !== 'string' || !body.access_token || body.access_token.length > 4096) throw new DriveAuthError(msg('Dropbox sign-in failed.'));
    const expires = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0 ? Math.min(body.expires_in, MAX_EXPIRES_SECONDS) : DEFAULT_EXPIRES_SECONDS;
    const refresh = typeof body.refresh_token === 'string' && body.refresh_token && body.refresh_token.length <= 4096 ? body.refresh_token : undefined;
    return { access_token: body.access_token, expires_in: expires, ...(refresh ? { refresh_token: refresh } : {}) };
  }

  /** Trades the one-time code from the sign-in window for tokens, and learns who signed in. */
  async exchange(code: string, verifier: string, redirectUri: string, stillWanted: () => boolean = () => true): Promise<DropboxUser> {
    const appKey = this.appKey();
    if (!appKey) throw new Error(msg('Dropbox is not set up for this site.'));
    if (!isValidCode(code) || !isValidVerifier(verifier) || !isValidRedirectUri(redirectUri)) throw new DriveAuthError(msg('Dropbox sign-in failed.'));
    const epoch = this.epoch;
    const body = await this.token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: appKey, redirect_uri: redirectUri });
    if (!body?.refresh_token) throw new DriveAuthError(msg('Dropbox sign-in failed.'));
    const res = await dropboxFetch(`${this.api}/2/users/get_current_account`, { method: 'POST', headers: { authorization: `Bearer ${body.access_token}` } }, 'sign in to Dropbox');
    if (!res.ok) throw new DriveAuthError(msg('Dropbox sign-in failed ({status}).', { status: res.status }));
    const account = (await readDropboxJson(res, MAX_AUTH_ANSWER)) as { account_id?: unknown; email?: unknown; name?: { display_name?: unknown } } | null;
    if (!account || typeof account.account_id !== 'string' || !account.account_id || typeof account.email !== 'string' || !account.email) throw new DriveAuthError(msg('Dropbox sign-in failed.'));
    const display = account.name?.display_name;
    const user = { accountId: account.account_id.slice(0, 200), email: account.email.toLowerCase().slice(0, 320), name: (typeof display === 'string' && display ? display : account.email).slice(0, 200) };
    // Signed out while Dropbox was answering: the sign-in is no longer wanted.
    // A newer sign-in has taken over while Dropbox was answering: this one must not commit tokens either.
    if (epoch !== this.epoch || !stillWanted()) throw new DriveAuthError(msg('Dropbox sign-in was closed.'));
    this.epoch++;
    // A refresh still running for an earlier sign-in must not be handed to this one.
    this.refreshing = null;
    this.write({ access: body.access_token, refresh: body.refresh_token, expiresAt: this.now() + body.expires_in * 1000, user });
    emitUser();
    return user;
  }

  /**
   * Forgets the sign-in here at once (both places the tokens could be kept), so that a sign-in made
   * while Dropbox is still being told is never wiped by this one. Returns the tokens to revoke.
   */
  private forget(): Tokens | null {
    const t = this.read();
    this.epoch++;
    this.refreshing = null;
    this.write(null);
    this.clearAll();
    emitUser();
    return t;
  }

  /** Revokes the tokens at Dropbox (best effort) and forgets them here. */
  async revoke(): Promise<void> {
    await this.revokeTokens(this.forget());
  }

  /** Tells Dropbox to drop a sign-in that has already been forgotten here (best effort). */
  private async revokeTokens(t: Tokens | null): Promise<void> {
    if (!t) return;
    await dropboxFetch(`${this.api}/2/auth/token/revoke`, { method: 'POST', headers: { authorization: `Bearer ${t.access}` } }, 'sign out of Dropbox').catch(() => {});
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
    if (stay) {
      // Tokens left on disk while the choice was off are not a sign-in the person kept: they go now,
      // so turning the choice on cannot bring them back.
      if (localStorage.getItem(STAY_KEY) !== '1') localStorage.removeItem(TOKENS_KEY);
      localStorage.setItem(STAY_KEY, '1');
      return;
    }
    // Turning it off while signed in with the long-lived sign-in in this browser: it moves to this
    // tab (the person stays signed in until the tab closes), and the copy on disk goes, so the
    // refresh token does not outlive the choice (and cannot come back when the choice is turned on).
    // Only a sign-in the person chose to keep is moved: tokens left while the choice was off are not one.
    const wasStaying = localStorage.getItem(STAY_KEY) === '1';
    const kept = wasStaying ? localStorage.getItem(TOKENS_KEY) : null;
    try {
      if (kept && !sessionStorage.getItem(TOKENS_KEY)) sessionStorage.setItem(TOKENS_KEY, kept);
    } catch {
      // This tab cannot keep it (full or blocked): the sign-in ends, but never stays on disk.
    } finally {
      // Whatever happened above, the long-lived copy and the choice go.
      try {
        localStorage.removeItem(TOKENS_KEY);
      } finally {
        localStorage.removeItem(STAY_KEY);
      }
    }
  } catch {
    // Storage is blocked; the sign-in stays per tab.
  } finally {
    emitUser();
  }
}

/** How long to wait for the sign-in window's answer by default. */
const SIGN_IN_WAIT_MS = 10 * 60_000;
/** The one-time code Dropbox sends back: printable characters only, and not unreasonably long. */
const isValidCode = (code: unknown): code is string => typeof code === 'string' && /^[\x21-\x7e]{1,2048}$/.test(code);
/** A PKCE verifier as RFC 7636 defines it: 43 to 128 characters of A-Z a-z 0-9 - . _ ~ */
export const isValidVerifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
/** The reason Dropbox gave for not signing in, made safe to show: printable characters, cut short. */
const safeReason = (text: unknown): string => (typeof text === 'string' ? text.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 120) : '');

/**
 * Waits for the sign-in window's answer with this `state` (other answers are ignored), at most
 * `waitMs` (Preferences › Advanced › Connections): a window closed without answering sends nothing,
 * and the page cannot see it close (it is on Dropbox's site), so only a time limit ends the wait.
 */
export function redirectAnswer(state: string, waitMs = SIGN_IN_WAIT_MS): { done: Promise<string>; stop: () => void; cancel: () => void } {
  // An empty state would match an answer that carries none.
  if (!state) throw new DriveAuthError(msg('Dropbox sign-in failed.'));
  const channel = new BroadcastChannel(DROPBOX_SIGN_IN_CHANNEL);
  let stop = () => channel.close();
  let cancel = () => {};
  const done = new Promise<string>((resolve, reject) => {
    stop = () => {
      clearTimeout(timer);
      channel.close();
    };
    // Ends the wait as a closed window, so this state can never be answered (a new attempt, or a sign-out, replaces it).
    cancel = () => {
      stop();
      reject(new DriveAuthError(msg('Dropbox sign-in was closed.')));
    };
    const timer = setTimeout(() => {
      stop();
      reject(new DriveAuthError(msg('Dropbox sign-in was closed.')));
    }, waitMs);
    channel.onmessage = (e: MessageEvent<DropboxRedirectAnswer>) => {
      // Only the answer to this sign-in (its random state, exactly) counts; anything else is ignored.
      if (!e.data || typeof e.data.state !== 'string' || e.data.state !== state) return;
      stop();
      const reason = safeReason(e.data.error);
      if (isValidCode(e.data.code)) resolve(e.data.code);
      else reject(new DriveAuthError(/access_denied|cancel/i.test(reason) ? msg('Dropbox sign-in was closed.') : reason ? msg('Dropbox sign-in failed: {reason}', { reason }) : msg('Dropbox sign-in failed.')));
    };
  });
  return { done, stop, cancel };
}

/** What signInWithDropbox reaches for; only tests replace these. */
export interface SignInEnv {
  auth?: DropboxAuth;
  appKey?: () => string | null;
  redirectUri?: () => string;
  /** Opens the sign-in window (the browser's window.open by default); null when blocked. */
  open?: () => (SignInWindow & { opener: unknown; close: () => void }) | null;
  waitMs?: number;
}

/**
 * Signs in to Dropbox in a window of its own (call it from a click, so the window may open), or
 * does nothing when already signed in. `stay` keeps the sign-in in this browser across visits.
 * A new attempt replaces the one before it (a window closed on Dropbox's site cannot be seen to
 * close, so that wait would otherwise hold for ten minutes): its wait ends as closed, its state is
 * dead, and this attempt uses the new `stay`.
 */
export async function signInWithDropbox(stay?: boolean, env: SignInEnv = {}): Promise<DropboxUser> {
  const a = env.auth ?? auth;
  const current = a.user();
  if (current) return current;
  requireOnline(msg('Signing in to Dropbox'));
  const appKey = (env.appKey ?? dropboxAppKey)();
  if (!appKey) throw new Error(msg('Dropbox is not set up for this site.'));
  if (desktop()) throw new Error(msg('Dropbox Projects open in the browser version of redcolumn.'));
  // Opened first, while the click still counts, then sent to Dropbox once the challenge is ready.
  const popup = env.open ? env.open() : (window.open('about:blank', 'nb-dropbox-sign-in', 'popup,width=560,height=720') as ReturnType<NonNullable<SignInEnv['open']>>);
  if (!popup) throw new DriveAuthError(msg('The Dropbox sign-in window was blocked. Allow pop-ups for this site, then try again.'));
  // The window is ours (about:blank) until it is sent to Dropbox: cut its link back to this page first.
  popup.opener = null;
  if (stay !== undefined) setStaySignedInToDropbox(stay);
  // Only an attempt that really starts replaces the one before it: a refused one (offline, no app
  // key, a blocked window) leaves the live attempt alone.
  const mine = ++attempt;
  try {
    return await completeDropboxSignIn({ appKey, redirectUri: (env.redirectUri ?? dropboxRedirectUri)(), popup, auth: a, waitMs: env.waitMs });
  } catch (err) {
    // The window is the same named one for every attempt: a replaced attempt leaves it to its replacement.
    if (mine === attempt) popup.close();
    throw err;
  }
}

/** Counts sign-in attempts: only the latest one may close the shared sign-in window. */
let attempt = 0;

/** The window the sign-in sends to Dropbox's sign-in page. */
export interface SignInWindow {
  location: { href: string };
}

/**
 * The sign-in itself: a fresh verifier and `state`, the window sent to Dropbox, the answer waited
 * for (only one with this state counts), and the code traded for tokens with the same redirect
 * address and the verifier that never left this page.
 */
export async function completeDropboxSignIn(o: { appKey: string; redirectUri: string; popup: SignInWindow; auth: DropboxAuth; waitMs?: number }): Promise<DropboxUser> {
  const verifier = newVerifier();
  const state = newVerifier();
  // One sign-in at a time: an attempt still waiting is ended (as closed) before this one starts.
  cancelSignIn();
  // Registered before anything is awaited, so a cancel at any point is seen: the attempt then ends
  // as closed and never touches the window again (it may be a newer attempt's, or signed out of).
  let cancelled = false;
  let answer: ReturnType<typeof redirectAnswer> | null = null;
  const handle = {
    cancel: () => {
      cancelled = true;
      answer?.cancel();
    },
  };
  waiting = handle;
  const closed = () => new DriveAuthError(msg('Dropbox sign-in was closed.'));
  try {
    const challenge = await codeChallenge(verifier);
    if (cancelled) throw closed();
    const url = authorizeUrl({ appKey: o.appKey, redirectUri: o.redirectUri, challenge, state });
    answer = redirectAnswer(state, o.waitMs);
    // A handler from the start: a cancel or a time limit can end the wait before anything awaits it.
    const done = answer.done;
    done.catch(() => {});
    o.popup.location.href = url;
    const code = await done;
    if (cancelled) throw closed();
    // The same address as the sign-in page was given: Dropbox compares them exactly.
    return await o.auth.exchange(code, verifier, o.redirectUri, () => !cancelled);
  } finally {
    answer?.stop();
    if (waiting === handle) waiting = null;
  }
}

/** The sign-in wait that is running, if any. */
let waiting: { cancel: () => void } | null = null;

/** Ends the sign-in wait that is running (as a closed window): its state can no longer be answered. */
function cancelSignIn() {
  waiting?.cancel();
  waiting = null;
}

/**
 * Signs out of Dropbox here: a sign-in in progress is ended, the tokens are forgotten in both places
 * at once (a sign-in made while Dropbox is slow to answer is never wiped), then revoked at Dropbox.
 */
export async function signOutOfDropbox(a: DropboxAuth = auth): Promise<void> {
  cancelSignIn();
  await a.revoke();
}

/** Folder links the app has seen, by Project ID, for "Open in Dropbox". */
export const dropboxFolderLinks = new Map<string, string>();

/** A web link to a Dropbox Project's folder, once the app has seen one. */
export const dropboxFolderUrl = (folderId: string): string => {
  const link = dropboxFolderLinks.get(folderId);
  return (link && parseDropboxLink(link)) || 'https://www.dropbox.com/home';
};

/** Whether a Project ID is a Dropbox shared folder's. */
export const isDropboxId = (id: string): boolean => /^dbx:\d+$/.test(id);

/** A Dropbox link to a folder (`www.dropbox.com/scl/fo/…` or `/sh/…`), or null. */
export function parseDropboxLink(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === 'https:' && !url.username && !url.password && /^(www\.)?dropbox\.com$/i.test(url.hostname) && /^\/(scl\/fo|sh)\//.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

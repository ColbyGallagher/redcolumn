import type { ServerAddress } from '../connect/serverAddress.ts';
import {
  createServerClient,
  EXPECTED_USER_HEADER,
  ServerClientError,
  type ProjectRole,
  type ServerClient,
  type ServerSessionsResponse,
  type ServerUser,
} from '../connect/client.ts';
import { listDocuments, type DocumentSummary, type FetchLike } from './documentsApi.ts';
import { getProjectRegister, type ProjectRegisterData } from './registerApi.ts';
import { closeView, leaveView, NO_SERVER_VIEWS, recentView, showView, viewKey, type ServerView, type ServerViewTabs } from './serverViews.ts';
import { forgetStoredSection } from './projectPlace.ts';
import { noteSignOut } from './signOutMarks.ts';
import { forgetDrawings } from './serverDrawings.ts';
import { holdsUnsaved, unlessUnsaved } from './unsavedProcess.ts';
import { IndexedDbCacheBackend, MAX_OFFLINE_AGE_MS, OfflineCache } from './offlineCache.ts';
import { localViewStore, mergeViews, parseViews, serializeViews, viewsOfProjects, type ViewStore } from './serverViewsStore.ts';
import { readSheetsOfFile, uploadPdf, type NewRevision, type SheetReader, type SheetSuggestion, type UploadAttempt } from './upload.ts';

/*
 * What the app knows about the redcolumn server it is served by: who is signed in and their
 * projects. The sign-in screen, the Projects panel and the server's views in the main area show it,
 * and any of them can be gone at any time (a document comes to the front, or another side panel),
 * so it lives here, together with what must outlast them: uploads under way, documents being
 * opened and the views that have a tab.
 *
 * The session cookie is shared by every window, so who it names can change under any of them.
 * Nothing done for one person may reach the server, or the screen, as another's. So whatever
 * carries a person's work names them, and is checked by whoever reads the cookie: an HTTP request
 * by the server (`EXPECTED_USER_HEADER`), and a document's socket by its welcome
 * (`WsSyncTransport`'s `userId`). What is held here for a person goes out of view when someone
 * else signs in (their unfinished uploads wait for them, the rest is dropped), and `onSession`
 * tells whoever holds more of it.
 */

export type SessionPhase =
  /** Not asked yet. */
  | 'unknown'
  | 'checking'
  | 'signed-out'
  | 'signed-in'
  /** The server did not answer, so it is not known who is signed in. */
  | 'unreachable';

export interface UploadState {
  file: File;
  /** Given again to carry on where the upload stopped. */
  attempt: UploadAttempt;
  /** Set when the file is a new revision of a document, with the sheet numbers read from it. */
  revision?: NewRevision & { sheetSuggestions: readonly SheetSuggestion[] };
  /** Which try is sending it: a try carries on only while the upload still names it. */
  run: number;
  sent: number;
  busy: boolean;
  /** Set while a new document's sheet numbers are read, before any of it is sent. */
  readingSheets?: boolean;
  error: unknown;
}

export interface WorkspaceState {
  phase: SessionPhase;
  user: ServerUser | null;
  /** Null until it has been read for this user. */
  list: ServerSessionsResponse | null;
  listing: boolean;
  /** Why the list could not be read. */
  listError: unknown;
  /** Counts Refresh, on which each shown project's documents are read again. */
  refreshes: number;
  /** The overview and project views that have a tab, and which is in front. */
  views: ServerViewTabs;
  /** The last sign-out ended the session here, but the server did not confirm it. */
  signOutFailed: boolean;
  /** The upload in each project, by project id. */
  uploads: Readonly<Record<string, UploadState>>;
  /** Counts the uploads finished in each project, on which its documents are read again. */
  uploaded: Readonly<Record<string, number>>;
  /** Tab ids of the documents being opened. */
  opening: readonly string[];
  /**
   * Set while the server cannot be reached and what is shown was saved on this device: when it was
   * last read from the server. Nothing that needs the server works until it is reached again.
   */
  offline: { since: number } | null;
  /**
   * Set at the sign-in prompt when the server cannot be reached and the copy this device kept is
   * too old to open as its person (see `MAX_OFFLINE_AGE_MS`): signing in needs the server.
   */
  needsServer: boolean;
}

/** What work done for one person needs to write to the offline cache later without outliving their session. */
export interface OfflineScope {
  cache: OfflineCache;
  userId: string;
  /** Whether the person is still signed in as they were when this was made. Checked before and after each write. */
  current: () => boolean;
  /** Drops what was written for the person if they are no longer signed in here. */
  abandon: () => Promise<void>;
}

/** How soon the server is tried again while it cannot be reached. */
const RETRY_MS = 15_000;
/**
 * `fetch` from the page's own address, with its cookie: the server that serves this app in a browser.
 * The only way to it is through the workspace, which the desktop app points at the chosen server, with
 * its sign-in. So no request module has a default of its own (serverRequests.test.ts).
 */
const pageFetch: FetchLike = (input, init) => fetch(input, init);
/** How long the server has to say who is signed in, or to send the list, before it counts as not answering. */
export const ANSWER_LIMIT_MS = 15_000;

function answered<T>(asked: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const limit = setTimeout(() => reject(new ServerUnreachable()), ANSWER_LIMIT_MS);
    void asked.then(resolve, reject).finally(() => clearTimeout(limit));
  });
}

/** How far ahead of now a saved time may be before it is taken as a clock set back rather than drift. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** A request that got no answer: `fetch` itself failed, with no network or no server. Not an error thrown while handling an answer. */
export class ServerUnreachable extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The server cannot be reached', options);
    this.name = 'ServerUnreachable';
  }
}

/**
 * Whether a request failed for want of a server to answer it: the network failed before any
 * answer (see `ServerWorkspace.send`, which says so), or a gateway had nothing behind it. A
 * mistake in code that handles an answer is not that, and is not hidden as that.
 */
export function isUnreachable(err: unknown): boolean {
  if (err instanceof ServerClientError) return err.status === 502 || err.status === 503 || err.status === 504;
  return err instanceof ServerUnreachable;
}

/** Where windows tell each other who is signed in: a `BroadcastChannel`. */
export interface SessionChannel {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

const START: WorkspaceState = {
  phase: 'unknown',
  user: null,
  list: null,
  listing: false,
  listError: null,
  refreshes: 0,
  views: NO_SERVER_VIEWS,
  signOutFailed: false,
  uploads: {},
  uploaded: {},
  opening: [],
  offline: null,
  needsServer: false,
};

/** Whether a role may add documents. The server refuses everyone else. */
export const mayAddDocuments = (role: ProjectRole | null | undefined): boolean => role === 'project_admin' || role === 'reviewer';

/** Said for a request that changes something and is made with nobody signed in. No user has this id. */
const NOBODY = 'anonymous';

/** Who a request says it is for, or null when it need not say. */
function requestFor(path: string, method: string, userId: string | null): string | null {
  if (path !== '/auth/logout' && !path.startsWith('/api/')) return null;
  const reads = method === 'GET';
  // Anyone who has an invitation's link may read it.
  if (reads && path.startsWith('/api/invites/')) return null;
  return userId ?? (reads ? null : NOBODY);
}

function naming(init: RequestInit | undefined, userId: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set(EXPECTED_USER_HEADER, userId);
  return { ...init, headers };
}

/** Whether the server refused a request because the cookie is not the person it named. */
async function refusedAsAnother(res: Response): Promise<boolean> {
  if (res.status !== 409) return false;
  try {
    return ((await res.clone().json()) as { error?: unknown }).error === 'user_changed';
  } catch {
    return false;
  }
}

/** What a caller is told when its request is not, or may not be, made for the person it was for. */
const notSignedIn = () => new ServerClientError(401, 'unauthenticated');

const without = <T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const next = { ...record };
  delete next[key];
  return next;
};

/** What is told to those watching for a view coming to the front. */
export interface ViewShownOptions {
  /** The side panel was not what asked for it, so a drawer showing it is left open. */
  keepPanel: boolean;
}
type ViewListener = (options: ViewShownOptions) => void;

/** Work on documents that goes on by itself: files waiting to be added, or an export. */
export interface Work {
  readonly kind: 'upload' | 'export';
  busy(): boolean;
  stop(): void;
  /** Calls `listener` whenever `busy` may have changed. */
  subscribe?(listener: () => void): () => void;
}

export class ServerWorkspace {
  /** `fetch` for the server's API, made for whoever is signed in here as the call is made. */
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly client: ServerClient;
  private state = START;
  private readonly listeners = new Set<() => void>();
  private readonly sessionListeners = new Set<(userId: string | null) => void>();
  private readonly viewListeners = new Set<ViewListener>();
  /** Changes when who is signed in does, so an answer to an earlier question is dropped. */
  private epoch = 0;
  private listRequest = 0;
  private checking: Promise<void> | null = null;
  /** Whose uploads and open projects these are, kept through a session that ends. */
  private owner: string | null = null;
  /** Who the other windows were last told, or told this one, is signed in. */
  private shared: string | null | undefined;
  /** The unfinished uploads of people signed in before, by user id, until they sign in again. */
  private readonly waitingUploads = new Map<string, WorkspaceState['uploads']>();
  private runs = 0;
  private readonly work = new Set<Work>();
  private readonly workListeners = new Set<() => void>();
  /** Stops each project's upload while its sheet numbers are being read. */
  private readonly uploadAborts = new Map<string, AbortController>();
  private readonly readSheets: SheetReader;
  /** Each project's documents as last read, shown while they are read again. */
  private readonly documents = new Map<string, DocumentSummary[]>();
  private readonly openings = new Map<string, Promise<void>>();
  private readonly finishedInvites = new Set<string>();
  private fetchImpl: FetchLike;
  private customSignOut: (() => Promise<void>) | null = null;
  private server: ServerAddress | null = null;
  private readonly upload: typeof uploadPdf;
  private readonly channel: SessionChannel | null;
  private viewStore: ViewStore | null;
  /** What is kept of the server's projects for when it cannot be reached. */
  offlineCache: OfflineCache | null;
  private lastContact: number | null = null;
  /** Changes when what the offline cache holds for anyone is dropped, so work begun before is not written after. */
  private cacheGeneration = 0;
  /** Whose copy is too old to open, while `needsServer`. */
  private expired: string | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whose kept view tabs wait for their project list, to come back as it is read. */
  private restoring: string | null = null;
  /** Whether view tabs have come back since the app opened: only the first person to sign in has them. */
  private restored = false;
  /** Who has been signed in here since the app opened and has left: their kept view tabs come back if they sign in again. */
  private readonly leftHere = new Set<string>();
  /** Whether a document is in front in the left pane, as the app says. */
  private documentInFront: () => boolean = () => false;

  constructor(
    fetchImpl: FetchLike = pageFetch,
    upload: typeof uploadPdf = uploadPdf,
    channel: SessionChannel | null = null,
    viewStore: ViewStore | null = null,
    offlineCache: OfflineCache | null = null,
    readSheets: SheetReader = readSheetsOfFile,
  ) {
    this.readSheets = readSheets;
    this.offlineCache = offlineCache;
    this.fetchImpl = fetchImpl;
    this.upload = upload;
    this.channel = channel;
    this.viewStore = viewStore;
    if (channel) channel.onmessage = (event) => this.heard(event.data);
    this.fetch = (input, init) => this.send(input, init, this.userId);
    this.client = createServerClient(this.fetch);
  }

  readonly getSnapshot = (): WorkspaceState => this.state;

  /**
   * What is kept on this device for the server is under this: the selected server's in desktop mode
   * (see serverAddress.ts), else window.location.origin.
   */
  get storageKey(): string {
    return this.server?.storageKey ?? (typeof window !== 'undefined' ? window.location.origin : '');
  }

  /** The selected server, when connected to one from the desktop app via Bearer tokens; else null. */
  get remoteServer(): ServerAddress | null {
    return this.server;
  }

  /**
   * Switches this workspace to a desktop-configured remote server (or clears it back to local).
   * Browser server mode never calls this. The same server at a new address is not a switch.
   */
  configureDesktopServer(options: { server: ServerAddress; fetchImpl?: FetchLike; signOut?: () => Promise<void> } | null): void {
    const next = options?.server ?? null;
    const same = next !== null && this.server?.storageKey === next.storageKey;
    this.server = next;
    this.fetchImpl = options?.fetchImpl ?? pageFetch;
    this.customSignOut = options?.signOut ?? null;
    if (same) return;

    this.epoch += 1;
    this.checking = null;
    this.stopRetrying();
    this.putAway();
    this.owner = null;
    this.restored = false;
    this.restoring = null;
    this.leftHere.clear();
    this.waitingUploads.clear();
    this.shared = undefined;
    this.expired = null;
    this.lastContact = null;
    this.cacheGeneration += 1;
    if (typeof window !== 'undefined') {
      this.viewStore = localViewStore(this.storageKey);
      this.offlineCache = offlineCacheFor(this.storageKey);
    }
    this.set({ ...START });
    this.announce(null);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private set(patch: Partial<WorkspaceState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  // ---- Requests -------------------------------------------------------------------------------

  private async send(input: string | URL | Request, init: RequestInit | undefined, userId: string | null): Promise<Response> {
    const epoch = this.epoch;
    const path = typeof input === 'string' ? input : '';
    const named = requestFor(path, init?.method ?? 'GET', userId);
    let res: Response;
    try {
      res = await this.fetchImpl(input as string, named === null ? init : naming(init, named));
    } catch (err) {
      // `fetch` rejects with a TypeError when there was no answer at all. The browser saying it is offline counts too;
      // a request its caller gave up on (an abort) is neither.
      const gaveUp = typeof DOMException !== 'undefined' && err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError');
      const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false && !gaveUp;
      throw err instanceof TypeError || browserOffline ? new ServerUnreachable({ cause: err }) : err;
    }
    if (named !== null && (await refusedAsAnother(res))) {
      // The cookie has changed hands: nothing carries on until the server has said whose it is.
      if (epoch === this.epoch) {
        this.suspend();
        await this.check();
      }
      throw notSignedIn();
    }
    if (res.status === 401 && path.startsWith('/api/') && epoch === this.epoch) this.signedOut();
    return res;
  }

  /**
   * `fetch` for work begun by `userId`, such as an upload or a document being opened. Nothing is
   * sent unless they are signed in here and the work is still wanted, and what is sent names them.
   */
  fetchAs(userId: string, wanted: () => boolean = () => true): FetchLike {
    return async (input, init) => {
      if (this.userId !== userId || !wanted()) throw notSignedIn();
      return this.send(input, init, userId);
    };
  }

  // ---- The session ----------------------------------------------------------------------------

  /** Who is signed in here, or null when nobody is known to be. */
  get userId(): string | null {
    return this.state.phase === 'signed-in' ? (this.state.user?.id ?? null) : null;
  }

  /** Has `work` asked about before the server is left or signed out of, and stopped if that goes ahead. */
  addWork(work: Work): void {
    this.work.add(work);
    work.subscribe?.(() => this.workChanged());
  }

  /** Work of one file, under way until the returned function is called. */
  beginWork(kind: Work['kind'], stop: () => void = () => {}): () => void {
    const work: Work = { kind, busy: () => true, stop };
    this.addWork(work);
    this.workChanged();
    return () => {
      if (this.work.delete(work)) this.workChanged();
    };
  }

  /** Whether any file is being added or exported, one of several or on its own. */
  filesUnderWay(): boolean {
    return this.workUnderWay() !== null || Object.values(this.state.uploads).some((u) => u.busy);
  }

  /** Hears of work beginning and ending. An upload of one file is heard of through `subscribe`. */
  subscribeWork = (listener: () => void): (() => void) => {
    this.workListeners.add(listener);
    return () => void this.workListeners.delete(listener);
  };

  private workChanged(): void {
    for (const listener of [...this.workListeners]) listener();
  }

  /** What is still going: files being added before an export. */
  workUnderWay(): Work['kind'] | null {
    const kinds = [...this.work].filter((w) => w.busy()).map((w) => w.kind);
    return kinds.includes('upload') ? 'upload' : (kinds[0] ?? null);
  }

  private stopWork(): void {
    for (const work of this.work) if (work.busy()) work.stop();
  }

  /** Whether someone other than `userId` is signed in here, so what is theirs must not be shown. */
  isSomeoneElse(userId: string): boolean {
    const here = this.userId;
    return here !== null && here !== userId;
  }

  /**
   * Calls `listener` as it is learned who holds the session: a user's id each time they are
   * confirmed, or null while nobody is known to. It is called before this window sends or shows
   * anything more.
   */
  onSession(listener: (userId: string | null) => void): () => void {
    this.sessionListeners.add(listener);
    return () => void this.sessionListeners.delete(listener);
  }

  private announce(userId: string | null): void {
    for (const listener of [...this.sessionListeners]) {
      try {
        listener(userId);
      } catch (err) {
        // The others still have to hear: each is looking after someone's work.
        console.error('Could not follow a change of session:', err);
      }
    }
  }

  private share(userId: string | null): void {
    if (this.shared === userId) return;
    this.shared = userId;
    this.channel?.postMessage({ userId, server: this.storageKey });
  }

  /** Whether the server is being asked who is signed in. */
  get asking(): boolean {
    return this.checking !== null;
  }

  /** This window has itself found that `userId`, or nobody, is signed in now: as if another window had said so. */
  heardElsewhere(userId: string | null): void {
    this.heard({ userId, server: this.storageKey });
  }

  /**
   * Another window has found someone else signed in to this window's server, or nobody. The server
   * is asked who.
   */
  private heard(message: unknown): void {
    const { userId, server } = (message ?? {}) as { userId?: unknown; server?: unknown };
    if (userId !== null && typeof userId !== 'string') return;
    // A person has a different id on each server, so what is said of another one means nothing here.
    // An older version names none: it is heeded only where every window has the same server, which is
    // in a browser.
    if (server === undefined ? this.server !== null : server !== this.storageKey) return;
    this.shared = userId;
    // Nothing of the server's has been asked for or shown here.
    if (this.state.phase === 'unknown') return;
    // A session on this server has ended: the copy of its projects goes too, whether or not the
    // server can be asked.
    if (userId === null && server !== undefined) {
      // An answer already on its way may be from before.
      this.epoch += 1;
      this.checking = null;
      this.signedOut();
      // On a desktop it can arrive late, after someone has signed in again. In a browser a sign-out
      // the server refused leaves the cookie, and asking would sign the person in again.
      if (this.server) void this.check();
      return;
    }
    if (userId === null ? this.state.phase === 'signed-out' : userId === this.userId) return;
    if (this.userId !== null) {
      this.suspend();
    } else {
      // An answer already on its way may be out of date.
      this.epoch += 1;
      this.checking = null;
    }
    void this.check();
  }

  /** For a view that has just appeared: finds out who is signed in, and reads their list again. */
  activate(): Promise<void> {
    if (this.state.phase !== 'signed-in') return this.check();
    if (this.state.listing) return Promise.resolve();
    return this.ifStillSignedIn(() => (this.state.listing ? Promise.resolve() : this.refresh()));
  }

  /** Asks who is signed in, then runs `then` unless that has changed (which reads afresh itself). */
  private async ifStillSignedIn(then: () => Promise<void>): Promise<void> {
    const was = this.userId;
    await this.check();
    if (was !== null && this.userId === was) await then();
  }

  /** Why the server was not heard from when last asked who is signed in; null where it was. */
  lastCheckError: unknown = null;

  /** Asks the server who is signed in. */
  check(): Promise<void> {
    if (this.checking) return this.checking;
    const epoch = this.epoch;
    if (this.state.phase === 'unknown') this.set({ phase: 'checking' });
    const asked: Promise<void> = answered(this.client.me())
      .then(
        (user) => {
          if (epoch !== this.epoch) return;
          this.lastCheckError = null;
          if (this.state.needsServer) this.answered(user);
          if (!user) {
            this.signedOut();
          } else if (this.state.user?.id === user.id) {
            const wasOffline = this.state.offline !== null;
            this.lastContact = Date.now();
            this.stopRetrying();
            this.set({ user, offline: null });
            this.remember(user);
            this.announce(user.id);
            // Back on the server: what was read from this device is read again.
            if (wasOffline) {
              this.set({ refreshes: this.state.refreshes + 1 });
              void this.refresh();
            }
          } else {
            this.adopt(user);
          }
        },
        (err: unknown) => {
          if (epoch !== this.epoch) return;
          this.lastCheckError = err;
          const { phase } = this.state;
          // With no server to ask, the person last signed in here still has their projects, as saved.
          if (isUnreachable(err) && (phase === 'checking' || phase === 'unreachable')) return this.openOffline(epoch);
          // No answer changes nothing that is already known.
          if (phase === 'checking') this.set({ phase: 'unreachable' });
          else if (phase === 'signed-in' && isUnreachable(err)) this.markOffline();
        },
      )
      .finally(() => {
        if (this.checking === asked) this.checking = null;
      });
    this.checking = asked;
    return asked;
  }

  /** The server answered while the copy of a person's projects was too old to open: it has now said whether their session stands. */
  private answered(user: ServerUser | null): void {
    const was = this.expired;
    this.expired = null;
    this.set({ needsServer: false });
    // Their session is gone, as for a sign-out: the copy goes with it. Unsent changes are kept by their documents, for them.
    if (was && user?.id !== was) this.keepOffline((cache) => cache.forget(was));
  }

  /** The server has said who this is, on signing in or accepting an invitation. */
  signedIn(user: ServerUser): void {
    // The same person again: nothing changes hands.
    if (this.userId === user.id) {
      this.set({ user });
      void this.refresh();
      return;
    }
    this.adopt(user);
  }

  /** Takes over what is held here for `user`, putting away whoever's it was. */
  private claim(user: ServerUser): void {
    this.epoch += 1;
    this.checking = null;
    if (this.owner !== user.id) {
      if (this.owner !== null) this.leftHere.add(this.owner);
      this.putAway();
      this.owner = user.id;
      this.set({ uploads: this.waitingUploads.get(user.id) ?? {} });
      this.waitingUploads.delete(user.id);
    }
    // Their view tabs from before the app was reloaded come back once their projects are known.
    // A person signing in again after leaving here finds theirs too, as after a reload.
    this.restoring = this.viewStore && (!this.restored || this.leftHere.has(user.id)) ? user.id : null;
    this.leftHere.delete(user.id);
  }

  private adopt(user: ServerUser): void {
    this.claim(user);
    this.lastContact = Date.now();
    this.stopRetrying();
    // Whatever was kept on this device for anyone else is not for this person to see. It is dropped
    // with nobody marked as signed in first, and a delete that fails does not stop this person being marked.
    this.cacheGeneration += 1;
    this.keepOffline(async (cache) => {
      await cache.forgetOthers(user.id).catch((err: unknown) => console.warn('Could not drop what was kept for someone else:', err));
      await cache.remember(user);
      await cache.sweep(user.id);
    });
    if (this.state.needsServer) this.answered(user);
    this.set({ phase: 'signed-in', user, list: null, listing: false, listError: null, signOutFailed: false, offline: null });
    this.announce(user.id);
    this.share(user.id);
    void this.refresh();
  }

  /** Tells other windows on the server kept under `server` that it has been signed out of here. */
  tellSignedOut(server: string): void {
    this.channel?.postMessage({ userId: null, server });
  }

  /** The session has ended. Signing in again as the same person finds the same view tabs. */
  signedOut(): void {
    if (this.state.phase === 'signed-out') return;
    // Their projects are not kept on a device they are no longer signed in on.
    const was = this.state.user?.id ?? this.owner;
    // Work for them begun before this does not write to the copy afterwards.
    this.cacheGeneration += 1;
    if (was) this.keepOffline((cache) => cache.forget(was));
    this.suspend();
    this.share(null);
  }

  /** Stops acting for anyone, here only: the others are told once the server has said who it is. */
  private suspend(): void {
    if (this.state.phase === 'signed-out') return;
    this.epoch += 1;
    this.checking = null;
    this.documents.clear();
    this.stopRetrying();
    this.set({ phase: 'signed-out', user: null, list: null, listing: false, listError: null, offline: null });
    this.announce(null);
  }

  /**
   * Signs out, closing the view tabs and keeping unfinished uploads for the same person. Open
   * documents hear of it through `onSession` and lock. It ends the session here even when the
   * server cannot be told, which `signOutFailed` then says.
   *
   * `on` is the `storageKey` of the server the person meant: nothing is done if this window has
   * since changed to another.
   */
  async signOut(on: string = this.storageKey): Promise<void> {
    if (on !== this.storageKey) return;
    this.stopWork();
    // Before the server is told, which closes the drawings' sockets.
    noteSignOut(on);
    const was = this.userId;
    const cache = this.offlineCache;
    let confirmed = false;
    try {
      if (this.customSignOut) await this.customSignOut();
      else await this.client.logout();
      confirmed = true;
    } finally {
      // The drawings to open at the next start are theirs no longer.
      if (was !== null) forgetDrawings({ server: on, userId: was });
      if (on !== this.storageKey) {
        // Changed while the server was being told: only what was kept for the old one goes.
        if (was !== null) void cache?.forget(was).catch((err: unknown) => console.warn('Could not drop the copy of the projects:', err));
      } else if (this.userId === null || this.userId === was) {
        // Not when the server answered that the session is someone else's: theirs stays.
        this.putAway();
        // What was kept stays kept, for the same person signing in again.
        if (was !== null) this.leftHere.add(was);
        this.owner = null;
        this.signedOut();
        this.set({ signOutFailed: !confirmed });
      }
    }
  }

  /** Takes what is held for its owner out of view. Only their unfinished uploads are kept. */
  private putAway(): void {
    this.stopWork();
    const uploads = Object.entries(this.state.uploads);
    if (this.owner !== null && uploads.length) {
      // No try is sending these any more: each waits for Resume or Cancel.
      const waiting = uploads.map(([projectId, upload]) => {
        const error = upload.busy ? notSignedIn() : upload.error;
        return [projectId, { ...upload, run: 0, busy: false, error }] as const;
      });
      this.waitingUploads.set(this.owner, Object.fromEntries(waiting));
    }
    this.documents.clear();
    this.openings.clear();
    this.set({ views: NO_SERVER_VIEWS, uploads: {}, uploaded: {}, opening: [] });
  }

  /** An invitation accepted or dismissed is not offered again while the app is open. */
  finishInvite(token: string): void {
    this.finishedInvites.add(token);
  }

  inviteFinished(token: string): boolean {
    return this.finishedInvites.has(token);
  }

  // ---- Projects and documents -----------------------------------------------------------------

  /** Reads the projects and review sessions again, keeping what is shown until they arrive. */
  async refresh(): Promise<void> {
    if (this.state.phase !== 'signed-in') return;
    const epoch = this.epoch;
    const request = ++this.listRequest;
    const stale = () => epoch !== this.epoch || request !== this.listRequest;
    this.set({ listing: true });
    try {
      const list = await answered(this.client.listSessions());
      if (!stale()) {
        const userId = this.userId;
        this.lastContact = Date.now();
        this.stopRetrying();
        // Read from the server again, after a time on what this device kept: so are the documents.
        const refreshes = this.state.offline ? this.state.refreshes + 1 : this.state.refreshes;
        this.set({ list, listing: false, listError: null, offline: null, refreshes });
        if (userId) this.keepOffline((cache) => cache.saveList(userId, list));
        // The server just answered for them: the copy's age is counted from now.
        if (this.state.user) this.remember(this.state.user);
        this.restoreViews(list);
      }
    } catch (err) {
      if (stale()) return;
      if (err instanceof ServerClientError && err.status === 401) this.signedOut();
      else if (isUnreachable(err)) {
        this.set({ listing: false, listError: null });
        this.markOffline();
        await this.showKeptList(epoch);
      } else this.set({ listing: false, listError: err });
    }
  }

  /** With no list yet and no server to read it from, the one kept on this device. */
  private async showKeptList(epoch: number): Promise<void> {
    const userId = this.userId;
    if (!this.offlineCache || userId === null || this.state.list) return;
    const kept = await this.offlineCache.loadList(userId).catch(() => null);
    if (!kept || epoch !== this.epoch || this.state.list) return;
    this.set({ list: kept.data, offline: { since: kept.at } });
    this.restoreViews(kept.data);
  }

  // ---- Offline --------------------------------------------------------------------------------

  /** Runs a write to the offline cache, whose failure (a full disk, blocked storage) only loses the copy. */
  private keepOffline(write: (cache: OfflineCache) => Promise<unknown>): void {
    const cache = this.offlineCache;
    if (!cache) return;
    void write(cache).catch((err: unknown) => console.warn('Could not keep a copy of the projects on this device:', err));
  }

  private remember(user: ServerUser): void {
    this.keepOffline((cache) => cache.remember(user));
  }

  /** For work done for `userId` that keeps something on this device later: it must not be written once they are gone. */
  offlineScope(userId: string): OfflineScope | null {
    const cache = this.offlineCache;
    if (!cache) return null;
    const generation = this.cacheGeneration;
    return {
      cache,
      userId,
      current: () => this.userId === userId && this.cacheGeneration === generation,
      abandon: async () => {
        if (this.userId !== userId) await cache.forget(userId);
      },
    };
  }

  /** The server cannot be reached: what is shown is as of the last time it was. */
  markOffline(): void {
    if (this.state.phase !== 'signed-in' || this.state.offline) return;
    this.set({ offline: { since: this.lastContact ?? Date.now() } });
    this.scheduleRetry();
  }

  /** Tries the server again now, as when the network comes back. */
  reconnect(): Promise<void> {
    return this.check();
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.state.offline && !this.state.needsServer) return;
      void this.check().finally(() => {
        if (this.state.offline || this.state.needsServer) this.scheduleRetry();
      });
    }, RETRY_MS);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  private stopRetrying(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /**
   * The server cannot be reached and nobody is known to be signed in: the person who last was,
   * and has not signed out, sees their projects as this device saved them.
   */
  private async openOffline(epoch: number): Promise<void> {
    const cache = this.offlineCache;
    let who: Awaited<ReturnType<OfflineCache['whoWasSignedIn']>> = null;
    let list: Awaited<ReturnType<OfflineCache['loadList']>> = null;
    try {
      who = cache ? await cache.whoWasSignedIn() : null;
      list = cache && who ? await cache.loadList(who.data.id) : null;
    } catch {
      who = null;
    }
    if (epoch !== this.epoch) return;
    if (!who) {
      if (this.state.phase === 'checking') this.set({ phase: 'unreachable' });
      return;
    }
    // Too long since the server last confirmed this person: nobody is shown their projects until it can be asked.
    // What the cache and their documents hold for them stays, for when they sign in again.
    // A copy dated well ahead of now was saved under a clock that has since been set back, so its age
    // cannot be trusted and it counts as expired too.
    const age = Date.now() - who.at;
    if (age > MAX_OFFLINE_AGE_MS || age < -CLOCK_SKEW_MS) {
      this.expired = who.data.id;
      this.set({ phase: 'signed-out', user: null, list: null, listing: false, listError: null, offline: null, needsServer: true });
      this.scheduleRetry();
      return;
    }
    const user = who.data;
    this.claim(user);
    this.set({
      phase: 'signed-in',
      user,
      list: list?.data ?? null,
      listing: false,
      listError: null,
      signOutFailed: false,
      offline: { since: list?.at ?? who.at },
    });
    // Documents it left open lock or unlock as the session does, but nothing is said to other windows.
    this.announce(user.id);
    if (list) this.restoreViews(list.data);
    this.scheduleRetry();
  }

  /** The Refresh button: who is signed in, the list, and the documents of whatever shows them. */
  refreshAll(): Promise<void> {
    if (this.state.phase !== 'signed-in') return this.check();
    return this.ifStillSignedIn(() => {
      this.set({ refreshes: this.state.refreshes + 1 });
      return this.refresh();
    });
  }

  // ---- Views in the main area -----------------------------------------------------------------

  /** Says whether a document is in front in the left pane, so view tabs coming back do not cover it. */
  setDocumentInFront(inFront: () => boolean): () => void {
    this.documentInFront = inFront;
    return () => {
      if (this.documentInFront === inFront) this.documentInFront = () => false;
    };
  }

  /** Calls `listener` each time a view is asked to the front, so the app can clear the way for it. */
  onViewShown(listener: ViewListener): () => void {
    this.viewListeners.add(listener);
    return () => void this.viewListeners.delete(listener);
  }

  /** Brings a view to the front, giving it a tab if it has none. */
  showView(view: ServerView, options: ViewShownOptions = { keepPanel: false }): void {
    // Another view takes the place of the one in front, which may hold edits not saved.
    if (holdsUnsaved() && this.state.views.front !== viewKey(view)) return unlessUnsaved(() => this.showView(view, options));
    const views = showView(this.state.views, view);
    if (views !== this.state.views) this.setViews(views);
    // Told even when it was in front already: a drawer may be covering it.
    for (const listener of [...this.viewListeners]) listener(options);
  }

  /** Brings the view in front last back, when there is a view tab at all. */
  showRecentView(): void {
    const view = recentView(this.state.views);
    // Not a choice made in the side panel, so it is left as it is.
    if (view) this.showView(view, { keepPanel: true });
  }

  /** Shows a project `userId` has just made, unless someone else is signed in by now. */
  showNewProject(userId: string, projectId: string): void {
    if (this.userId !== userId) return;
    // Under way before the view appears, so it waits for the list rather than miss the project.
    void this.refresh();
    this.showView({ kind: 'project', projectId });
  }

  /** A document has come to the front in the left pane. */
  leaveView(): void {
    const views = leaveView(this.state.views);
    if (views !== this.state.views) this.setViews(views);
  }

  closeView(key: string): void {
    const closed = this.state.views.tabs.find((v) => viewKey(v) === key);
    if (closed?.kind === 'project' && this.userId !== null) forgetStoredSection({ server: this.storageKey, userId: this.userId, projectId: closed.projectId });
    const views = closeView(this.state.views, key);
    if (views !== this.state.views) this.setViews(views);
  }

  closeAllViews(): void {
    if (this.state.views.tabs.length) this.setViews(NO_SERVER_VIEWS);
  }

  /** A change to the view tabs the person made: kept, for them, to come back after a reload. */
  private setViews(views: ServerViewTabs): void {
    this.set({ views });
    this.keepViews();
  }

  private keepViews(): void {
    // After the session ends, tabs closed at the sign-in prompt are still the last person's: they
    // are the ones in memory (another person signing in empties them), and are kept for them.
    const userId = this.userId ?? this.owner;
    // Until theirs have come back, what is kept is what is to come back.
    if (!this.viewStore || userId === null || this.restoring === userId) return;
    try {
      this.viewStore.save(userId, this.state.views.tabs.length ? serializeViews(this.state.views) : null);
    } catch {
      // Storage may be full or blocked. The tabs just do not outlast a reload.
    }
  }

  /** Brings back the view tabs kept for the person whose projects `list` is, without those no longer theirs. */
  private restoreViews(list: ServerSessionsResponse): void {
    const userId = this.userId;
    if (!this.viewStore || userId === null || this.restoring !== userId) return;
    this.restoring = null;
    this.restored = true;
    let kept: ServerViewTabs | null = null;
    try {
      kept = parseViews(this.viewStore.load(userId));
    } catch {
      // Unreadable storage is the same as none kept.
    }
    const current = this.state.views;
    // A document in front now was opened since the page loaded: the tabs come back behind it.
    const views = kept ? mergeViews(viewsOfProjects(kept, list.projects), current, this.documentInFront()) : current;
    if (views !== current) this.set({ views });
    this.keepViews();
    // One in front takes the left pane's place, as when it is asked for.
    if (views.front !== null && views.front !== current.front) for (const listener of [...this.viewListeners]) listener({ keepPanel: true });
  }

  cachedDocuments(projectId: string): DocumentSummary[] | null {
    return this.documents.get(projectId) ?? null;
  }

  async listDocuments(projectId: string): Promise<DocumentSummary[]> {
    const userId = this.userId;
    // Unnamed, the read would be answered for whoever the cookie turns out to be.
    if (userId === null) throw notSignedIn();
    const epoch = this.epoch;
    try {
      const documents = await listDocuments(projectId, this.fetchAs(userId));
      if (epoch === this.epoch) {
        this.documents.set(projectId, documents);
        this.keepOffline((cache) => cache.saveDocuments(userId, projectId, documents));
        // The server answers though it was thought out of reach: who is signed in is asked again.
        if (this.state.offline) void this.check();
      }
      return documents;
    } catch (err) {
      if (epoch === this.epoch && isUnreachable(err)) {
        this.markOffline();
        const kept = await this.offlineCache?.loadDocuments(userId, projectId).catch(() => null);
        if (kept && epoch === this.epoch) {
          this.documents.set(projectId, kept.data);
          return kept.data;
        }
      }
      if (epoch === this.epoch && err instanceof ServerClientError && (err.status === 403 || err.status === 404)) {
        // No longer theirs to see. The list says what is.
        this.documents.delete(projectId);
        void this.refresh();
      }
      throw err;
    }
  }

  /**
   * `fetch` for what is begun now: by the person signed in here (carries `EXPECTED_USER_HEADER`), on
   * this server and in this sign-in. Once either changes it sends nothing more.
   */
  authenticatedFetch(): FetchLike {
    const userId = this.userId;
    if (userId === null) throw notSignedIn();
    const epoch = this.epoch;
    const server = this.storageKey;
    return this.fetchAs(userId, () => epoch === this.epoch && server === this.storageKey);
  }

  /** Reads the live register across all documents of `projectId` for the signed-in user. */
  async getProjectRegister(projectId: string): Promise<ProjectRegisterData> {
    const userId = this.userId;
    if (userId === null) throw notSignedIn();
    const epoch = this.epoch;
    try {
      const register = await getProjectRegister(projectId, this.fetchAs(userId));
      if (epoch === this.epoch && this.state.offline) void this.check();
      return register;
    } catch (err) {
      if (epoch === this.epoch && isUnreachable(err)) this.markOffline();
      if (epoch === this.epoch && err instanceof ServerClientError && (err.status === 403 || err.status === 404)) {
        void this.refresh();
      }
      throw err;
    }
  }

  /** Sends a PDF to a project as a new document. */
  addPdf(projectId: string, file: File): Promise<void> {
    const userId = this.userId;
    return userId === null ? Promise.resolve() : this.runUpload(userId, projectId, file, {});
  }

  /** Sends a PDF to a project as a new revision of one of its documents. */
  addRevision(projectId: string, file: File, revision: NewRevision & { sheetSuggestions: readonly SheetSuggestion[] }): Promise<void> {
    const userId = this.userId;
    return userId === null ? Promise.resolve() : this.runUpload(userId, projectId, file, {}, revision);
  }

  /** Carries on an upload that gave up. */
  resumeUpload(projectId: string): Promise<void> {
    const userId = this.userId;
    const upload = this.state.uploads[projectId];
    return userId !== null && upload && !upload.busy
      ? this.runUpload(userId, projectId, upload.file, upload.attempt, upload.revision)
      : Promise.resolve();
  }

  cancelUpload(projectId: string): void {
    this.uploadAborts.get(projectId)?.abort();
    this.set({ uploads: without(this.state.uploads, projectId) });
  }

  private async runUpload(
    userId: string,
    projectId: string,
    file: File,
    attempt: UploadAttempt,
    revision?: UploadState['revision'],
  ): Promise<void> {
    const put = (upload: UploadState) => this.set({ uploads: { ...this.state.uploads, [projectId]: upload } });
    const run = ++this.runs;
    const abort = new AbortController();
    this.uploadAborts.set(projectId, abort);
    /** This try's upload, unless it has been cancelled, replaced or put away. */
    const mine = () => {
      const upload = this.state.uploads[projectId];
      return upload?.run === run ? upload : null;
    };
    put({ file, attempt, ...(revision ? { revision } : {}), run, sent: 0, busy: true, error: null });
    try {
      await this.upload(projectId, file, {
        attempt,
        signal: abort.signal,
        // A new revision's sheet numbers were read before it was sent; a new document's are read now.
        ...(revision
          ? {
              revision: { documentId: revision.documentId, revisionLabel: revision.revisionLabel },
              sheetSuggestions: revision.sheetSuggestions,
            }
          : {
              readSheetSuggestions: async (read, signal) => {
                const reading = (readingSheets: boolean) => {
                  const upload = mine();
                  if (upload) put({ ...upload, readingSheets });
                };
                reading(true);
                try {
                  return await this.readSheets(read, signal);
                } finally {
                  reading(false);
                }
              },
            }),
        // Whoever signs in later, nothing more of this goes out under their name.
        fetchImpl: this.fetchAs(userId, () => !!mine()),
        onProgress: (sent) => {
          const upload = mine();
          if (upload) put({ ...upload, sent });
        },
      });
      if (!mine()) return;
      this.set({ uploads: without(this.state.uploads, projectId) });
      this.noteUploaded(projectId);
    } catch (err) {
      const upload = mine();
      if (upload) put({ ...upload, busy: false, error: err });
    }
  }

  /** Says that a file has arrived in a project, so what lists its files reads again. */
  noteUploaded(projectId: string): void {
    this.set({ uploaded: { ...this.state.uploaded, [projectId]: (this.state.uploaded[projectId] ?? 0) + 1 } });
  }

  /** Runs `open` for a document's tab, once however often it is asked for while it runs. */
  openOnce(fileId: string, open: () => Promise<void> | void): Promise<void> {
    const running = this.openings.get(fileId);
    if (running) return running;
    this.set({ opening: [...this.state.opening, fileId] });
    const opening: Promise<void> = (async () => open())().finally(() => {
      // Not one forgotten when someone else signed in, whose place theirs may have taken.
      if (this.openings.get(fileId) !== opening) return;
      this.openings.delete(fileId);
      this.set({ opening: this.state.opening.filter((id) => id !== fileId) });
    });
    this.openings.set(fileId, opening);
    return opening;
  }
}

/** What is kept for when the server cannot be reached: this device's storage, sealed as a document's unsent changes are. */
export function offlineCacheFor(storageKey: string): OfflineCache | null {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return null;
  // Loaded when first used, so a visit that never meets a server never loads or opens it.
  const sealer = {
    seal: async (bytes: Uint8Array) => (await import('../storage/localCrypto')).sealLocal(bytes),
    open: async (bytes: Uint8Array) => (await import('../storage/localCrypto')).openLocal(bytes),
  };
  return new OfflineCache(storageKey, new IndexedDbCacheBackend(), sealer);
}

function windowOfflineCache(): OfflineCache | null {
  if (typeof window === 'undefined') return null;
  return offlineCacheFor(window.location.origin);
}

function windowChannel(): SessionChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
  return new BroadcastChannel('redcolumn-server-session') as unknown as SessionChannel;
}

/** Where the view tabs are kept for a reload: this device's storage, under this server's origin. */
const windowViewStore = (): ViewStore | null => (typeof window === 'undefined' ? null : localViewStore(window.location.origin));

/** The server this app is served by. Nothing is asked of it until a view for it appears. */
export const serverWorkspace = new ServerWorkspace(pageFetch, uploadPdf, windowChannel(), windowViewStore(), windowOfflineCache());

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  // For a change of session no window announced: it is asked about again on coming back to this one.
  const comeBack = () => {
    const { phase } = serverWorkspace.getSnapshot();
    if (document.visibilityState === 'visible' && (phase === 'signed-in' || phase === 'signed-out')) void serverWorkspace.check();
  };
  // The network is back: the server is tried at once, not at the next retry.
  window.addEventListener('online', () => {
    if (serverWorkspace.getSnapshot().offline) void serverWorkspace.reconnect();
  });
  window.addEventListener('focus', comeBack);
  document.addEventListener('visibilitychange', comeBack);
}

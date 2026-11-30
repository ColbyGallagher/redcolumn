import {
  createServerClient,
  EXPECTED_USER_HEADER,
  ServerClientError,
  type ProjectRole,
  type ServerClient,
  type ServerSessionsResponse,
  type ServerUser,
} from '../connect/client.ts';
import { defaultFetch, listDocuments, type DocumentSummary, type FetchLike } from './documentsApi.ts';
import { closeView, leaveView, NO_SERVER_VIEWS, recentView, showView, type ServerView, type ServerViewTabs } from './serverViews.ts';
import { localViewStore, mergeViews, parseViews, serializeViews, viewsOfProjects, type ViewStore } from './serverViewsStore.ts';
import { uploadPdf, type UploadAttempt } from './upload.ts';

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
  /** Which try is sending it: a try carries on only while the upload still names it. */
  run: number;
  sent: number;
  busy: boolean;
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
  /** Each project's documents as last read, shown while they are read again. */
  private readonly documents = new Map<string, DocumentSummary[]>();
  private readonly openings = new Map<string, Promise<void>>();
  private readonly finishedInvites = new Set<string>();
  private readonly fetchImpl: FetchLike;
  private readonly upload: typeof uploadPdf;
  private readonly channel: SessionChannel | null;
  private readonly viewStore: ViewStore | null;
  /** Whose kept view tabs wait for their project list, to come back as it is read. */
  private restoring: string | null = null;
  /** Whether view tabs have come back since the app opened: only the first person to sign in has them. */
  private restored = false;
  /** Who has been signed in here since the app opened and has left: their kept view tabs come back if they sign in again. */
  private readonly leftHere = new Set<string>();
  /** Whether a document is in front in the left pane, as the app says. */
  private documentInFront: () => boolean = () => false;

  constructor(
    fetchImpl: FetchLike = defaultFetch,
    upload: typeof uploadPdf = uploadPdf,
    channel: SessionChannel | null = null,
    viewStore: ViewStore | null = null,
  ) {
    this.fetchImpl = fetchImpl;
    this.upload = upload;
    this.channel = channel;
    this.viewStore = viewStore;
    if (channel) channel.onmessage = (event) => this.heard(event.data);
    this.fetch = (input, init) => this.send(input, init, this.userId);
    this.client = createServerClient(this.fetch);
  }

  readonly getSnapshot = (): WorkspaceState => this.state;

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
    const res = await this.fetchImpl(input as string, named === null ? init : naming(init, named));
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
    this.channel?.postMessage({ userId });
  }

  /** Another window has found someone else signed in, or nobody. The server is asked who. */
  private heard(message: unknown): void {
    const userId = (message as { userId?: unknown } | null)?.userId;
    if (userId !== null && typeof userId !== 'string') return;
    this.shared = userId;
    // Nothing of the server's has been asked for or shown here.
    if (this.state.phase === 'unknown') return;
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

  /** Asks the server who is signed in. */
  check(): Promise<void> {
    if (this.checking) return this.checking;
    const epoch = this.epoch;
    if (this.state.phase === 'unknown') this.set({ phase: 'checking' });
    const asked: Promise<void> = this.client
      .me()
      .then(
        (user) => {
          if (epoch !== this.epoch) return;
          if (!user) {
            this.signedOut();
          } else if (this.state.user?.id === user.id) {
            this.set({ user });
            this.announce(user.id);
          } else {
            this.adopt(user);
          }
        },
        () => {
          // No answer changes nothing that is already known.
          if (epoch === this.epoch && this.state.phase === 'checking') this.set({ phase: 'unreachable' });
        },
      )
      .finally(() => {
        if (this.checking === asked) this.checking = null;
      });
    this.checking = asked;
    return asked;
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

  private adopt(user: ServerUser): void {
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
    this.set({ phase: 'signed-in', user, list: null, listing: false, listError: null, signOutFailed: false });
    this.announce(user.id);
    this.share(user.id);
    void this.refresh();
  }

  /** The session has ended. Signing in again as the same person finds the same view tabs. */
  signedOut(): void {
    if (this.state.phase === 'signed-out') return;
    this.suspend();
    this.share(null);
  }

  /** Stops acting for anyone, here only: the others are told once the server has said who it is. */
  private suspend(): void {
    if (this.state.phase === 'signed-out') return;
    this.epoch += 1;
    this.checking = null;
    this.documents.clear();
    this.set({ phase: 'signed-out', user: null, list: null, listing: false, listError: null });
    this.announce(null);
  }

  /**
   * Signs out, closing the view tabs and keeping unfinished uploads for the same person. Open
   * documents hear of it through `onSession` and lock. It ends the session here even when the
   * server cannot be told, which `signOutFailed` then says.
   */
  async signOut(): Promise<void> {
    const was = this.userId;
    let confirmed = false;
    try {
      await this.client.logout();
      confirmed = true;
    } finally {
      // Not when the server answered that the session is someone else's: theirs stays.
      if (this.userId === null || this.userId === was) {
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
      const list = await this.client.listSessions();
      if (!stale()) {
        this.set({ list, listing: false, listError: null });
        this.restoreViews(list);
      }
    } catch (err) {
      if (stale()) return;
      if (err instanceof ServerClientError && err.status === 401) this.signedOut();
      else this.set({ listing: false, listError: err });
    }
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
      if (epoch === this.epoch) this.documents.set(projectId, documents);
      return documents;
    } catch (err) {
      if (epoch === this.epoch && err instanceof ServerClientError && (err.status === 403 || err.status === 404)) {
        // No longer theirs to see. The list says what is.
        this.documents.delete(projectId);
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

  /** Carries on an upload that gave up. */
  resumeUpload(projectId: string): Promise<void> {
    const userId = this.userId;
    const upload = this.state.uploads[projectId];
    return userId !== null && upload && !upload.busy ? this.runUpload(userId, projectId, upload.file, upload.attempt) : Promise.resolve();
  }

  cancelUpload(projectId: string): void {
    this.set({ uploads: without(this.state.uploads, projectId) });
  }

  private async runUpload(userId: string, projectId: string, file: File, attempt: UploadAttempt): Promise<void> {
    const put = (upload: UploadState) => this.set({ uploads: { ...this.state.uploads, [projectId]: upload } });
    const run = ++this.runs;
    /** This try's upload, unless it has been cancelled, replaced or put away. */
    const mine = () => {
      const upload = this.state.uploads[projectId];
      return upload?.run === run ? upload : null;
    };
    put({ file, attempt, run, sent: 0, busy: true, error: null });
    try {
      await this.upload(projectId, file, {
        attempt,
        // Whoever signs in later, nothing more of this goes out under their name.
        fetchImpl: this.fetchAs(userId, () => !!mine()),
        onProgress: (sent) => {
          const upload = mine();
          if (upload) put({ ...upload, sent });
        },
      });
      if (!mine()) return;
      this.set({
        uploads: without(this.state.uploads, projectId),
        uploaded: { ...this.state.uploaded, [projectId]: (this.state.uploaded[projectId] ?? 0) + 1 },
      });
    } catch (err) {
      const upload = mine();
      if (upload) put({ ...upload, busy: false, error: err });
    }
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

function windowChannel(): SessionChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
  return new BroadcastChannel('redcolumn-server-session') as unknown as SessionChannel;
}

/** Where the view tabs are kept for a reload: this device's storage, under this server's origin. */
const windowViewStore = (): ViewStore | null => (typeof window === 'undefined' ? null : localViewStore(window.location.origin));

/** The server this app is served by. Nothing is asked of it until a view for it appears. */
export const serverWorkspace = new ServerWorkspace(defaultFetch, uploadPdf, windowChannel(), windowViewStore());

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  // For a change of session no window announced: it is asked about again on coming back to this one.
  const comeBack = () => {
    const { phase } = serverWorkspace.getSnapshot();
    if (document.visibilityState === 'visible' && (phase === 'signed-in' || phase === 'signed-out')) void serverWorkspace.check();
  };
  window.addEventListener('focus', comeBack);
  document.addEventListener('visibilitychange', comeBack);
}

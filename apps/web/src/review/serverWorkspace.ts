import {
  createServerClient,
  ServerClientError,
  type ProjectRole,
  type ServerClient,
  type ServerSessionsResponse,
  type ServerUser,
} from '../connect/client.ts';
import { defaultFetch, listDocuments, type DocumentSummary, type FetchLike } from './documentsApi.ts';
import { uploadPdf, type UploadAttempt } from './upload.ts';

/*
 * What the app knows about the redcolumn server it is served by: who is signed in and their
 * projects. The sign-in screen and the Projects panel both show it, and either can be gone at any
 * time (a document opens, another side panel comes to the front), so it lives here, together with
 * what must outlast them: uploads under way, documents being opened and the projects shown open.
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
  /** Ids of the projects shown open. */
  expanded: readonly string[];
  /** The upload in each project, by project id. */
  uploads: Readonly<Record<string, UploadState>>;
  /** Counts the uploads finished in each project, on which its documents are read again. */
  uploaded: Readonly<Record<string, number>>;
  /** Tab ids of the documents being opened. */
  opening: readonly string[];
}

const START: WorkspaceState = {
  phase: 'unknown',
  user: null,
  list: null,
  listing: false,
  listError: null,
  refreshes: 0,
  expanded: [],
  uploads: {},
  uploaded: {},
  opening: [],
};

/** Whether a role may add documents. The server refuses everyone else. */
export const mayAddDocuments = (role: ProjectRole | null | undefined): boolean => role === 'project_admin' || role === 'reviewer';

const without = <T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const next = { ...record };
  delete next[key];
  return next;
};

export class ServerWorkspace {
  /** `fetch` for the server's API: an answer of "not signed in" ends the session here. */
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly client: ServerClient;
  private state = START;
  private readonly listeners = new Set<() => void>();
  private readonly signInListeners = new Set<(user: ServerUser) => void>();
  /** Changes when who is signed in does, so an answer to an earlier question is dropped. */
  private epoch = 0;
  private listRequest = 0;
  private checking: Promise<void> | null = null;
  /** Whose uploads and open projects these are, kept through a session that ends. */
  private owner: string | null = null;
  /** Each project's documents as last read, shown while they are read again. */
  private readonly documents = new Map<string, DocumentSummary[]>();
  private readonly openings = new Map<string, Promise<void>>();
  private readonly finishedInvites = new Set<string>();
  private readonly upload: typeof uploadPdf;

  constructor(fetchImpl: FetchLike = defaultFetch, upload: typeof uploadPdf = uploadPdf) {
    this.upload = upload;
    this.fetch = async (input, init) => {
      const epoch = this.epoch;
      const res = await fetchImpl(input as string, init);
      if (res.status === 401 && typeof input === 'string' && input.startsWith('/api/') && epoch === this.epoch) this.signedOut();
      return res;
    };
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

  // ---- The session ----------------------------------------------------------------------------

  /** For a view that has just appeared: finds out who is signed in, or reads their list again. */
  activate(): Promise<void> {
    if (this.state.phase !== 'signed-in') return this.check();
    return this.state.listing ? Promise.resolve() : this.refresh();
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
          if (!user) this.signedOut();
          else if (this.state.user?.id === user.id) this.set({ user });
          else this.signedIn(user);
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
    if (this.state.phase === 'signed-in' && this.state.user?.id === user.id) {
      this.set({ user });
      void this.refresh();
      return;
    }
    this.epoch += 1;
    this.checking = null;
    if (this.owner !== user.id) this.forgetOwn();
    this.owner = user.id;
    this.set({ phase: 'signed-in', user, list: null, listing: false, listError: null });
    for (const listener of [...this.signInListeners]) listener(user);
    void this.refresh();
  }

  /** The session has ended. Signing in again as the same person finds the same projects open. */
  signedOut(): void {
    if (this.state.phase === 'signed-out') return;
    this.epoch += 1;
    this.checking = null;
    this.documents.clear();
    this.set({ phase: 'signed-out', user: null, list: null, listing: false, listError: null });
  }

  async signOut(): Promise<void> {
    try {
      await this.client.logout();
    } finally {
      this.owner = null;
      this.forgetOwn();
      this.signedOut();
    }
  }

  private forgetOwn(): void {
    this.documents.clear();
    this.set({ expanded: [], uploads: {}, uploaded: {} });
  }

  /** Calls `listener` when someone other than `userId` signs in here. */
  onOtherUser(userId: string, listener: () => void): () => void {
    const heard = (user: ServerUser) => {
      if (user.id !== userId) listener();
    };
    this.signInListeners.add(heard);
    return () => void this.signInListeners.delete(heard);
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
      if (!stale()) this.set({ list, listing: false, listError: null });
    } catch (err) {
      if (stale()) return;
      if (err instanceof ServerClientError && err.status === 401) this.signedOut();
      else this.set({ listing: false, listError: err });
    }
  }

  /** The Refresh button: the list, and the documents of every project shown. */
  refreshAll(): Promise<void> {
    if (this.state.phase !== 'signed-in') return this.check();
    this.set({ refreshes: this.state.refreshes + 1 });
    return this.refresh();
  }

  setExpanded(projectId: string, open: boolean): void {
    const others = this.state.expanded.filter((id) => id !== projectId);
    this.set({ expanded: open ? [...others, projectId] : others });
  }

  cachedDocuments(projectId: string): DocumentSummary[] | null {
    return this.documents.get(projectId) ?? null;
  }

  async listDocuments(projectId: string): Promise<DocumentSummary[]> {
    const epoch = this.epoch;
    const documents = await listDocuments(projectId, this.fetch);
    if (epoch === this.epoch) this.documents.set(projectId, documents);
    return documents;
  }

  /** Sends a PDF to a project as a new document. */
  addPdf(projectId: string, file: File): Promise<void> {
    return this.runUpload(projectId, file, {});
  }

  /** Carries on an upload that gave up. */
  resumeUpload(projectId: string): Promise<void> {
    const upload = this.state.uploads[projectId];
    return upload && !upload.busy ? this.runUpload(projectId, upload.file, upload.attempt) : Promise.resolve();
  }

  cancelUpload(projectId: string): void {
    this.set({ uploads: without(this.state.uploads, projectId) });
  }

  private async runUpload(projectId: string, file: File, attempt: UploadAttempt): Promise<void> {
    const put = (upload: UploadState) => this.set({ uploads: { ...this.state.uploads, [projectId]: upload } });
    /** This upload, unless it has been cancelled, replaced or forgotten. */
    const mine = () => {
      const upload = this.state.uploads[projectId];
      return upload?.attempt === attempt ? upload : null;
    };
    put({ file, attempt, sent: 0, busy: true, error: null });
    try {
      await this.upload(projectId, file, {
        attempt,
        fetchImpl: this.fetch,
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
    const done = () => {
      this.openings.delete(fileId);
      this.set({ opening: this.state.opening.filter((id) => id !== fileId) });
    };
    this.set({ opening: [...this.state.opening, fileId] });
    const opening = (async () => open())().finally(done);
    this.openings.set(fileId, opening);
    return opening;
  }
}

/** The server this app is served by. Nothing is asked of it until a view for it appears. */
export const serverWorkspace = new ServerWorkspace();

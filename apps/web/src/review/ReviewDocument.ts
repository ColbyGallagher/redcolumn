import { msg } from '@nb/i18n';
import { markupNote, type MarkupNote } from './markupNote.ts';
import { releaseHoldMessage } from './releaseHold.ts';
import {
  EMPTY_AI_REVIEW,
  EMPTY_ESTIMATING,
  IMPORT_VERSION,
  type AiReviewData,
  type Assembly,
  type Bookmark,
  type ColumnSet,
  type EditRule,
  type Estimating,
  type ImportedExtras,
  type Markup,
  type MarkupStatusDef,
  type PageClip,
  type Place,
  type Point,
  type Portal,
  type Reply,
  type ReplyFacet,
  type ReviewPassSettings,
  type StoredLink,
  type StoredManualStitch,
  type StoredStitchGroup,
  type UndoResult,
  type Viewport,
} from '@nb/markup';
import type { GeoRegion, Scale } from '@nb/measure';
import type { StatusDef, StatusCategory } from '@nb/ops';
import type { PointerMove, PointerPlace, PresenceUser, StatusRules, SyncDocument, SyncFacet, SyncStatus } from '@nb/sync';
import type { SheetInfo } from '@nb/sheets';
import type { AppDocument, FacetName } from './facets.ts';
import type { FetchLike } from './documentsApi.ts';
import { issueTempLabel } from './issueNumbering.ts';
import { closeDisabledReason, type SharedStatuses } from './statusUi.ts';
import type { ProjectRole } from '../connect/client.ts';

/*
 * A server document in the viewer: a `SyncDocument` behind the editing surface the viewer, tools
 * and panels use. The facets a server document does not offer are listed in `missingFacets`, so
 * the app hides what needs them. Their reads answer "nothing", and anything that would change the
 * file throws, so a path the app forgot to hide cannot silently change a copy only here.
 */

const MISSING_FACETS: ReadonlySet<FacetName> = new Set<FacetName>([
  'takeoff',
  'aiReview',
  'portals',
  'links',
  'stitch',
  'geo',
  'import',
  'fileSteps',
  'yjs',
  'setup',
]);

/** Thrown when something asks a server document to do what it does not offer. */
export class MissingFacetError extends Error {
  readonly facet: FacetName;

  constructor(facet: FacetName) {
    super(msg('That is not available for documents on a server yet.'));
    this.name = 'MissingFacetError';
    this.facet = facet;
  }
}

/** Markup fields that are separate records on a server, which this version does not write yet. */
const UNSYNCED_FIELDS = ['raisedRev'] as const;

/** The colours the project's statuses are shown in: by what they mean, with the usual open ones told apart. */
const CATEGORY_COLOURS: Readonly<Record<StatusCategory, string>> = { open: '#d97706', closed: '#16a34a', void: '#6b7280' };
const STATUS_COLOURS: Readonly<Record<string, string>> = { actioned: '#7c3aed', answered: '#0891b2' };

/** The project's statuses as the status controls list them, with "None" for a markup that has no issue. */
const statusChoices = (statuses: readonly StatusDef[]): MarkupStatusDef[] => [
  { id: 'none', name: 'None', color: '#9aa1a9' },
  ...statuses.map((s) => ({
    id: s.id,
    name: s.name,
    color: (Object.hasOwn(STATUS_COLOURS, s.id) ? STATUS_COLOURS[s.id] : undefined) ?? CATEGORY_COLOURS[s.category],
  })),
];

const NO_ASSEMBLIES: Assembly[] = [];
const NO_PORTALS: Portal[] = [];
const NO_LINKS: StoredLink[] = [];
const NO_MARK_IDS: string[] = [];
const NO_BOOKMARKS: Bookmark[] = [];
const NO_PLACES: Place[] = [];
const NO_STITCH: StoredStitchGroup[] = [];
const NO_MANUAL_STITCH: StoredManualStitch = { lines: [], regions: {} };
const NO_GEO: GeoRegion[] = [];
const NO_PAGES_GEO: Record<number, GeoRegion[]> = {};
const NO_PAGE_NUMBERS: number[] = [];
const NO_IMPORTED: Record<number, number[]> = {};
const NO_REVIEW_PASS: ReviewPassSettings = { enabled: false };

/** The part of the sync transport the document shows and drives. */
export interface ReviewTransport {
  readonly connectionId: string | null;
  setPage(pageIndex: number): void;
  retryNow(): void;
  onPresence(listener: (users: PresenceUser[]) => void): () => void;
  onAccess(listener: (role: string, rules?: StatusRules) => void): () => void;
  onSessionEnded(listener: () => void): () => void;
  /** Live cursors, where the transport and the server have them. */
  setPointer?(at: PointerPlace | null): boolean;
  readonly pointersSupported?: boolean;
  onPointers?(listener: (moves: PointerMove[]) => void): () => void;
}

export interface ReviewDocumentInfo {
  projectId: string;
  projectName: string;
  documentId: string;
  documentTitle: string;
  documentNumber: string;
  revisionLabel: string;
  /** Which revision is open, so that a pointer on another one is not shown on this one. */
  revisionId?: string;
  userId: string;
  userName: string;
  role: ProjectRole;
  /** The project's status set. */
  statuses: readonly StatusDef[];
  rules: StatusRules;
}

const isRole = (role: string): role is ProjectRole => role === 'project_admin' || role === 'reviewer' || role === 'viewer';

export class ReviewDocument implements AppDocument, SyncFacet, SharedStatuses, ReplyFacet {
  readonly missingFacets = MISSING_FACETS;
  readonly info: ReviewDocumentInfo;
  readonly sync: SyncStatus;
  private readonly inner: SyncDocument;
  private readonly transport: ReviewTransport;
  /** Names by user id, for markup authors. */
  private readonly names: Map<string, string>;
  private readonly cleanups: (() => void | Promise<void>)[] = [];
  private readonly statusListeners = new Set<() => void>();
  private readonly accessDocListeners = new Set<() => void>();
  private _role: ProjectRole;
  private _rules: StatusRules;
  private readonly statusDefs: MarkupStatusDef[];
  private columnCache: { from: ColumnSet; value: ColumnSet } | null = null;
  private forcedReadOnly = false;
  private _others: PresenceUser[] = [];
  private _problem: string | null = null;
  private _sessionEnded = false;
  private _closing = false;
  private _statusVersion = 0;
  private _accessVersion = 0;
  /** Whether unsent and refused changes are saved on this device, and so outlast this document. */
  keptOnDevice = false;
  /** Whether its server has been signed out of on purpose since it was opened. */
  signedOutSinceOpened: () => boolean = () => false;
  /** `fetch` on the server this document came from, for what is asked about it after it has opened. */
  serverFetch?: FetchLike;
  /** When this device saved the copy of the revision it was opened from, when the server could not be reached to read it. */
  openedFromCopySavedAt: number | null = null;

  constructor(inner: SyncDocument, transport: ReviewTransport, info: ReviewDocumentInfo, names: Map<string, string>) {
    this.inner = inner;
    this.transport = transport;
    this.info = info;
    this.names = names;
    this.sync = inner.sync;
    this._role = info.role;
    this._rules = info.rules;
    this.statusDefs = statusChoices(info.statuses);
    this.applyRole();
    this.cleanups.push(
      inner.sync.subscribe(() => this.statusChanged()),
      transport.onPresence((users) => {
        for (const user of users) this.names.set(user.userId, user.name);
        this._others = users.filter((u) => u.connectionId !== transport.connectionId);
        this.statusChanged();
      }),
      transport.onAccess((role, rules) => {
        if (!isRole(role)) return;
        const next = rules ?? this._rules;
        if (role === this._role && JSON.stringify(next) === JSON.stringify(this._rules)) return;
        this._role = role;
        this._rules = next;
        this._accessVersion += 1;
        this.applyRole();
        this.statusChanged();
        for (const listener of [...this.accessDocListeners]) listener();
      }),
      transport.onSessionEnded(() => this.endSession()),
    );
  }

  // ---- What the status bar shows ----------------------------------------------------------

  get role(): ProjectRole {
    return this._role;
  }

  /** Other people with the document open (another window of one's own included). */
  get others(): readonly PresenceUser[] {
    return this._others;
  }

  /** Something the user tried that did not happen, until dismissed. */
  get problem(): string | null {
    return this._problem;
  }

  get sessionEnded(): boolean {
    return this._sessionEnded;
  }

  /** Whether the document is being closed, or has been. */
  get closing(): boolean {
    return this._closing;
  }

  /** Changes whenever anything the status bar shows does. */
  get statusVersion(): number {
    return this._statusVersion;
  }

  subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  dismissProblem(): void {
    if (this._problem === null) return;
    this._problem = null;
    this.statusChanged();
  }

  report(problem: string): void {
    if (this._problem === problem) return;
    this._problem = problem;
    this.statusChanged();
  }

  setViewedPage(pageIndex: number): void {
    this.transport.setPage(pageIndex);
  }

  retryNow(): void {
    this.transport.retryNow();
  }

  /** Says where this user's pointer is on the drawing, or with `null` that there is none to show. */
  sendPointer(at: PointerPlace | null): boolean {
    return this.transport.setPointer?.(at) ?? false;
  }

  /** Whether the server on the current connection passes pointers on. */
  get pointersSupported(): boolean {
    return this.transport.pointersSupported ?? false;
  }

  onPointers(listener: (moves: PointerMove[]) => void): () => void {
    return this.transport.onPointers?.(listener) ?? (() => undefined);
  }

  /**
   * Stops syncing and editing, as when the session ends: what is unsent stays as it is. Whoever
   * uses the window now may not be the person it was opened by, so nothing more is added as theirs.
   */
  endSession(): void {
    if (this._sessionEnded) return;
    this._sessionEnded = true;
    this.applyRole();
    this.statusChanged();
    void this.inner.disconnect();
  }

  /** Carries on after {@link endSession}. Only for when the person it was opened by is signed in again. */
  resumeSession(): Promise<void> {
    if (!this._sessionEnded || this._closing) return Promise.resolve();
    this._sessionEnded = false;
    this.applyRole();
    this.statusChanged();
    return this.inner.connect();
  }

  /** Whether there are changes, not sent or refused, that are not saved on this device. */
  get holdsOnlyCopy(): boolean {
    return (!this.keptOnDevice || this.sync.saveFailed) && this.hasUnsettled;
  }

  private get hasUnsettled(): boolean {
    return this.inner.sync.pendingCount > 0 || this.inner.sync.inbox.length > 0;
  }

  /** Whether closing now would lose changes: ones not sent, or refused, that are not saved on this device. */
  async wouldLoseChanges(): Promise<boolean> {
    if (!this.hasUnsettled) return false;
    if (!this.keptOnDevice) return true;
    try {
      await this.inner.whenPersisted();
      return false;
    } catch {
      return true;
    }
  }

  /** Runs `cleanup` when the document is closed. */
  onDestroy(cleanup: () => void | Promise<void>): void {
    this.cleanups.push(cleanup);
  }

  private statusChanged(): void {
    this._statusVersion += 1;
    for (const listener of [...this.statusListeners]) listener();
  }

  private applyRole(): void {
    this.inner.setReadOnly(this.forcedReadOnly || this._sessionEnded || this._role === 'viewer');
    // A hint for the tools: the server decides. Admins (and reviewers when Process allows) may change anyone's markups.
    const mayEditAny = this._rules.editAny ?? this._role === 'project_admin';
    this.inner.setEditRule(mayEditAny ? null : this.ownRule);
    this.inner.setReleased(this._rules.released ?? null);
    this.inner.setTickCloses(!!this._rules.tickCloses);
  }

  private readonly ownRule: EditRule = (m) => {
    const id = (m as Partial<Markup>).id;
    const records = this.inner.viewState().markups;
    return !id || !Object.hasOwn(records, id) || records[id]!.owner.userId === this.info.userId;
  };

  private refuse(facet: FacetName): never {
    throw new MissingFacetError(facet);
  }

  private setupRefused(): void {
    this.report(msg('Scales, page labels and custom columns are not shared on a server yet, so they cannot be changed here.'));
  }

  // ---- Core -------------------------------------------------------------------------------

  get key(): string {
    return this.inner.key;
  }

  get readOnly(): boolean {
    return this.inner.readOnly;
  }

  get editCount(): number {
    return this.inner.editCount + this._accessVersion;
  }

  /** Operation ids currently queued in this document awaiting server confirmation. */
  pendingOpIds(): readonly string[] {
    return this.inner.pendingOperations().map((o) => o.opId);
  }

  setReadOnly(readOnly: boolean): void {
    this.forcedReadOnly = readOnly;
    this.applyRole();
  }

  setEditRule(_rule: EditRule | null): void {
    // The rule follows the project role.
  }

  mayEdit(m: Pick<Markup, 'author'>): boolean {
    return this.inner.mayEdit(m);
  }

  subscribe(listener: () => void): () => void {
    const offInner = this.inner.subscribe(listener);
    this.accessDocListeners.add(listener);
    return () => {
      offInner();
      this.accessDocListeners.delete(listener);
    };
  }

  all(): Markup[] {
    return this.inner.all();
  }

  forPage(pageIndex: number): Markup[] {
    return this.inner.forPage(pageIndex);
  }

  /** The markups shown at a position carried from an earlier revision that nobody has confirmed. */
  suggestedPlacements(): ReadonlySet<string> {
    return this.inner.suggestedPlacements();
  }

  /** The markups whose position on this revision is suggested or was not found. */
  unconfirmedPlacements(): ReadonlySet<string> {
    return this.inner.unconfirmedPlacements();
  }

  get(id: string): Markup | undefined {
    return this.inner.get(id);
  }

  /** What hovering over a markup says of it: {@link markupNote}. */
  hoverNote(id: string): MarkupNote | null {
    const m = this.get(id);
    const records = this.inner.viewState().markups;
    const ownerUserId = Object.hasOwn(records, id) ? records[id]!.owner.userId : undefined;
    return m ? markupNote({ ownerUserId, userId: this.info.userId, author: m.author, mayEdit: this.mayEdit(m) }) : null;
  }

  add(markup: Markup): void {
    // Adding a markup that is already here replaces it, and its issue stays as it is.
    if (!this.inner.get(markup.id)) {
      if (markup.replies?.length) this.report(msg('Replies are not copied with a markup on a server, so the copy has none.'));
      // A status or tick is the issue's: a new or copied markup has no issue yet.
      else if (markup.checked || (markup.status && markup.status !== 'none')) {
        this.report(msg('A new markup starts without a status or a tick.'));
      }
    }
    this.inner.add(markup);
  }

  update(id: string, patch: Partial<Omit<Markup, 'id'>>): void {
    const current = this.inner.get(id);
    if (!current) return;
    const rest: Record<string, unknown> = { ...patch };
    for (const key of UNSYNCED_FIELDS) {
      if (!(key in rest)) continue;
      if (JSON.stringify(rest[key]) !== JSON.stringify(current[key])) this.report(msg('That is not saved for documents on a server yet.'));
      delete rest[key];
    }
    // The history comes from the server's status events.
    delete rest.statusHistory;
    if ('status' in rest && rest.status !== current.status && !this.mayChooseStatus([id], rest.status as string)) {
      this.report(msg('You may not set that status here.'));
      delete rest.status;
    }
    if ('checked' in rest && (!!rest.checked !== !!current.checked || !!rest.checked !== this.isTicked(id)) && !this.mayTick([id])) {
      this.report(msg('You may not check markups here.'));
      delete rest.checked;
    }
    const replies = rest.replies as readonly Reply[] | undefined;
    delete rest.replies;
    if (this.inner.releaseHold(id) === 'edit' && Object.keys(rest).some((key) => key !== 'status' && key !== 'checked')) this.report(releaseHoldMessage('edit'));
    if (Object.keys(rest).length) this.inner.update(id, rest as Partial<Omit<Markup, 'id'>>);
    if (replies) this.applyReplies(id, replies);
  }

  /**
   * A whole list of replies, as a caller that rewrites them (the spelling check, an import) gives
   * it, made one reply at a time: a reply that is not there is added, and one whose text differs is
   * changed where this person may change it. A reply missing from the list is kept, as the list may
   * be out of date, and one in the list that was deleted meanwhile stays deleted.
   */
  private applyReplies(markupId: string, replies: readonly Reply[]): void {
    const now = new Map((this.inner.get(markupId)?.replies ?? []).map((r) => [r.id, r]));
    let refused = false;
    for (const reply of replies) {
      const was = now.get(reply.id);
      // A reply that is gone from the markup but still a record (someone deleted it meanwhile) is not made again.
      if (!was) {
        if (!this.inner.hasReply(reply.id)) this.inner.addReply(markupId, reply);
      } else if (was.text !== reply.text) {
        if (this.inner.mayChangeReply(markupId, reply.id)) this.inner.editReply(markupId, reply.id, reply.text);
        else refused = true;
      }
    }
    if (refused) this.report(msg('You may change only your own replies here.'));
  }

  // ---- Replies: separate records on a server, so changing one never rewrites the others. -----

  /**
   * Whether this person may reply here, as the register decides it. The server says a role or a
   * locked or closed session takes no writing by refusing status changes; who may change other
   * people's comments plays no part.
   */
  mayReply(): boolean {
    return !this.readOnly && this._rules.changeStatus;
  }

  addReply(markupId: string, reply: Reply): void {
    this.inner.addReply(markupId, reply);
  }

  editReply(markupId: string, replyId: string, text: string): void {
    this.inner.editReply(markupId, replyId, text);
  }

  deleteReply(markupId: string, replyId: string): void {
    if (this.inner.releaseHold(replyId)) this.report(releaseHoldMessage('delete'));
    this.inner.deleteReply(markupId, replyId);
  }

  mayDeleteReply(markupId: string, replyId: string): boolean {
    return this.inner.mayDeleteReply(markupId, replyId);
  }

  releaseHold(id: string): 'edit' | 'delete' | null {
    return this.inner.releaseHold(id);
  }

  mayRemove(id: string): boolean {
    return this.inner.mayRemove(id);
  }

  mayChangeReply(markupId: string, replyId: string): boolean {
    return this.inner.mayChangeReply(markupId, replyId);
  }

  // ---- Statuses and ticks: hints for the interface. The server decides. --------------------

  mayChooseStatus(markupIds: readonly string[], statusId: string): boolean {
    if (this.readOnly || !this._rules.changeStatus) return false;
    // An issue cannot go back to having no status.
    if (statusId === 'none') return markupIds.every((id) => !this.inner.issueFor(id));
    const def = this.info.statuses.find((s) => s.id === statusId);
    if (!def) return false;
    if (def.category !== 'closed' || this._rules.close === 'any') return true;
    // A markup with no issue yet would get one raised by its author.
    return markupIds.every(
      (id) =>
        this.inner.get(id)?.status === statusId ||
        (this._rules.close === 'own' && this.inner.raiserOf(id)?.userId === this.info.userId),
    );
  }

  statusDisabledReason(markupIds: readonly string[], statusId: string): string | null {
    if (this.mayChooseStatus(markupIds, statusId)) return null;
    if (this.readOnly || !this._rules.changeStatus) {
      return this._role === 'viewer' ? msg('Viewers cannot change statuses or close comments.') : null;
    }
    const def = this.info.statuses.find((s) => s.id === statusId);
    if (!def || def.category !== 'closed') return null;
    return closeDisabledReason(this._rules);
  }

  raisedBy(markupId: string): string | null {
    const issue = this.inner.issueFor(markupId);
    return issue ? (this.names.get(issue.raisedBy.userId) ?? msg('Unknown user')) : null;
  }

  editedBy(markupId: string): { name: string; at: number } | null {
    const records = this.inner.viewState().markups;
    const rec = Object.hasOwn(records, markupId) ? records[markupId] : undefined;
    if (!rec?.wordingModifiedBy || rec.wordingModifiedBy === rec.owner.userId) return null;
    return {
      name: this.names.get(rec.wordingModifiedBy) ?? msg('Unknown user'),
      at: rec.wordingModifiedAt ?? rec.modifiedAt,
    };
  }

  mayTick(markupIds: readonly string[] = []): boolean {
    if (this.readOnly || !this._rules.tick) return false;
    if (!this._rules.tickCloses || this._rules.close === 'any') return true;
    // A tick also closes here, so it takes the closing rules. Taking one off closes nothing.
    return markupIds.every((id) => this.inner.isTicked(id) || (this._rules.close === 'own' && this.inner.raiserOf(id)?.userId === this.info.userId));
  }

  tickDisabledReason(markupIds: readonly string[]): string | null {
    return !this.readOnly && this._rules.tick && !this.mayTick(markupIds) ? closeDisabledReason(this._rules) : null;
  }

  isTicked(markupId: string): boolean {
    return this.inner.isTicked(markupId);
  }

  temporaryId(markupId: string): string | null {
    const issue = this.inner.issueFor(markupId);
    if (!issue || issue.number !== null) return null;
    return issueTempLabel(issue.id);
  }

  remove(ids: Iterable<string>): void {
    const list = [...ids];
    this.inner.remove(list);
    // Said only for what stayed: a carried position is taken off the revision all the same.
    if (list.some((id) => this.inner.releaseHold(id) && this.inner.get(id))) this.report(releaseHoldMessage('delete'));
  }

  batch(fn: () => void): void {
    this.inner.batch(fn);
  }

  setField(ids: Iterable<string>, columnId: string, value: string): void {
    this.inner.setField(ids, columnId, value);
  }

  setPageCount(count: number): void {
    this.inner.setPageCount(count);
  }

  checkpoint(): void {
    this.inner.checkpoint();
  }

  async undo(): Promise<UndoResult> {
    return this.explainHistory(await this.inner.undo());
  }

  async redo(): Promise<UndoResult> {
    return this.explainHistory(await this.inner.redo());
  }

  /** An undo that did not happen is always said, never skipped silently. */
  private explainHistory(result: UndoResult): UndoResult {
    if (!result.ok && result.reason === 'changed') this.report(msg('Nothing was undone: it has been changed since.'));
    else if (!result.ok && result.reason === 'forbidden') this.report(msg('You cannot undo that change here.'));
    else if (!result.ok && result.reason === 'offline') this.report(msg('Undo needs a connection to the server.'));
    else if (!result.ok && result.reason === 'permanent') {
      this.report(msg('A status change cannot be undone. Set the status again to change it. Undo again to undo what you did before it.'));
    }
    return result;
  }

  undoHistory(): { label: string; at: number }[] {
    return this.inner.undoHistory();
  }

  async undoSteps(steps: number): Promise<void> {
    for (let i = 0; i < steps; i++) {
      const result = await this.undo();
      // A status change stays, and the steps before it are still undone.
      if (!result.ok && result.reason !== 'permanent') break;
    }
  }

  async destroy(): Promise<void> {
    this._closing = true;
    const cleanups = this.cleanups.splice(0);
    this.statusListeners.clear();
    await this.inner.disconnect();
    await this.inner.destroy();
    for (const cleanup of cleanups) await cleanup();
  }

  // ---- Document setup: read from the file; changes are not shared yet ------------------------

  scaleFor(pageIndex: number): Scale {
    return this.inner.scaleFor(pageIndex);
  }

  scaleAt(pageIndex: number, p: Point): Scale {
    return this.inner.scaleAt(pageIndex, p);
  }

  scaleOf(m: Pick<Markup, 'points' | 'pageIndex'>): Scale {
    return this.inner.scaleOf(m);
  }

  hasScale(pageIndex: number): boolean {
    return this.inner.hasScale(pageIndex);
  }

  isScaledAt(pageIndex: number, p: Point): boolean {
    return this.inner.isScaledAt(pageIndex, p);
  }

  allScales(): Readonly<Record<number, Scale>> {
    return this.inner.allScales();
  }

  setScale(_pageIndexes: Iterable<number>, _scale: Scale): void {
    this.setupRefused();
  }

  setScales(_entries: Iterable<readonly [number, Scale]>): void {
    this.setupRefused();
  }

  elevationDatum(pageIndex: number) {
    return this.inner.elevationDatum(pageIndex);
  }

  allElevationDatums() {
    return this.inner.allElevationDatums();
  }

  setElevationDatum(): void {
    this.setupRefused();
  }

  allViewports(): Viewport[] {
    return this.inner.allViewports();
  }

  setViewport(_v: Viewport): void {
    this.setupRefused();
  }

  removeViewport(_id: string): void {
    this.setupRefused();
  }

  allSheets(): Readonly<Record<number, SheetInfo>> {
    return this.inner.allSheets();
  }

  /** Sheet numbers and titles read from the file come out the same for everyone, so they are kept. */
  setDetectedSheets(entries: Iterable<[pageIndex: number, info: SheetInfo]>): void {
    this.inner.setDetectedSheets(entries);
  }

  editSheet(_pageIndex: number, _patch: Partial<Pick<SheetInfo, 'number' | 'title'>>): void {
    this.setupRefused();
  }

  /** The columns as read from the file, with the project's statuses. The same object until they change. */
  columnSet(): ColumnSet {
    const from = this.inner.columnSet();
    if (this.columnCache?.from !== from) this.columnCache = { from, value: { columns: from.columns, statuses: this.statusDefs } };
    return this.columnCache.value;
  }

  hasColumnSet(): boolean {
    return this.inner.hasColumnSet();
  }

  setColumnSet(_set: ColumnSet): void {
    this.setupRefused();
  }

  // ---- Takeoff ----------------------------------------------------------------------------

  assemblies(): Assembly[] {
    return NO_ASSEMBLIES;
  }

  setAssemblies(_list: readonly Assembly[]): void {
    this.refuse('takeoff');
  }

  resolvedAssemblies(): Assembly[] {
    return NO_ASSEMBLIES;
  }

  estimating(): Estimating {
    return EMPTY_ESTIMATING;
  }

  setEstimating(_patch: Partial<Estimating>): void {
    this.refuse('takeoff');
  }

  // ---- AI review --------------------------------------------------------------------------

  aiReview(): AiReviewData {
    return EMPTY_AI_REVIEW;
  }

  aiReviewForSave(): AiReviewData {
    return EMPTY_AI_REVIEW;
  }

  changeAiReview(): void {
    this.refuse('aiReview');
  }

  reviewPass(): ReviewPassSettings {
    return NO_REVIEW_PASS;
  }

  setReviewPass(): void {
    this.refuse('aiReview');
  }

  // ---- Portals ----------------------------------------------------------------------------

  portals(): Portal[] {
    return NO_PORTALS;
  }

  setPortal(_portal: Portal): { copied: number; adopted: number; unlinked: number } {
    return this.refuse('portals');
  }

  removePortal(_id: string): void {
    this.refuse('portals');
  }

  breakPortalLinks(_ids: Iterable<string>): void {
    this.refuse('portals');
  }

  // ---- Links, bookmarks and drawing standards. "Detected" reads true so nothing looks again. --

  allLinks(): StoredLink[] {
    return NO_LINKS;
  }

  linksDetected(): boolean {
    return true;
  }

  marksSearched(): string[] {
    return NO_MARK_IDS;
  }

  setDetectedLinks(): void {
    this.refuse('links');
  }

  setMarkLinks(): void {
    this.refuse('links');
  }

  setLinkStatus(): void {
    this.refuse('links');
  }

  proposeLinks(): string[] {
    return this.refuse('links');
  }

  bookmarks(): Bookmark[] {
    return NO_BOOKMARKS;
  }

  places(): Place[] {
    return NO_PLACES;
  }

  setBookmarks(): void {
    this.refuse('links');
  }

  setPlaces(): void {
    this.refuse('links');
  }

  outlineImported(): boolean {
    return true;
  }

  importOutline(): void {
    this.refuse('links');
  }

  setDrawingStandard(): void {
    this.refuse('links');
  }

  declinedStandards(): string[] {
    return NO_MARK_IDS;
  }

  declineStandard(): void {
    this.refuse('links');
  }

  drawingStandard(): { id: string; hash: string } | null {
    return null;
  }

  // ---- Stitching and maps -----------------------------------------------------------------

  stitchGroups(): StoredStitchGroup[] {
    return NO_STITCH;
  }

  stitchDetected(): boolean {
    return true;
  }

  setStitch(): void {
    this.refuse('stitch');
  }

  manualStitch(): StoredManualStitch {
    return NO_MANUAL_STITCH;
  }

  setManualStitch(): void {
    this.refuse('stitch');
  }

  allGeoRegions(): GeoRegion[] {
    return NO_GEO;
  }

  geoChecked(): boolean {
    return true;
  }

  setGeoRegions(): void {
    this.refuse('geo');
  }

  geoEditedPages(): number[] {
    return NO_PAGE_NUMBERS;
  }

  editedGeo(): Record<number, GeoRegion[]> {
    return NO_PAGES_GEO;
  }

  setPageGeo(): void {
    this.refuse('geo');
  }

  setPagesGeo(): void {
    this.refuse('geo');
  }

  // ---- Importing the PDF's own annotations. The file's annotations stay as the page shows them. --

  annotationsImported(): boolean {
    return true;
  }

  importVersion(): number {
    return IMPORT_VERSION;
  }

  refreshImported(): void {
    this.refuse('import');
  }

  imageMarkupsChecked(): boolean {
    return true;
  }

  setImageMarkupsChecked(): void {
    this.refuse('import');
  }

  restoreImageMarkups(): void {
    this.refuse('import');
  }

  importedAnnotations(): Record<number, number[]> {
    return NO_IMPORTED;
  }

  importedSpaces(): Record<number, number[]> {
    return NO_IMPORTED;
  }

  importAnnotations(_markups: readonly Markup[], _links: unknown, _imported: Record<number, number[]>, _extras?: ImportedExtras): void {
    this.refuse('import');
  }

  // ---- Changes to the file ------------------------------------------------------------------

  remapPages(): void {
    this.refuse('fileSteps');
  }

  copyPages(): PageClip[] {
    return this.refuse('fileSteps');
  }

  pastePages(): void {
    this.refuse('fileSteps');
  }

  transformPages(): void {
    this.refuse('fileSteps');
  }

  forgetImported(): void {
    this.refuse('fileSteps');
  }

  removeFlattened(): void {
    this.refuse('fileSteps');
  }

  resetMarkups(): void {
    this.refuse('fileSteps');
  }

  fileStep(): void {
    this.refuse('fileSteps');
  }
}

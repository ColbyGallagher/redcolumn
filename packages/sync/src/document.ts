import type { ColumnSet, EditorContext, EditRule, Markup, MarkupDocument, Point, Reply, UndoResult, Viewport } from '@nb/markup';
import { DEFAULT_STATUSES } from '@nb/markup/columns';
import { planAdd, planRemove, planUpdate, type AddPlan } from '@nb/markup/editing';
import { scaleOfMarkup, viewportAt } from '@nb/markup/viewports';
import { DEFAULT_SCALE, inPreferredLengthUnit, scalesInPreferredLengthUnit, withScalesInPreferredLengthUnit, type ElevationDatum, type Scale } from '@nb/measure';
import {
  applyBatch,
  applyOp,
  columnGroupKey,
  emptyState,
  own,
  PROTOCOL_VERSION,
  raisedBy,
  SUPPORTED_PROTOCOL,
  versionOf,
  type Actor as OpsActor,
  type ApplyContext,
  type Issue,
  type Operation,
  type OpsState,
  type Placement,
  type ProtocolRange,
  type StatusDef,
  type VersionedRecord,
} from '@nb/ops';
import { SOURCE_RANK, type SheetInfo } from '@nb/sheets';
import { englishChangeLabel, type ChangeLabeller, type ChangeSummary } from './labels.ts';
import { planEnsureIssue } from './issuePlan.ts';
import { defaultSyncPersistence, type SyncPersistence } from './persistence.ts';
import { diffMarkup, issuesByMarkup, projectMarkups, splitMarkup } from './project.ts';
import { baseForGroup, buildRetryOps, groupPendingUnits, nameVersions, rebasePending, splitIntoBatches } from './rebase.ts';
import type {
  ConnectionState,
  ForwardCheck,
  HistoryRefusal,
  InboxEntry,
  PersistedHistoryRequest,
  PersistedSetup,
  PersistedSyncState,
  RecordVersions,
  ServerEvent,
  ServerMessage,
  ServerRejection,
  SyncFacet,
  SyncStatus,
  SyncTransport,
  TransportState,
  UndoGroupCheck,
  UndoOpSpec,
  UndoStep,
} from './types.ts';
import type { ReleasedItems } from './wsProtocol.ts';
import { opKind, planRollback, recordIn, recordKey, remainingStep, repointChecks } from './undo.ts';

const DEFAULT_COLUMN_SET: ColumnSet = { columns: [], statuses: DEFAULT_STATUSES };

/** Whether an operation, or an undo step, belongs to the project's stream: those on issues, their statuses and responses. */
const isProjectOp = (type: string): boolean => type.startsWith('issue.') || type.startsWith('response.') || type === 'status.transition';

/** The same operations or undo steps, in the same order within each stream, the document's first. */
const documentFirst = <T extends { type: string }>(items: readonly T[]): T[] => [
  ...items.filter((item) => !isProjectOp(item.type)),
  ...items.filter((item) => isProjectOp(item.type)),
];

/** The fields a person changes by moving or reshaping a markup, which confirms a position carried to a newer revision. */
const PLACING_KEYS: readonly string[] = ['points', 'holes', 'rotation', 'bulges', 'holeBulges', 'arcAngles'];

let fallbackIdCounter = 0;
function defaultNewId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (typeof g.crypto?.randomUUID === 'function') return g.crypto.randomUUID();
  return `op_${Date.now().toString(36)}_${(++fallbackIdCounter).toString(36)}`;
}

/** What a unit of operations did, to word it. */
function summarizeOps(ops: readonly Operation[]): ChangeSummary {
  const types = new Set(ops.map((o) => o.type));
  const count = (type: Operation['type']) => ops.filter((o) => o.type === type).length;
  if (types.has('response.create') || types.has('response.patch') || types.has('response.delete')) return { kind: 'reply' };
  if (types.has('markup.create')) return { kind: 'add', count: count('markup.create') };
  if (types.has('markup.delete')) return { kind: 'delete', count: count('markup.delete') };
  if (types.has('markup.restore')) return { kind: 'restore', count: count('markup.restore') };
  if (types.has('placement.delete') && !types.has('placement.create')) return { kind: 'delete', count: count('placement.delete') };
  if (types.has('placement.patch') && !types.has('markup.patch')) return { kind: 'move', count: count('placement.patch') };
  if (types.has('markup.patch')) return { kind: 'edit', count: count('markup.patch') };
  if (types.has('issue.patch')) return { kind: 'check' };
  if (types.has('status.transition') || types.has('issue.create') || types.has('issue.link')) return { kind: 'setStatus' };
  return { kind: 'other' };
}

/**
 * Applies `ops` as consecutive units (single ops or batches), the way the server receives them.
 * Stops at the first refused unit.
 */
function applyUnits(
  state: OpsState,
  ops: readonly Operation[],
  ctx: ApplyContext,
): { ok: true; state: OpsState } | { ok: false; rejection: ServerRejection } {
  let next = state;
  for (const unit of groupPendingUnits(ops)) {
    const res = unit.length === 1 && unit[0]!.batchId === undefined
      ? applyOp(next, unit[0]!, ctx)
      : applyBatch(next, unit, ctx);
    if (!res.ok) return { ok: false, rejection: res.rejection };
    next = res.state;
  }
  return { ok: true, state: next };
}

interface DeferredUndo {
  opIds: Set<string>;
  kind: 'undo' | 'redo';
  step: UndoStep;
  emittedOps: Operation[];
  /** The versions of the records it changes, as they were when it was asked for, by `recordKey`. */
  before: Record<string, RecordVersions>;
  /** Its ops handed to the transport. The server may commit them, so each stays queued until answered. */
  sentOpIds: Set<string>;
  /** Operations of the edit being reversed that were refused after the request was made. */
  refusedSourceOpIds: Set<string>;
  /** Why the request failed, if it has. It settles once every op that was sent has been answered. */
  refusal: HistoryRefusal | null;
  /** `historyEpoch` when the request started; a new edit since then means no redo step is pushed. */
  epoch: number;
  resolve: (result: UndoResult) => void;
}

interface PendingBatchDraft {
  ops: Operation[];
  checks: UndoGroupCheck[];
  inverse: UndoOpSpec[];
  forward: UndoOpSpec[];
  forwardChecks: ForwardCheck[];
  addedMarkups: string[];
  label: string | null;
  /** The operations that set a status. Undo keeps what they did, and says so. */
  statusOpIds: string[];
  /** The operations that changed replies. Undo keeps what they did, and says so. */
  replyOpIds: string[];
}

export interface SyncDocumentOptions {
  /** Stable cache/persistence key. Defaults to `${streamId}:${revisionId}`. */
  key?: string;
  /** Document stream identifier: markups and their placements are written to it. */
  streamId: string;
  /** The stream of the document's project: issues and their status changes are written to it. */
  projectStreamId: string;
  /** Visibility scope (review or standalone session). */
  scopeId: string;
  /** Immutable revision identifier viewed by this document. */
  revisionId: string;
  /** Ordered page IDs for this revision (`pages[pageIndex] === pageId`). */
  pages: readonly string[];
  /** Signed-in actor for optimistic apply and UI hints. */
  actor: OpsActor;
  /** Actor's lane id. Defaults to `'lane-1'`. */
  laneId?: string;
  /** Editor context (display name and app hooks). */
  context?: EditorContext<SyncDocument>;
  /** Optional transport to attach (call `connect()` to start syncing). */
  transport?: SyncTransport;
  /** Persistence adapter, or `false` for non-persisted memory-only mode. */
  persistence?: SyncPersistence | false;
  /** Optional client-side UI hint restricting which markups this user may edit. */
  editRule?: EditRule | null;
  /** Initial read-only state. */
  readOnly?: boolean;
  /** Resolves an `@nb/ops` actor to a display name on projected `Markup.author`. */
  resolveAuthor?: (actor: OpsActor) => string;
  /** Initial document setup (scales, viewports, sheets, columns). */
  setup?: Partial<PersistedSetup>;
  /** Project status definitions for status transitions. */
  statuses?: readonly StatusDef[];
  /** Protocol range offered during handshake. Defaults to `SUPPORTED_PROTOCOL`. */
  protocol?: ProtocolRange;
  /** Client clock (ms since epoch). Defaults to `Date.now`. */
  clock?: () => number;
  /** Unique id generator for opIds, placementIds, batchIds. Defaults to `crypto.randomUUID`. */
  newId?: () => string;
  /** Words undo steps and refused changes, so the app can translate them. Defaults to English. */
  changeLabel?: ChangeLabeller;
}

/**
 * Synced implementation of {@link MarkupDocument} without Yjs.
 *
 * Maintains confirmed server state, an optimistic pending queue applied with `@nb/ops` reducers,
 * a rejected inbox for conflicts/refusals, and a version-checked undo/redo stack. Views one
 * immutable revision and maps `pageIndex` ↔ `pageId` at the boundary.
 *
 * Markups are written to the document's stream and their issues to the project's. There is one
 * pending queue for both, sent in order over the document's connection, so an edit made offline
 * reaches the server after whatever it was made on top of.
 */
export class SyncDocument implements MarkupDocument, SyncFacet {
  readonly key: string;
  readonly streamId: string;
  readonly projectStreamId: string;
  readonly scopeId: string;
  readonly revisionId: string;
  readonly pages: readonly string[];

  private readonly actor: OpsActor;
  private readonly laneId: string;
  private readonly context: EditorContext<SyncDocument>;
  private readonly resolveAuthor: (actor: OpsActor) => string;
  private readonly statuses?: readonly StatusDef[];
  private readonly protocol: ProtocolRange;
  private readonly clock: () => number;
  private readonly newId: () => string;
  private readonly changeLabel: ChangeLabeller;
  private readonly persistence: SyncPersistence | null;

  private confirmed: OpsState = emptyState();
  private view: OpsState = emptyState();
  private cursor: string | null = null;
  private pending: Operation[] = [];
  private inFlightOpIds = new Set<string>();
  private confirmedOpIds = new Set<string>();
  private inbox: InboxEntry[] = [];
  private undoStack: UndoStep[] = [];
  private redoStack: UndoStep[] = [];

  private issueIndex: { issues: OpsState['issues']; byMarkup: ReadonlyMap<string, Issue> } | null = null;
  private projectedList: Markup[] = [];
  private projectedMap = new Map<string, Markup>();
  private placementByMarkup = new Map<string, Placement>();
  private hasConnectors = false;
  private seqHigh = 0;

  private scaleSnapshot: Readonly<Record<number, Scale>> = {};
  private elevationDatumSnapshot: Readonly<Record<number, ElevationDatum>> = {};
  private viewportSnapshot: Viewport[] = [];
  private sheetSnapshot: Readonly<Record<number, SheetInfo>> = {};
  private columnSnapshot: ColumnSet = DEFAULT_COLUMN_SET;
  private customColumnSet = false;

  private _readOnly: boolean;
  private _editCount = 0;
  private editRule: EditRule | null;
  private released: { ids: ReadonlySet<string>; amend: boolean } | null = null;
  private tickCloses = false;
  private _connection: ConnectionState = 'disconnected';
  /** Set when the server revoked access; cleared only by a later successful welcome. */
  private revoked = false;
  private _lastError: string | null = null;
  /** The message last reported for a failed local save (cleared when a later save succeeds). */
  private persistError: string | null = null;

  private transport: SyncTransport | null = null;
  private unsubTransportMessage: (() => void) | null = null;
  private unsubTransportState: (() => void) | null = null;

  private readonly listeners = new Set<() => void>();
  private readonly syncListeners = new Set<() => void>();

  private batchDepth = 0;
  private batchDraft: PendingBatchDraft | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  /** A save is queued and not started yet; it snapshots the latest state when it runs. */
  private persistQueued = false;
  private destroyed = false;
  /** Undo/redo requests run one at a time: each waits for the previous one to finish. */
  private historyQueue: Promise<unknown> | null = null;
  /** Bumped by every new local edit step, so an undo that finishes afterwards pushes no redo. */
  private historyEpoch = 0;

  /** Undo/redo ops currently awaiting server confirmation. */
  private pendingUndos: DeferredUndo[] = [];
  /** Set while finished undo/redo requests are being completed, which can itself finish others. */
  private settling = false;
  /** OpIds belonging to an active undo/redo request (excluded from the rejected inbox). */
  private undoTrackedOpIds = new Set<string>();

  readonly sync: SyncStatus;

  private constructor(options: SyncDocumentOptions) {
    this.streamId = options.streamId;
    this.projectStreamId = options.projectStreamId;
    this.scopeId = options.scopeId;
    this.revisionId = options.revisionId;
    this.pages = [...options.pages];
    this.key = options.key ?? `${options.streamId}:${options.revisionId}`;
    this.actor = { ...options.actor };
    this.laneId = options.laneId ?? 'lane-1';
    this.context = options.context ?? { actor: { id: options.actor.userId, name: options.actor.userId } };
    this.resolveAuthor =
      options.resolveAuthor ??
      ((a) => (a.userId === this.actor.userId && this.context.actor.name ? this.context.actor.name : a.userId));
    this.statuses = options.statuses;
    this.protocol = options.protocol ?? SUPPORTED_PROTOCOL;
    this.clock = options.clock ?? Date.now;
    this.newId = options.newId ?? defaultNewId;
    this.changeLabel = options.changeLabel ?? englishChangeLabel;
    this.persistence = options.persistence === false ? null : (options.persistence ?? defaultSyncPersistence());
    this._readOnly = options.readOnly ?? false;
    this.editRule = options.editRule ?? null;

    if (options.setup) this.applySetup(options.setup);
    if (options.transport) this.attachTransport(options.transport);

    const self = this;
    this.sync = {
      get pendingCount() {
        return self.pending.length;
      },
      get inbox() {
        return self.inbox;
      },
      get connection() {
        return self._connection;
      },
      get cursor() {
        return self.cursor;
      },
      get lastError() {
        return self._lastError;
      },
      get saveFailed() {
        return self.persistError !== null;
      },
      subscribe: (listener) => {
        this.syncListeners.add(listener);
        return () => this.syncListeners.delete(listener);
      },
      discardInbox: (id) => this.discardInbox(id),
      copyInbox: (id) => this.copyInbox(id),
      retryInboxAsNew: (id) => this.retryInboxAsNew(id),
      flush: () => this.flush(),
    };
  }

  /** Opens a synced document, restoring any persisted local state for its key before returning. */
  static async open(options: SyncDocumentOptions): Promise<SyncDocument> {
    const doc = new SyncDocument(options);
    if (doc.persistence) {
      const saved = await doc.persistence.load(doc.key);
      if (saved) {
        doc.confirmed = saved.confirmed;
        doc.cursor = saved.cursor;
        doc.pending = nameVersions(saved.pending, saved.confirmed);
        doc.inbox = saved.inbox;
        doc.undoStack = saved.undoStack;
        doc.redoStack = saved.redoStack;
        doc.confirmedOpIds = new Set(saved.confirmedOpIds);
        if (saved.setup) doc.applySetup(saved.setup);
        if (saved.revoked) {
          // Stay read-only after a restart until the server lets this user back in.
          doc.revoked = true;
          doc._connection = 'revoked';
          doc.clearSetup();
        }
        doc.restoreHistoryRequests(saved.history ?? []);
      }
    }
    // Anything saved that no longer applies goes to the inbox rather than vanishing.
    doc.rebaseAndProject();
    return doc;
  }

  /**
   * Re-attaches undo/redo requests that were sent before a restart. Their ops are still in
   * `pending` and resend with the same opIds; the step completes when the server confirms them.
   */
  private restoreHistoryRequests(requests: readonly PersistedHistoryRequest[]): void {
    const waits: Promise<UndoResult>[] = [];
    for (const req of requests) {
      const stack = req.kind === 'undo' ? this.undoStack : this.redoStack;
      // The stack's own step while it is as asked for; otherwise the saved copy, since refusals may
      // have cut the stack's step down or removed it.
      const stacked = stack.find((s) => s.id === req.stepId);
      const asAsked = stacked && (!req.step || stacked.sourceOpIds.length === req.step.sourceOpIds.length);
      const step = asAsked ? stacked : req.step;
      if (!step || req.emittedOps.length !== step.inverse.length) continue;
      const opIds = new Set(req.emittedOps.map((o) => o.opId));
      for (const id of opIds) this.undoTrackedOpIds.add(id);
      waits.push(
        new Promise<UndoResult>((resolve) => {
          this.pendingUndos.push({
            opIds,
            kind: req.kind,
            step,
            emittedOps: req.emittedOps,
            before: req.before ?? {},
            // A save that does not say which ops were sent: any of them may have been.
            sentOpIds: new Set(req.sentOpIds ?? opIds),
            refusedSourceOpIds: new Set(req.refusedSourceOpIds),
            refusal: req.refusal ?? null,
            epoch: this.historyEpoch,
            resolve,
          });
        }),
      );
    }
    if (waits.length) {
      const tail = Promise.all(waits).then(() => undefined);
      this.historyQueue = tail;
      void tail.then(() => {
        if (this.historyQueue === tail) this.historyQueue = null;
      });
    }
  }

  /** Connects to the server over `transport` (or the one passed to `open`), catches up, and flushes pending ops. */
  async connect(transport?: SyncTransport): Promise<void> {
    if (this.destroyed) return;
    if (transport && transport !== this.transport) this.attachTransport(transport);
    if (!this.transport) throw new Error('No transport configured for SyncDocument');
    this._lastError = null;
    this.inFlightOpIds.clear();
    // A revoked (or too old) client stays in that state until the server welcomes it again.
    if (this._connection !== 'revoked' && this._connection !== 'update_required') {
      this.setConnection(this.cursor ? 'reconnecting' : 'connecting');
    }
    await this.transport.connect({
      streamId: this.streamId,
      cursor: this.cursor,
      protocol: this.protocol,
      pendingOpIds: this.pending.map((o) => o.opId),
    });
  }

  /** Disconnects the transport. Queued pending operations stay persisted for the next reconnect. */
  async disconnect(): Promise<void> {
    this.failInFlightUndos('offline');
    this.inFlightOpIds.clear();
    if (this.transport) await this.transport.disconnect();
    if (this._connection !== 'revoked' && this._connection !== 'update_required') {
      this.setConnection('disconnected');
    }
  }

  /** Sends all not-yet-in-flight pending units in order if connected. */
  async flush(): Promise<void> {
    if (this.destroyed || this._connection !== 'connected' || !this.transport) return;
    for (const unit of groupPendingUnits(this.pending)) {
      // An answer that arrived during an earlier send may have taken this unit out of the queue.
      if (!this.pending.some((o) => o.opId === unit[0]!.opId)) continue;
      if (unit.some((o) => this.inFlightOpIds.has(o.opId))) continue;
      const history = this.pendingUndos.find((d) => d.opIds.has(unit[0]!.opId));
      if (history) {
        // A multi-chunk undo goes one chunk at a time, so a refused chunk leaves later ones unsent.
        const at = history.emittedOps.findIndex((o) => o.opId === unit[0]!.opId);
        if (history.emittedOps.slice(0, at).some((o) => !this.confirmedOpIds.has(o.opId))) break;
        if (!history.sentOpIds.has(unit[0]!.opId)) {
          for (const op of unit) history.sentOpIds.add(op.opId);
          this.schedulePersist();
        }
      }
      for (const op of unit) this.inFlightOpIds.add(op.opId);
      await this.transport.send(unit);
      // Stop if sending caused disconnect/revocation synchronously.
      if (this._connection !== 'connected') break;
    }
  }

  /**
   * Waits until all queued local persistence writes have finished. Rejects if the latest write
   * failed; a failed write never stops later ones, so this resolves again once a save succeeds.
   */
  whenPersisted(): Promise<void> {
    return this.persistChain;
  }

  /** Confirmed server state (what the server has acknowledged). */
  confirmedState(): OpsState {
    return this.confirmed;
  }

  /** Operations waiting for the server, in the order they will be sent. */
  pendingOperations(): readonly Operation[] {
    return this.pending;
  }

  /** Current optimistic state (confirmed state with pending operations applied on top). */
  viewState(): OpsState {
    return this.view;
  }

  /** Sets whether local edits are ignored. */
  setReadOnly(readOnly: boolean): void {
    if (this._readOnly === readOnly) return;
    this._readOnly = readOnly;
    this.notify();
  }

  /** Sets the client-side UI hint for which markups this user may edit. */
  setEditRule(rule: EditRule | null): void {
    if (this.editRule === rule) return;
    this.editRule = rule;
    this.notify();
  }

  /** What has been released to another side, as the server last said; null for nothing. */
  setReleased(released: ReleasedItems | null): void {
    if (!released && !this.released) return;
    this.released = released ? { ids: new Set(released.ids), amend: released.amend } : null;
    this.notify();
  }

  /** Whether ticking an open comment off closes it too, as the project's process can say. */
  setTickCloses(on: boolean): void {
    this.tickCloses = on;
  }

  /** What being released stops for this markup or reply: any change, only deleting it, or nothing. */
  releaseHold(id: string): 'edit' | 'delete' | null {
    if (!this.released?.ids.has(id)) return null;
    if (!this.released.amend) return 'edit';
    return this.isCarried(id) ? null : 'delete';
  }

  /**
   * Low-level submission for arbitrary `@nb/ops` operations (e.g. responses, issues, status changes,
   * or releases). Releases require an active connection and are never queued offline.
   */
  submitOps(ops: readonly Operation[], label?: string): boolean {
    if (this.readOnly || !ops.length) return false;
    if (ops.some((o) => o.type === 'release.create') && this._connection !== 'connected') {
      return false;
    }
    const stamped = this.stampBatch(ops);
    const res = applyUnits(this.view, stamped, this.optimisticContext());
    if (!res.ok) {
      this.pushInbox({
        id: stamped[0]!.batchId ?? stamped[0]!.opId,
        ops: stamped,
        reason: res.rejection,
        rejectedAt: this.clock(),
        label: label ?? this.labelOps(stamped),
      });
      this.schedulePersist();
      this.notifySync();
      return false;
    }
    this.pending = [...this.pending, ...stamped];
    this.view = res.state;
    this._editCount += 1;
    this.refreshProjection();
    this.schedulePersist();
    this.notifyAll();
    void this.flush();
    return true;
  }

  /**
   * Adds changes the server refused to another copy of this document, such as one left by a window
   * that has closed, to the rejected list. `whenPersisted` then says when they are saved here.
   * Throws, adding nothing, once this document is destroyed: it saves nothing more, so the caller
   * must leave them where they are.
   */
  adoptRejected(entries: readonly InboxEntry[]): void {
    const fresh = entries.filter((entry) => !this.inbox.some((e) => e.id === entry.id));
    if (!fresh.length) return;
    if (this.destroyed) throw new Error('This document is closed and cannot take over rejected changes');
    this.inbox = [...this.inbox, ...structuredClone(fresh)];
    this.schedulePersist();
    this.notifySync();
  }

  // ---- MarkupDocument core ----------------------------------------------------------------

  get readOnly(): boolean {
    return this._readOnly || this.revoked;
  }

  get editCount(): number {
    return this._editCount;
  }

  mayEdit(m: Pick<Markup, 'author'>): boolean {
    const id = (m as Partial<Markup>).id;
    return this.mayEditByRole(m) && !(id && this.releaseHold(id) === 'edit');
  }

  /**
   * Whether the position of a markup on this revision was carried here. Deleting it takes the
   * comment off this revision only, which its having been sent does not hold.
   */
  private isCarried(markupId: string): boolean {
    const placement = this.placementByMarkup.get(markupId);
    return !!placement && !placement.deleted && placement.method !== 'original';
  }

  /** Whether these changes would move or reshape a comment that may no longer be edited. */
  private movesHeldMarkup(changes: readonly { type: string; entityId: string; payload: Record<string, unknown> }[]): boolean {
    const held = (type: string) =>
      changes.flatMap((change) => {
        const markupId = change.type === type ? own(this.view.placements, change.entityId)?.markupId : undefined;
        return markupId && this.releaseHold(markupId) === 'edit' ? [{ markupId, payload: change.payload }] : [];
      });
    // Taking a carried position off, or putting it back, is one of these alone; a move is both.
    const restored = new Set(held('placement.restore').map((change) => change.markupId));
    return held('placement.delete').some((change) => restored.has(change.markupId)) || held('placement.patch').some((change) => 'geometry' in change.payload);
  }

  /** Whether the markup may be deleted: one that may be edited and has not been released. */
  mayRemove(id: string): boolean {
    const m = this.get(id);
    return !!m && this.mayRemoveMarkup(m);
  }

  private mayRemoveMarkup(m: Markup): boolean {
    return this.isCarried(m.id) ? this.mayEditByRole(m) : this.mayEdit(m) && !this.releaseHold(m.id);
  }

  /** {@link mayEdit} without what releasing holds, which does not stop raising an issue for it. */
  private mayEditByRole(m: Pick<Markup, 'author'>): boolean {
    if (this.readOnly) return false;
    return !this.editRule || this.editRule(m);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  all(): Markup[] {
    return this.projectedList;
  }

  forPage(pageIndex: number): Markup[] {
    return this.projectedList.filter((m) => m.pageIndex === pageIndex);
  }

  get(id: string): Markup | undefined {
    return this.projectedMap.get(id);
  }

  setPageCount(_count: number): void {
    // Revisions are immutable; page count is fixed by `pages`.
  }

  add(markup: Markup): void {
    if (this.readOnly) return;
    const pageId = this.requirePageId(markup.pageIndex);

    this.runEdit((draft) => {
      const plan: AddPlan = planAdd(this.projectedMap, markup, {
        lastSeq: this.seqHigh,
        mayEdit: (m) => this.mayEdit(m),
        hasConnectors: this.hasConnectors,
      });
      if (plan.nextSeq !== undefined && plan.nextSeq > this.seqHigh) this.seqHigh = plan.nextSeq;
      const primary = plan.put[0];
      if (!primary) return;

      if (plan.added !== null) {
        const { content, geometry } = splitMarkup(primary);
        const createOpId = this.newId();
        const placeId = this.newId();
        const placeOpId = this.newId();
        const now = this.clock();

        const createOp: Operation = {
          opId: createOpId,
          schemaVersion: PROTOCOL_VERSION,
          streamId: this.streamId,
          type: 'markup.create',
          entityId: primary.id,
          payload: { scopeId: this.scopeId, type: primary.type, content },
          clientTime: now,
        };
        const placeOp: Operation = {
          opId: placeOpId,
          schemaVersion: PROTOCOL_VERSION,
          streamId: this.streamId,
          type: 'placement.create',
          entityId: placeId,
          payload: {
            markupId: primary.id,
            revisionId: this.revisionId,
            pageId,
            geometry,
            method: 'original',
            confidence: null,
            state: 'confirmed',
          },
          clientTime: now,
        };

        this.applyDraftOps(draft, [createOp, placeOp]);
        draft.checks.push(
          { kind: 'markup', entityId: primary.id, group: '*', expectedOpId: createOpId, preOpId: null, revertedOpIds: [] },
          { kind: 'placement', entityId: placeId, group: '*', expectedOpId: placeOpId, preOpId: null, revertedOpIds: [] },
        );
        // Undo deletes placement then markup; redo restores markup then placement.
        draft.inverse.unshift(
          { type: 'placement.delete', entityId: placeId, payload: {}, groups: ['deleted'], sourceOpId: placeOpId },
          { type: 'markup.delete', entityId: primary.id, payload: {}, groups: ['deleted'], sourceOpId: createOpId },
        );
        draft.forward.push(
          { type: 'markup.restore', entityId: primary.id, payload: {}, groups: ['deleted'], sourceOpId: createOpId },
          { type: 'placement.restore', entityId: placeId, payload: {}, groups: ['deleted'], sourceOpId: placeOpId },
        );
        draft.forwardChecks.push(
          { kind: 'markup', entityId: primary.id, group: 'deleted' },
          { kind: 'placement', entityId: placeId, group: 'deleted' },
        );
        draft.addedMarkups.push(primary.id);
        if (!draft.label) draft.label = this.changeLabel({ kind: 'add', count: 1 });
      } else {
        const before = this.projectedMap.get(primary.id);
        if (before) this.emitDiffIntoDraft(draft, before, primary, this.changeLabel({ kind: 'replace' }), true);
      }

      for (const followed of plan.put.slice(1)) {
        const before = this.projectedMap.get(followed.id);
        if (before) this.emitDiffIntoDraft(draft, before, followed, null);
      }
    });
  }

  /**
   * `status` and `checked` belong to the markup's issue, which is raised the first time either is
   * set. The history is made from the status events, so a `statusHistory` in a patch is ignored.
   */
  update(id: string, patch: Partial<Omit<Markup, 'id'>>): void {
    if (this.readOnly) return;
    const before = this.projectedMap.get(id);
    if (!before) return;
    const { status, statusHistory: _history, replies, ...rest } = patch;
    const tick = 'checked' in rest ? !!rest.checked : null;
    delete rest.checked;

    this.runEdit((draft) => {
      if (Object.keys(rest).length) {
        const plan = planUpdate(this.projectedMap, id, rest, {
          actor: this.context.actor.name,
          now: this.clock(),
          statuses: this.columnSet().statuses,
          mayEdit: (m) => this.mayEdit(m),
          hasConnectors: this.hasConnectors,
        });
        // New text with new points is the box refitted to it, which says nothing about where it belongs.
        const placing = !('text' in rest) && [...PLACING_KEYS, 'pageIndex'].some((key) => key in rest);
        for (let i = 0; i < plan.put.length; i++) {
          const next = plan.put[i]!;
          const prev = i === 0 ? before : this.projectedMap.get(next.id);
          // Only the first is the person's change; the rest are connectors following it.
          if (prev) this.emitDiffIntoDraft(draft, prev, next, i === 0 ? this.changeLabel({ kind: 'edit', count: 1 }) : null, i === 0 && placing);
        }
      }
      // As on a file on this device, whoever may change the document may set these on any markup.
      if (status !== undefined && status !== before.status) this.emitStatus(draft, id, status);
      if (tick !== null && (tick !== !!before.checked || tick !== this.isTicked(id))) this.emitTick(draft, id, tick);
      if (replies !== undefined) this.emitReplies(draft, id, replies);
    });
  }

  /**
   * Whether this person may change or delete a reply (add one under it is anyone's to make). On a
   * server the replies are separate records, and a reviewer changes only their own. This is a hint
   * for the interface: the server decides.
   */
  mayChangeReply(_markupId: string, replyId: string): boolean {
    if (this.readOnly) return false;
    const response = own(this.view.responses, replyId);
    return !!response && (!this.editRule || response.owner.userId === this.actor.userId) && this.releaseHold(replyId) !== 'edit';
  }

  /** Whether this person may delete a reply: one they may change that has not been released. */
  mayDeleteReply(markupId: string, replyId: string): boolean {
    return this.mayChangeReply(markupId, replyId) && !this.releaseHold(replyId);
  }

  /** Whether a reply of this id is a record of the document, deleted or not. A deleted one is never made again. */
  hasReply(replyId: string): boolean {
    return !!own(this.view.responses, replyId);
  }

  /**
   * Adds a reply to a markup, or to one of its replies. It is read as it is now, not as the caller last saw it.
   * Made in the same `batch` as the markup's own add (a paste that brings its replies), the reply is
   * part of that one step: undoing it takes the reply back with the markup, and redoing it brings both back.
   * Anywhere else a reply is never taken back by undo.
   */
  addReply(markupId: string, reply: Reply): void {
    if (this.readOnly || !this.projectedMap.has(markupId)) return;
    this.runEdit((draft) => this.emitReplies(draft, markupId, [...this.repliesOf(markupId), reply], draft.addedMarkups.includes(markupId)));
  }

  /** Changes the text of a reply. */
  editReply(markupId: string, replyId: string, text: string): void {
    if (this.readOnly || this.releaseHold(replyId) === 'edit') return;
    this.runEdit((draft) =>
      this.emitReplies(draft, markupId, this.repliesOf(markupId).map((r) => (r.id === replyId ? { ...r, text } : r))),
    );
  }

  /**
   * Deletes one reply. The replies under it stay, shown under the nearest reply that is still
   * there, or as replies to the markup. Each reply is a record with its own owner, so deleting it
   * never needs a right over someone else's reply, and what the server accepts is what
   * `mayChangeReply` says.
   */
  deleteReply(markupId: string, replyId: string): void {
    if (this.readOnly || this.releaseHold(replyId)) return;
    const replies = this.repliesOf(markupId);
    this.runEdit((draft) =>
      this.emitReplies(
        draft,
        markupId,
        replies.filter((r) => r.id !== replyId),
      ),
    );
  }

  private repliesOf(markupId: string): readonly Reply[] {
    return this.projectedMap.get(markupId)?.replies ?? [];
  }

  // ---- Issues -----------------------------------------------------------------------------

  /** The issue a markup shows, as this device sees it now. */
  issueFor(markupId: string): Issue | undefined {
    return this.linkedIssues().get(markupId);
  }

  /**
   * Whether the tick that setting one on this markup would change is on: its issue's, or, for a
   * markup of a comment whose issue it is not linked to, that issue's. Such a markup is not shown as
   * ticked, so a control for the tick has to ask here to be able to take it off.
   */
  isTicked(markupId: string): boolean {
    return (this.issueFor(markupId) ?? this.groupIssue(markupId))?.checked ?? false;
  }

  /**
   * Who raised a markup's issue. For a markup with none yet, who would be recorded as raising the
   * issue a status or tick would give it: its comment's issue's raiser, or else its author.
   */
  raiserOf(markupId: string): OpsActor | undefined {
    const issue = this.issueFor(markupId) ?? this.groupIssue(markupId);
    if (issue) return issue.raisedBy;
    return own(this.view.markups, markupId) ? raisedBy(this.view, [markupId], this.actor) : undefined;
  }

  /** The issue another markup of the same comment has. Markups grouped together are one comment. */
  private groupIssue(markupId: string): Issue | undefined {
    const groupId = this.projectedMap.get(markupId)?.groupId;
    if (!groupId) return undefined;
    const issues = this.linkedIssues();
    const sibling = this.projectedList.find((m) => m.groupId === groupId && issues.has(m.id));
    return sibling && issues.get(sibling.id);
  }

  /** The issue of each linked markup, worked out again only when the issues change. */
  private linkedIssues(): ReadonlyMap<string, Issue> {
    if (this.issueIndex?.issues !== this.view.issues) {
      this.issueIndex = { issues: this.view.issues, byMarkup: issuesByMarkup(this.view) };
    }
    return this.issueIndex.byMarkup;
  }

  private envelope<T extends Operation['type']>(
    type: T,
    entityId: string,
    payload: Extract<Operation, { type: T }>['payload'],
    basedOn?: Record<string, number | string>,
  ): Operation {
    return {
      opId: this.newId(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: this.streamOf(type),
      type,
      entityId,
      payload,
      ...(basedOn ? { basedOn } : {}),
      clientTime: this.clock(),
    } as Operation;
  }

  private streamOf(type: Operation['type']): string {
    return isProjectOp(type) ? this.projectStreamId : this.streamId;
  }

  /**
   * The markup's issue, raised in the draft if it has none. Markups grouped together are one
   * comment: a new issue is raised with this markup first, so it counts as raised by this markup's
   * author, and for the others of the comment that are by the same author or that this person may
   * edit. A markup added to the group later uses the comment's issue, and is linked to it where this
   * person may edit the markup and change that issue (they raised it, or have no edit rule).
   */
  private ensureIssue(draft: PendingBatchDraft, markupId: string): { issue: Issue; changed: boolean } | null {
    const markup = this.projectedMap.get(markupId);
    if (!markup) return null;
    const issues = this.linkedIssues();
    const existing = issues.get(markupId);
    const shared = existing ? undefined : this.groupIssue(markupId);
    const authorOf = (id: string) => own(this.view.markups, id)?.owner.userId;
    const plan = planEnsureIssue({
      target: {
        id: markup.id,
        groupId: markup.groupId,
        authorId: authorOf(markup.id),
        comment: markup.comment,
        text: markup.text,
        subject: markup.subject,
        mayEdit: this.mayEditByRole(markup),
      },
      existingIssue: existing ? { id: existing.id, raisedByUserId: existing.raisedBy.userId } : null,
      groupIssue: shared ? { id: shared.id, raisedByUserId: shared.raisedBy.userId } : null,
      siblings: markup.groupId
        ? this.projectedList
            .filter((m) => m.groupId === markup.groupId && m.id !== markupId)
            .map((m) => ({
              id: m.id,
              groupId: m.groupId,
              authorId: authorOf(m.id),
              mayEdit: this.mayEditByRole(m),
            }))
        : [],
      canChangeGroupIssue: !shared || !this.editRule || shared.raisedBy.userId === this.actor.userId,
      statuses: this.statuses,
    });
    if (plan.kind === 'existing') {
      const issue = existing ?? shared!;
      return { issue, changed: false };
    }
    if (plan.kind === 'link') {
      this.applyDraftOps(draft, [this.envelope('issue.link', plan.issueId, { markupId: plan.markupId })]);
      return { issue: this.view.issues[plan.issueId]!, changed: true };
    }

    const issueId = this.newId();
    this.applyDraftOps(draft, [
      this.envelope('issue.create', issueId, {
        scopeId: this.scopeId,
        title: plan.title,
        status: plan.status,
        markupIds: plan.markupIds,
      }),
    ]);
    return { issue: this.view.issues[issueId]!, changed: true };
  }

  private emitStatus(draft: PendingBatchDraft, markupId: string, to: string): void {
    // An issue cannot go back to having no status, and only the project's statuses exist.
    if (to === 'none' || (this.statuses && !this.statuses.some((s) => s.id === to))) return;
    const emitted = draft.ops.length;
    const ensured = this.ensureIssue(draft, markupId);
    if (!ensured) return;
    const issueId = ensured.issue.id;
    const from = this.view.laneStatus[issueId]?.[this.laneId]?.status ?? null;
    if (from !== to) {
      // The revision in front is the one that was checked; closing requires naming it.
      this.applyDraftOps(draft, [
        this.envelope('status.transition', this.newId(), { issueId, from, to, revisionSeenId: this.revisionId }),
      ]);
    } else if (!ensured.changed) {
      return;
    }
    draft.statusOpIds.push(...draft.ops.slice(emitted).map((op) => op.opId));
    draft.label ??= this.changeLabel({ kind: 'setStatus' });
  }

  /**
   * Makes the replies of a markup `next`: each new one is a response to the markup's issue, raised
   * in the draft if it has none; one whose text changed has its text changed; one that is gone is
   * deleted. A response is a record of its own, so none of this conflicts with an edit of the markup.
   * Undo keeps what they did, as it does for a status.
   */
  private emitReplies(draft: PendingBatchDraft, markupId: string, next: readonly Reply[], withAdd = false): void {
    const current = new Map((this.projectedMap.get(markupId)?.replies ?? []).map((r) => [r.id, r]));
    const wanted = new Map(next.map((r) => [r.id, r]));
    const emitted = draft.ops.length;
    for (const reply of current.values()) {
      if (wanted.has(reply.id)) continue;
      this.applyDraftOps(draft, [this.envelope('response.delete', reply.id, {})]);
    }
    for (const reply of next) {
      const was = current.get(reply.id);
      if (was) {
        if (was.text === reply.text) continue;
        const viewRec = own(this.view.responses, reply.id);
        if (!viewRec) continue;
        const base = baseForGroup(viewRec, 'body');
        this.applyDraftOps(draft, [this.envelope('response.patch', reply.id, { body: reply.text }, { body: base })]);
        continue;
      }
      const issue = this.ensureIssue(draft, markupId)?.issue;
      if (!issue) return;
      const create = this.envelope('response.create', reply.id, {
        parent: { kind: 'issue', id: issue.id },
        inReplyTo: reply.parentId && (current.has(reply.parentId) || wanted.has(reply.parentId)) ? reply.parentId : null,
        kind: 'reply',
        body: reply.text,
      });
      this.applyDraftOps(draft, [create]);
      if (withAdd) {
        // Undo deletes the reply a pasted markup brought; nobody else may have answered it, or edited it, since.
        draft.checks.push({ kind: 'response', entityId: reply.id, group: '*', expectedOpId: create.opId, preOpId: null, revertedOpIds: [] });
        const spec = { entityId: reply.id, payload: {}, groups: ['deleted'], sourceOpId: create.opId };
        draft.inverse.unshift({ ...spec, type: 'response.delete' });
        draft.forward.push({ ...spec, type: 'response.restore' });
        draft.forwardChecks.push({ kind: 'response', entityId: reply.id, group: 'deleted' });
      }
    }
    // Replies made with their markup are undone with it. The issue they raised is left, as for a status.
    if (draft.ops.length === emitted || withAdd) return;
    draft.replyOpIds.push(...draft.ops.slice(emitted).map((op) => op.opId));
    draft.label ??= this.changeLabel({ kind: 'reply' });
  }

  private emitTick(draft: PendingBatchDraft, markupId: string, checked: boolean): void {
    if (!checked && !this.isTicked(markupId)) return;
    const issue = this.ensureIssue(draft, markupId)?.issue;
    if (!issue || issue.checked === checked) return;
    const preOpId = versionOf(issue, 'checked').op;
    const op = this.envelope(
      'issue.patch',
      issue.id,
      { checked },
      { checked: baseForGroup(issue, 'checked') },
    );
    this.applyDraftOps(draft, [op]);
    this.recordGroupCheck(draft, { kind: 'issue', entityId: issue.id, group: 'checked', expectedOpId: op.opId, preOpId });
    const spec = { type: 'issue.patch' as const, entityId: issue.id, groups: ['checked'], sourceOpId: op.opId };
    draft.inverse.unshift({ ...spec, payload: { checked: !checked } });
    draft.forward.push({ ...spec, payload: { checked } });
    draft.forwardChecks.push({ kind: 'issue', entityId: issue.id, group: 'checked' });
    draft.label ??= this.changeLabel({ kind: checked ? 'check' : 'uncheck' });
    if (checked && this.tickCloses) this.emitCloseWithTick(draft, issue.id, op.opId);
  }

  /**
   * Closes an open issue as part of the step that ticks it, so one undo takes both back. Unlike a
   * status set on its own, which undo keeps, this one was not asked for by itself.
   */
  private emitCloseWithTick(draft: PendingBatchDraft, issueId: string, sourceOpId: string): void {
    const closed = this.statuses?.find((s) => s.category === 'closed');
    const from = this.view.laneStatus[issueId]?.[this.laneId]?.status ?? null;
    if (!closed || this.statuses!.some((s) => s.id === from && s.category === 'closed')) return;
    const reopened = from ?? this.statuses!.find((s) => s.category === 'open')?.id;
    if (!reopened) return;
    const transition = (start: string | null, to: string) => ({ issueId, from: start, to, revisionSeenId: this.revisionId });
    const op = this.envelope('status.transition', this.newId(), transition(from, closed.id));
    this.applyDraftOps(draft, [op]);
    // `from` is what the status has to be for the step to be taken back, or made again.
    const spec = { type: 'status.transition' as const, entityId: issueId, groups: [], sourceOpId };
    draft.inverse.unshift({ ...spec, payload: transition(closed.id, reopened) });
    draft.forward.push({ ...spec, payload: transition(reopened, closed.id) });
  }

  remove(ids: Iterable<string>): void {
    if (this.readOnly) return;
    this.runEdit((draft) => {
      const plan = planRemove(this.projectedMap, ids, { mayEdit: (m) => this.mayRemoveMarkup(m as Markup) });
      if (!plan.remove.length) return;
      const now = this.clock();

      for (const id of plan.remove) {
        const markupRec = own(this.view.markups, id);
        if (!markupRec || markupRec.deleted) continue;
        const placement = this.placementByMarkup.get(id);
        const ops: Operation[] = [];
        const restoreOps: UndoOpSpec[] = [];
        const deleteOps: UndoOpSpec[] = [];
        let placeRestore: UndoOpSpec | null = null;

        // A position carried to this revision is only where the comment was put here. Deleting it
        // takes the comment off this revision and leaves it, and its other places, as they are.
        const carried = !!placement && !placement.deleted && placement.method !== 'original';

        if (placement && !placement.deleted) {
          const prevPlaceDelOp = versionOf(placement, 'deleted').op;
          const placeDelOpId = this.newId();
          ops.push({
            opId: placeDelOpId,
            schemaVersion: PROTOCOL_VERSION,
            streamId: this.streamId,
            type: 'placement.delete',
            entityId: placement.id,
            payload: {},
            clientTime: now,
          });
          this.recordGroupCheck(draft, {
            kind: 'placement',
            entityId: placement.id,
            group: 'deleted',
            expectedOpId: placeDelOpId,
            preOpId: prevPlaceDelOp,
          });
          const spec = { entityId: placement.id, payload: {}, groups: ['deleted'], sourceOpId: placeDelOpId };
          deleteOps.push({ ...spec, type: 'placement.delete' });
          placeRestore = { ...spec, type: 'placement.restore' };
        }

        if (carried) {
          this.applyDraftOps(draft, ops);
          draft.inverse.unshift(placeRestore!);
          draft.forward.push(...deleteOps);
          draft.forwardChecks.push({ kind: 'placement', entityId: placement.id, group: 'deleted' });
          continue;
        }

        const prevMarkupDelOp = versionOf(markupRec, 'deleted').op;
        const markupDelOpId = this.newId();
        ops.push({
          opId: markupDelOpId,
          schemaVersion: PROTOCOL_VERSION,
          streamId: this.streamId,
          type: 'markup.delete',
          entityId: id,
          payload: {},
          clientTime: now,
        });
        this.recordGroupCheck(draft, {
          kind: 'markup',
          entityId: id,
          group: 'deleted',
          expectedOpId: markupDelOpId,
          preOpId: prevMarkupDelOp,
        });
        const markupSpec = { entityId: id, payload: {}, groups: ['deleted'], sourceOpId: markupDelOpId };
        deleteOps.push({ ...markupSpec, type: 'markup.delete' });

        // Restore order: markup FIRST, then placement (`placement.restore` requires live markup).
        restoreOps.push({ ...markupSpec, type: 'markup.restore' });
        if (placeRestore) restoreOps.push(placeRestore);

        this.applyDraftOps(draft, ops);
        draft.inverse.unshift(...restoreOps);
        draft.forward.push(...deleteOps);
        draft.forwardChecks.push({ kind: 'markup', entityId: id, group: 'deleted' });
        if (placement && !placement.deleted) {
          draft.forwardChecks.push({ kind: 'placement', entityId: placement.id, group: 'deleted' });
        }
      }

      // Fields that were linked to the removed markups lose those links in the same edit.
      for (const next of plan.put) {
        const prev = this.projectedMap.get(next.id);
        if (prev) this.emitDiffIntoDraft(draft, prev, next, null);
      }

      if (!draft.label) {
        draft.label = this.changeLabel({ kind: 'delete', count: plan.remove.length });
      }
    });
  }

  setField(ids: Iterable<string>, columnId: string, value: string): void {
    if (this.readOnly) return;
    this.runEdit((draft) => {
      const now = this.clock();
      const group = columnGroupKey(columnId);
      const seen = new Set<string>();
      let changed = 0;

      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const m = this.projectedMap.get(id);
        if (!m || !this.mayEdit(m)) continue;
        const prev = m.fields?.[columnId];
        const next = value === '' ? undefined : value;
        if (prev === next) continue;

        const viewRec = own(this.view.markups, id);
        if (!viewRec || viewRec.deleted) continue;
        const preOpId = versionOf(viewRec, group).op;
        const opId = this.newId();
        const op: Operation = {
          opId,
          schemaVersion: PROTOCOL_VERSION,
          streamId: this.streamId,
          type: 'markup.patch',
          entityId: id,
          basedOn: { [group]: baseForGroup(viewRec, group) },
          payload: { fields: { [columnId]: next ?? null } },
          clientTime: now,
        };
        this.applyDraftOps(draft, [op]);
        this.recordGroupCheck(draft, { kind: 'markup', entityId: id, group, expectedOpId: opId, preOpId });
        draft.inverse.unshift({
          type: 'markup.patch',
          entityId: id,
          payload: { fields: { [columnId]: prev ?? null } },
          groups: [group],
          sourceOpId: opId,
        });
        draft.forward.push({
          type: 'markup.patch',
          entityId: id,
          payload: { fields: { [columnId]: next ?? null } },
          groups: [group],
          sourceOpId: opId,
        });
        draft.forwardChecks.push({ kind: 'markup', entityId: id, group });
        changed += 1;
      }

      if (changed > 0 && !draft.label) {
        draft.label = this.changeLabel({ kind: 'editField', count: changed });
      }
    });
  }

  batch(fn: () => void): void {
    if (this.readOnly) return;
    const isOuter = this.batchDepth === 0;
    if (isOuter) {
      this.batchDraft = this.emptyDraft();
    }
    this.batchDepth += 1;
    try {
      fn();
    } catch (err) {
      this.batchDepth -= 1;
      if (isOuter) {
        this.batchDraft = null;
        this.rebaseAndProject();
      }
      throw err;
    }
    this.batchDepth -= 1;
    if (isOuter && this.batchDraft) {
      const draft = this.batchDraft;
      this.batchDraft = null;
      this.commitDraft(draft);
    }
  }

  checkpoint(): void {
    // Each top-level mutation or batch() already produces a discrete undo step.
  }

  async undo(): Promise<UndoResult> {
    return this.runHistory('undo');
  }

  async redo(): Promise<UndoResult> {
    return this.runHistory('redo');
  }

  /**
   * Runs undo/redo requests one after another: a second request starts only once the first is
   * confirmed or refused, so it sees the stacks the first one left behind.
   */
  private runHistory(kind: 'undo' | 'redo'): Promise<UndoResult> {
    // A request still waiting on the server cannot finish while offline; don't queue behind it.
    if (this.pendingUndos.length && this._connection !== 'connected') {
      return Promise.resolve(this.readOnly ? { ok: false, reason: 'forbidden' } : { ok: false, reason: 'offline' });
    }
    // Start at once when idle, so the request sees exactly the edits made before the call.
    const prev = this.historyQueue;
    const run = prev ? prev.then(() => this.executeHistoryStep(kind)) : this.executeHistoryStep(kind);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.historyQueue = tail;
    void tail.then(() => {
      if (this.historyQueue === tail) this.historyQueue = null;
    });
    return run;
  }

  undoHistory(): { label: string; at: number }[] {
    return this.undoStack.map((s) => ({ label: s.label, at: s.at })).reverse();
  }

  async undoSteps(steps: number): Promise<void> {
    if (this.readOnly) return;
    for (let i = 0; i < steps && this.undoStack.length; i++) {
      const res = await this.undo();
      // A step that is never undone counts as a step: carry on past it.
      if (!res.ok && res.reason !== 'permanent') break;
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    if (this.unsubTransportMessage) this.unsubTransportMessage();
    if (this.unsubTransportState) this.unsubTransportState();
    this.unsubTransportMessage = null;
    this.unsubTransportState = null;
    this.listeners.clear();
    this.syncListeners.clear();
    // Let a queued save finish first: it records sent undo requests so they complete after reopening.
    await this.persistChain.catch(() => undefined);
    for (const d of this.pendingUndos.splice(0, this.pendingUndos.length)) d.resolve({ ok: false, reason: 'offline' });
    this.undoTrackedOpIds.clear();
    await this.persistence?.close?.();
  }

  // ---- DocumentSetup ----------------------------------------------------------------------

  scaleFor(pageIndex: number): Scale {
    const own = this.scaleSnapshot[pageIndex];
    // Lengths in the preferred unit (Preferences › Units); what is stored is unchanged.
    const base = own ? inPreferredLengthUnit(own) : DEFAULT_SCALE;
    const datum = this.elevationDatumSnapshot[pageIndex];
    return datum ? { ...base, elevationDatum: datum } : base;
  }

  scaleAt(pageIndex: number, p: Point): Scale {
    const vp = viewportAt(this.allViewports(), pageIndex, p)?.scale;
    const page = this.scaleFor(pageIndex);
    if (!vp) return page;
    return page.elevationDatum && !vp.elevationDatum ? { ...vp, elevationDatum: page.elevationDatum } : vp;
  }

  scaleOf(m: Pick<Markup, 'points' | 'pageIndex'>): Scale {
    return scaleOfMarkup(m, this.scaleFor(m.pageIndex), this.allViewports());
  }

  hasScale(pageIndex: number): boolean {
    return Object.hasOwn(this.scaleSnapshot, pageIndex);
  }

  isScaledAt(pageIndex: number, p: Point): boolean {
    const vp = viewportAt(this.viewportSnapshot, pageIndex, p);
    if (vp && vp.scale.metersPerPoint !== DEFAULT_SCALE.metersPerPoint) return true;
    return this.hasScale(pageIndex);
  }

  allScales(): Readonly<Record<number, Scale>> {
    return scalesInPreferredLengthUnit(this.scaleSnapshot);
  }

  elevationDatum(pageIndex: number): ElevationDatum | null {
    return this.elevationDatumSnapshot[pageIndex] ?? null;
  }

  allElevationDatums(): Readonly<Record<number, ElevationDatum>> {
    return this.elevationDatumSnapshot;
  }

  setElevationDatum(pageIndex: number, datum: ElevationDatum | null): void {
    if (this.readOnly) return;
    const next: Record<number, ElevationDatum> = { ...this.elevationDatumSnapshot };
    if (datum) next[pageIndex] = datum;
    else delete next[pageIndex];
    this.elevationDatumSnapshot = next;
    this.notify();
  }

  setScale(pageIndexes: Iterable<number>, scale: Scale): void {
    if (this.readOnly) return;
    const next: Record<number, Scale> = { ...this.scaleSnapshot };
    let changed = false;
    for (const i of pageIndexes) {
      next[i] = structuredClone(scale);
      changed = true;
    }
    if (!changed) return;
    this.scaleSnapshot = next;
    this._editCount += 1;
    this.schedulePersist();
    this.notify();
  }

  setScales(entries: Iterable<readonly [number, Scale]>): void {
    if (this.readOnly) return;
    const next: Record<number, Scale> = { ...this.scaleSnapshot };
    let changed = false;
    for (const [i, scale] of entries) {
      next[i] = structuredClone(scale);
      changed = true;
    }
    if (!changed) return;
    this.scaleSnapshot = next;
    this._editCount += 1;
    this.schedulePersist();
    this.notify();
  }

  allViewports(): Viewport[] {
    return withScalesInPreferredLengthUnit(this.viewportSnapshot);
  }

  setViewport(v: Viewport): void {
    if (this.readOnly) return;
    const filtered = this.viewportSnapshot.filter((existing) => existing.id !== v.id);
    this.viewportSnapshot = [...filtered, structuredClone(v)];
    this._editCount += 1;
    this.schedulePersist();
    this.notify();
  }

  removeViewport(id: string): void {
    if (this.readOnly) return;
    const next = this.viewportSnapshot.filter((v) => v.id !== id);
    if (next.length === this.viewportSnapshot.length) return;
    this.viewportSnapshot = next;
    this._editCount += 1;
    this.schedulePersist();
    this.notify();
  }

  allSheets(): Readonly<Record<number, SheetInfo>> {
    return this.sheetSnapshot;
  }

  setDetectedSheets(entries: Iterable<[pageIndex: number, info: SheetInfo]>): void {
    if (this.readOnly) return;
    const next: Record<number, SheetInfo> = { ...this.sheetSnapshot };
    let changed = false;
    for (const [i, info] of entries) {
      const current = next[i];
      if (!current || SOURCE_RANK[info.source] >= SOURCE_RANK[current.source]) {
        next[i] = structuredClone(info);
        changed = true;
      }
    }
    if (!changed) return;
    this.sheetSnapshot = next;
    this.schedulePersist();
    this.notify();
  }

  editSheet(pageIndex: number, patch: Partial<Pick<SheetInfo, 'number' | 'title'>>): void {
    if (this.readOnly) return;
    const current = this.sheetSnapshot[pageIndex];
    const base: SheetInfo = current ?? {
      number: null,
      title: null,
      discipline: null,
      scaleText: null,
      revision: null,
      source: 'manual',
      confidence: 1,
    };
    this.sheetSnapshot = {
      ...this.sheetSnapshot,
      [pageIndex]: { ...base, ...patch, source: 'manual', confidence: 1 },
    };
    this._editCount += 1;
    this.schedulePersist();
    this.notify();
  }

  columnSet(): ColumnSet {
    return this.columnSnapshot;
  }

  hasColumnSet(): boolean {
    return this.customColumnSet;
  }

  setColumnSet(set: ColumnSet): void {
    if (this.readOnly) return;
    this.columnSnapshot = {
      columns: structuredClone(set.columns),
      statuses: set.statuses.length ? structuredClone(set.statuses) : DEFAULT_STATUSES,
    };
    this.customColumnSet = true;
    this._editCount += 1;
    this.schedulePersist();
    this.notify();
  }

  // ---- Inbox actions ----------------------------------------------------------------------

  private discardInbox(id: string): void {
    const next = this.inbox.filter((e) => e.id !== id);
    if (next.length === this.inbox.length) return;
    this.inbox = next;
    this.schedulePersist();
    this.notifySync();
  }

  private copyInbox(id: string): Operation[] | undefined {
    const entry = this.inbox.find((e) => e.id === id);
    return entry ? structuredClone([...entry.ops]) : undefined;
  }

  private retryInboxAsNew(id: string): boolean {
    if (this.readOnly) return false;
    const entry = this.inbox.find((e) => e.id === id);
    if (!entry) return false;
    if (entry.ops.some((op) => op.type === 'response.create')) return this.retryReplies(entry);
    const rebuilt = buildRetryOps(entry.ops, this.view, this.newId, this.clock());
    if (!rebuilt) return false;
    // Re-chunk so an entry gathered from several batches still fits the batch size limit.
    const fresh = this.stampBatch(
      rebuilt.map(({ batchId: _batchId, batchSize: _batchSize, ...op }) => op as Operation),
    );
    const res = applyUnits(this.view, fresh, this.optimisticContext());
    if (!res.ok) return false;

    this.inbox = this.inbox.filter((e) => e.id !== id);
    this.pending = [...this.pending, ...fresh];
    this.view = res.state;
    this._editCount += 1;
    this.refreshProjection();
    this.schedulePersist();
    this.notifyAll();
    void this.flush();
    return true;
  }

  /**
   * Sends refused replies again as replies to the markup's issue as it is now. A first reply raises
   * the issue with it, and that is refused when someone else has raised it meanwhile; the reply is
   * not, so it is made again on the issue that is there. A reply to an issue that was already
   * there is sent again as it was. The other changes of the entry (to the markup, or to replies) are
   * sent again too. The entry leaves the inbox only once the new batch is queued; when it cannot be
   * made (the markup is gone, or a change in it was to the issue the refused batch raised) it stays.
   */
  private retryReplies(entry: InboxEntry): boolean {
    const raised = entry.ops.find((op) => op.type === 'issue.create');
    const replies = entry.ops.flatMap((op) => (op.type === 'response.create' ? [op] : []));
    const issueId = replies[0]?.payload.parent.id;
    const markupId = raised?.type === 'issue.create' ? raised.payload.markupIds?.[0] : own(this.view.issues, issueId ?? '')?.markupIds[0];
    if (!markupId || !this.projectedMap.has(markupId)) return false;
    const others = entry.ops.filter((op) => op.type !== 'response.create' && op.type !== 'issue.create');
    if (raised && others.some((op) => op.entityId === raised.entityId)) return false;
    const rebuilt = others.length ? buildRetryOps(others, this.view, this.newId, this.clock()) : [];
    if (!rebuilt) return false;
    const queued = this.pending.length;
    try {
      this.runEdit((draft) => {
        if (rebuilt.length) this.applyDraftOps(draft, rebuilt.map(({ batchId: _batchId, batchSize: _batchSize, ...op }) => op as Operation));
        this.retryReplyOps(draft, markupId, replies);
      });
    } catch {
      return false;
    }
    if (this.pending.length === queued) return false;
    this.inbox = this.inbox.filter((e) => e.id !== entry.id);
    this.notifyAll();
    return true;
  }

  private retryReplyOps(draft: PendingBatchDraft, markupId: string, replies: readonly Extract<Operation, { type: 'response.create' }>[]): void {
    for (const op of replies) {
      const { body, inReplyTo } = op.payload;
      this.emitReplies(draft, markupId, [
        ...this.repliesOf(markupId),
        { id: op.entityId, author: '', text: body, createdAt: this.clock(), ...(inReplyTo ? { parentId: inReplyTo } : {}) },
      ]);
    }
    // Nothing was made (the markup has no issue to answer and none could be raised): make nothing at all.
    if (replies.length && !draft.replyOpIds.length) throw new Error('The replies could not be made again');
  }

  // ---- Draft / batch editing helpers ------------------------------------------------------

  private emptyDraft(): PendingBatchDraft {
    return { ops: [], checks: [], inverse: [], forward: [], forwardChecks: [], addedMarkups: [], label: null, statusOpIds: [], replyOpIds: [] };
  }

  private runEdit(fn: (draft: PendingBatchDraft) => void): void {
    if (this.batchDraft) {
      fn(this.batchDraft);
      return;
    }
    const draft = this.emptyDraft();
    try {
      fn(draft);
    } catch (err) {
      this.rebaseAndProject();
      throw err;
    }
    this.commitDraft(draft);
  }

  private applyDraftOps(draft: PendingBatchDraft, ops: readonly Operation[]): void {
    const ctx = this.optimisticContext();
    for (const op of ops) {
      const res = applyOp(this.view, op, ctx);
      if (!res.ok) {
        throw new Error(`Optimistic apply failed for ${op.type} ${op.entityId}: ${res.rejection.code}`);
      }
      this.view = res.state;
      draft.ops.push(op);
    }
    this.refreshProjection();
  }

  private recordGroupCheck(draft: PendingBatchDraft, check: UndoGroupCheck): void {
    // If an earlier op inside the same batch already recorded a check for (kind, entityId, group),
    // keep its original `preOpId` and advance its `expectedOpId` to the latest op in the batch.
    const existing = draft.checks.find(
      (c) => c.kind === check.kind && c.entityId === check.entityId && c.group === check.group,
    );
    if (existing) {
      existing.expectedOpId = check.expectedOpId;
      return;
    }
    // If the record was created earlier in the same batch (group: '*'), mark this op as part of the create.
    const created = draft.checks.find(
      (c) => c.kind === check.kind && c.entityId === check.entityId && c.group === '*',
    );
    if (created) {
      created.revertedOpIds = [...(created.revertedOpIds ?? []), check.expectedOpId];
      return;
    }
    draft.checks.push(check);
  }

  /** `placing` says the change is a person's own, so moving or reshaping the markup settles its position. */
  private emitDiffIntoDraft(draft: PendingBatchDraft, before: Markup, after: Markup, label: string | null, placing = false): void {
    const diff = diffMarkup(before, after);
    const now = this.clock();
    const ops: Operation[] = [];

    // 1. Content & custom fields patch.
    if (diff.contentGroups.length > 0) {
      const viewRec = own(this.view.markups, before.id);
      if (viewRec && !viewRec.deleted) {
        const basedOn: Record<string, number | string> = {};
        const preOps = new Map<string, string>();
        for (const g of diff.contentGroups) {
          basedOn[g] = baseForGroup(viewRec, g);
          preOps.set(g, versionOf(viewRec, g).op);
        }
        const opId = this.newId();
        const payload: { set?: typeof diff.contentSet; fields?: typeof diff.fieldsPatch } = {};
        if (Object.keys(diff.contentSet).length) payload.set = diff.contentSet;
        if (Object.keys(diff.fieldsPatch).length) payload.fields = diff.fieldsPatch;

        ops.push({
          opId,
          schemaVersion: PROTOCOL_VERSION,
          streamId: this.streamId,
          type: 'markup.patch',
          entityId: before.id,
          basedOn,
          payload,
          clientTime: now,
        });

        for (const g of diff.contentGroups) {
          this.recordGroupCheck(draft, {
            kind: 'markup',
            entityId: before.id,
            group: g,
            expectedOpId: opId,
            preOpId: preOps.get(g) ?? null,
          });
          draft.forwardChecks.push({ kind: 'markup', entityId: before.id, group: g });
        }

        const invPayload: Record<string, unknown> = {};
        if (Object.keys(diff.inverseContentSet).length) invPayload.set = diff.inverseContentSet;
        if (Object.keys(diff.inverseFieldsPatch).length) invPayload.fields = diff.inverseFieldsPatch;
        draft.inverse.unshift({
          type: 'markup.patch',
          entityId: before.id,
          payload: invPayload,
          groups: diff.contentGroups,
          sourceOpId: opId,
        });
        draft.forward.push({
          type: 'markup.patch',
          entityId: before.id,
          payload: structuredClone(payload) as Record<string, unknown>,
          groups: diff.contentGroups,
          sourceOpId: opId,
        });
      }
    }

    // 2. Placement change (either cross-page move or same-page geometry patch).
    const oldPlacement = this.placementByMarkup.get(before.id);
    // A person moving a position carried to a newer revision (suggested or already confirmed) has
    // placed it themselves. The placement a comment was raised with stays `original`.
    const moved = placing && (diff.pageChanged || PLACING_KEYS.some((key) => key in diff.geometryPatch));
    const byHand: Pick<Placement, 'method' | 'confidence' | 'state'> | null =
      moved && oldPlacement && oldPlacement.method !== 'original' && (oldPlacement.method !== 'manual' || oldPlacement.state !== 'confirmed')
        ? { method: 'manual', confidence: null, state: 'confirmed' }
        : null;
    if (diff.pageChanged && oldPlacement && !oldPlacement.deleted) {
      const nextPageId = this.requirePageId(after.pageIndex);
      const { geometry: nextGeometry } = splitMarkup(after);
      const delOpId = this.newId();
      const createOpId = this.newId();
      const newPlacementId = this.newId();
      const prevDelOp = versionOf(oldPlacement, 'deleted').op;

      ops.push(
        {
          opId: delOpId,
          schemaVersion: PROTOCOL_VERSION,
          streamId: this.streamId,
          type: 'placement.delete',
          entityId: oldPlacement.id,
          payload: {},
          clientTime: now,
        },
        {
          opId: createOpId,
          schemaVersion: PROTOCOL_VERSION,
          streamId: this.streamId,
          type: 'placement.create',
          entityId: newPlacementId,
          payload: {
            markupId: before.id,
            revisionId: this.revisionId,
            pageId: nextPageId,
            geometry: nextGeometry,
            method: byHand?.method ?? oldPlacement.method,
            confidence: byHand ? byHand.confidence : oldPlacement.confidence,
            state: byHand?.state ?? oldPlacement.state,
          },
          clientTime: now,
        },
      );

      this.recordGroupCheck(draft, {
        kind: 'placement',
        entityId: oldPlacement.id,
        group: 'deleted',
        expectedOpId: delOpId,
        preOpId: prevDelOp,
      });
      draft.checks.push({
        kind: 'placement',
        entityId: newPlacementId,
        group: '*',
        expectedOpId: createOpId,
        preOpId: null,
        revertedOpIds: [],
      });
      draft.inverse.unshift(
        { type: 'placement.delete', entityId: newPlacementId, payload: {}, groups: ['deleted'], sourceOpId: createOpId },
        { type: 'placement.restore', entityId: oldPlacement.id, payload: {}, groups: ['deleted'], sourceOpId: delOpId },
      );
      draft.forward.push(
        { type: 'placement.delete', entityId: oldPlacement.id, payload: {}, groups: ['deleted'], sourceOpId: delOpId },
        { type: 'placement.restore', entityId: newPlacementId, payload: {}, groups: ['deleted'], sourceOpId: createOpId },
      );
      draft.forwardChecks.push(
        { kind: 'placement', entityId: oldPlacement.id, group: 'deleted' },
        { kind: 'placement', entityId: newPlacementId, group: 'deleted' },
      );
    } else if (diff.geometryChanged && oldPlacement && !oldPlacement.deleted) {
      const preOpId = versionOf(oldPlacement, 'geometry').op;
      const opId = this.newId();
      const payload = { geometry: diff.geometryPatch, ...(byHand ? { placed: byHand } : {}) };
      const groups = byHand ? ['geometry', 'state'] : ['geometry'];
      const preStateOpId = versionOf(oldPlacement, 'state').op;
      ops.push({
        opId,
        schemaVersion: PROTOCOL_VERSION,
        streamId: this.streamId,
        type: 'placement.patch',
        entityId: oldPlacement.id,
        basedOn: Object.fromEntries(groups.map((g) => [g, baseForGroup(oldPlacement, g)])),
        payload,
        clientTime: now,
      });

      this.recordGroupCheck(draft, {
        kind: 'placement',
        entityId: oldPlacement.id,
        group: 'geometry',
        expectedOpId: opId,
        preOpId,
      });
      if (byHand) {
        this.recordGroupCheck(draft, { kind: 'placement', entityId: oldPlacement.id, group: 'state', expectedOpId: opId, preOpId: preStateOpId });
      }
      draft.inverse.unshift({
        type: 'placement.patch',
        entityId: oldPlacement.id,
        payload: {
          geometry: diff.inverseGeometryPatch,
          ...(byHand ? { placed: { method: oldPlacement.method, confidence: oldPlacement.confidence, state: oldPlacement.state } } : {}),
        },
        groups,
        sourceOpId: opId,
      });
      draft.forward.push({
        type: 'placement.patch',
        entityId: oldPlacement.id,
        payload: structuredClone(payload) as Record<string, unknown>,
        groups,
        sourceOpId: opId,
      });
      for (const group of groups) draft.forwardChecks.push({ kind: 'placement', entityId: oldPlacement.id, group });
    }

    if (!ops.length) return;
    this.applyDraftOps(draft, ops);
    if (label && !draft.label) draft.label = label;
  }

  private commitDraft(draft: PendingBatchDraft): void {
    if (!draft.ops.length) return;
    const stamped = this.stampBatch(draft.ops);
    this.pending = [...this.pending, ...stamped];
    this._editCount += 1;

    // Push discrete undo step and clear redo stack.
    const steps: UndoStep[] = [];
    const sourceOpIds = stamped.map((o) => o.opId);
    if (draft.inverse.length > 0) {
      steps.push({
        id: this.newId(),
        label: draft.label ?? this.labelOps(stamped),
        at: this.clock(),
        checks: draft.checks,
        // In the order they will be sent, since each operation is matched to its step by position.
        inverse: documentFirst(draft.inverse),
        forward: documentFirst(draft.forward),
        forwardChecks: draft.forwardChecks,
        sourceOpIds,
      });
    }
    // A status change goes on top, so the next undo says it is kept before undoing anything else.
    if (draft.statusOpIds.length > 0) {
      steps.push({
        id: this.newId(),
        label: this.changeLabel({ kind: 'statusKept' }),
        at: this.clock(),
        checks: [],
        inverse: [],
        forward: [],
        forwardChecks: [],
        sourceOpIds: draft.statusOpIds,
        permanent: true,
      });
    }
    // So does a reply: another person may already have answered it, so it is not taken back by Undo.
    if (draft.replyOpIds.length > 0) {
      steps.push({
        id: this.newId(),
        label: this.changeLabel({ kind: 'replyKept' }),
        at: this.clock(),
        checks: [],
        inverse: [],
        forward: [],
        forwardChecks: [],
        sourceOpIds: draft.replyOpIds,
        permanent: true,
      });
    }
    if (steps.length) {
      this.undoStack = [...this.undoStack, ...steps];
      this.redoStack = [];
      this.historyEpoch += 1;
    }

    // Re-apply cleanly so batchId/batchSize metadata matches `pending`.
    this.rebaseAndProject();
    this.schedulePersist();
    this.notifyAll();

    if (this.context.onAdded) {
      for (const id of draft.addedMarkups) {
        const added = this.projectedMap.get(id);
        if (added) this.context.onAdded(this, added);
      }
    }

    void this.flush();
  }

  /**
   * Groups one edit's operations into the batches to send. A batch is in one stream, so the
   * document's operations go first, then the project's: an issue may name a markup the same edit
   * made, and nothing on a document names an issue.
   */
  private stampBatch(ops: readonly Operation[]): Operation[] {
    if (ops.length <= 1) return [...ops];
    /** The record an operation's batch must keep it with. */
    const recordOf = (op: Operation): string => {
      if (op.type === 'placement.create') return op.payload.markupId;
      if (op.type === 'status.transition') return op.payload.issueId;
      return (op.type.startsWith('placement.') ? own(this.view.placements, op.entityId)?.markupId : undefined) ?? op.entityId;
    };
    const ordered = documentFirst(ops);
    const cut = ordered.findIndex((op) => isProjectOp(op.type));
    const byStream = cut < 0 ? [ordered] : [ordered.slice(0, cut), ordered.slice(cut)];
    const out: Operation[] = [];
    for (const chunk of byStream.flatMap((part) => splitIntoBatches(part, recordOf))) {
      if (chunk.length === 1) {
        out.push(chunk[0]!);
      } else {
        const batchId = this.newId();
        for (const op of chunk) out.push({ ...op, batchId, batchSize: chunk.length });
      }
    }
    return out;
  }

  // ---- Undo / Redo execution --------------------------------------------------------------

  private async executeHistoryStep(kind: 'undo' | 'redo'): Promise<UndoResult> {
    if (this.destroyed) return { ok: false, reason: 'offline' };
    if (this.readOnly) return { ok: false, reason: 'forbidden' };
    const stack = kind === 'undo' ? this.undoStack : this.redoStack;
    const step = stack[stack.length - 1];
    if (!step) return { ok: false, reason: 'nothing' };
    if (step.permanent) {
      this.undoStack = this.undoStack.slice(0, -1);
      this.schedulePersist();
      this.notifyAll();
      return { ok: false, reason: 'permanent' };
    }

    // 1. Permission UI hint check on all touched markups.
    for (const check of step.checks) {
      if (check.kind === 'markup') {
        const projected = this.projectedMap.get(check.entityId);
        if (projected && !this.mayEdit(projected)) {
          return { ok: false, reason: 'forbidden' };
        }
      }
    }

    // An undo that deletes is a delete: what has been released since is not taken back.
    if (step.inverse.some((spec) => (spec.type === 'markup.delete' || spec.type === 'response.delete') && this.releaseHold(spec.entityId))) {
      return { ok: false, reason: 'forbidden' };
    }
    // Nor, without amendments, is it put somewhere else: moved to another page, or reshaped.
    if (this.movesHeldMarkup(step.inverse)) return { ok: false, reason: 'forbidden' };

    // 2. Local version check (all or nothing for a batch).
    if (!this.allChecksMatch(step.checks)) {
      // Permanently diverged: pop so the stack does not wedge, and report 'changed' (never silently skip).
      if (kind === 'undo') this.undoStack = this.undoStack.slice(0, -1);
      else this.redoStack = this.redoStack.slice(0, -1);
      this.schedulePersist();
      this.notifyAll();
      return { ok: false, reason: 'changed' };
    }

    // 3. Connection check: undo sends a new operation verified by the server.
    if (this._connection === 'revoked') return { ok: false, reason: 'forbidden' };
    if (this._connection !== 'connected' || !this.transport) {
      return { ok: false, reason: 'offline' };
    }

    // 4. Materialize fresh inverse operations (with current `basedOn` versions).
    const emitted = this.materializeUndoOps(step.inverse);
    if (!emitted) {
      if (kind === 'undo') this.undoStack = this.undoStack.slice(0, -1);
      else this.redoStack = this.redoStack.slice(0, -1);
      this.schedulePersist();
      this.notifyAll();
      return { ok: false, reason: 'changed' };
    }

    // 5. Optimistically apply every chunk; if any chunk fails locally, nothing is applied or sent.
    const res = applyUnits(this.view, emitted, this.optimisticContext());
    if (!res.ok) {
      if (kind === 'undo') this.undoStack = this.undoStack.slice(0, -1);
      else this.redoStack = this.redoStack.slice(0, -1);
      this.schedulePersist();
      this.notifyAll();
      return { ok: false, reason: 'changed' };
    }

    const opIds = new Set(emitted.map((o) => o.opId));
    for (const id of opIds) this.undoTrackedOpIds.add(id);
    const before: Record<string, RecordVersions> = {};
    for (const spec of step.inverse) {
      const record = recordIn(this.view, opKind(spec.type), spec.entityId);
      if (record) before[recordKey(opKind(spec.type), spec.entityId)] = { createdBy: record.createdBy, versions: record.versions };
    }

    this.pending = [...this.pending, ...emitted];
    this.view = res.state;
    this.refreshProjection();
    this.schedulePersist();
    this.notifyAll();

    return new Promise<UndoResult>((resolve) => {
      const deferred: DeferredUndo = {
        opIds,
        kind,
        step,
        emittedOps: emitted,
        before,
        sentOpIds: new Set(),
        refusedSourceOpIds: new Set(),
        refusal: null,
        epoch: this.historyEpoch,
        resolve,
      };
      this.pendingUndos.push(deferred);
      void this.flush();
    });
  }

  private allChecksMatch(checks: readonly UndoGroupCheck[]): boolean {
    const recordOf = (check: UndoGroupCheck): VersionedRecord | undefined => {
      const records: Readonly<Record<string, VersionedRecord>> =
        check.kind === 'markup'
          ? this.view.markups
          : check.kind === 'placement'
            ? this.view.placements
            : check.kind === 'response'
              ? this.view.responses
              : this.view.issues;
      return own(records, check.entityId);
    };
    // Someone who answered one of the step's replies has changed what it made: it is not undone over them.
    const stepReplies = new Set(checks.filter((c) => c.kind === 'response').map((c) => c.entityId));
    if (stepReplies.size) {
      for (const response of Object.values(this.view.responses)) {
        if (!response.deleted && response.inReplyTo !== null && stepReplies.has(response.inReplyTo) && !stepReplies.has(response.id)) return false;
      }
    }
    // Records this same step deleted: their other group checks still apply (undo restores first).
    const deletedByStep = new Set<string>();
    for (const check of checks) {
      if (check.group !== 'deleted') continue;
      const record = recordOf(check);
      if (record?.deleted && versionOf(record, 'deleted').op === check.expectedOpId) {
        deletedByStep.add(`${check.kind}:${check.entityId}`);
      }
    }

    for (const check of checks) {
      const record = recordOf(check);
      if (!record) return false;

      if (check.group === '*') {
        // A deleted record passes only if the delete was this step's own (its op is then allowed).
        const allowed = new Set<string>([check.expectedOpId, ...(check.revertedOpIds ?? [])]);
        if (!allowed.has(record.createdBy)) return false;
        for (const ver of Object.values(record.versions)) {
          if (!allowed.has(ver.op)) return false;
        }
      } else if (check.group === 'deleted') {
        if (versionOf(record, 'deleted').op !== check.expectedOpId) return false;
      } else {
        if (record.deleted && !deletedByStep.has(`${check.kind}:${check.entityId}`)) return false;
        if (versionOf(record, check.group).op !== check.expectedOpId) return false;
      }
    }
    return true;
  }

  private materializeUndoOps(specs: readonly UndoOpSpec[]): Operation[] | null {
    const now = this.clock();
    const raw: Operation[] = [];
    let simView = this.view;
    const ctx = this.optimisticContext();

    for (const spec of specs) {
      const opId = this.newId();
      let basedOn: Record<string, number | string> | undefined;

      if (spec.type === 'markup.patch') {
        const viewRec = own(simView.markups, spec.entityId);
        if (!viewRec || viewRec.deleted) return null;
        basedOn = {};
        for (const g of spec.groups) basedOn[g] = baseForGroup(viewRec, g);
      } else if (spec.type === 'placement.patch') {
        const viewRec = own(simView.placements, spec.entityId);
        if (!viewRec || viewRec.deleted) return null;
        basedOn = {};
        for (const g of spec.groups) basedOn[g] = baseForGroup(viewRec, g);
      } else if (spec.type === 'issue.patch') {
        const viewRec = own(simView.issues, spec.entityId);
        if (!viewRec || viewRec.deleted) return null;
        basedOn = {};
        for (const g of spec.groups) basedOn[g] = baseForGroup(viewRec, g);
      }

      let op = this.historyOp(spec, opId, basedOn, now);
      if (op.type === 'status.transition') {
        // Each transition is an event of its own, made only from the status the step left.
        const current = simView.laneStatus[op.payload.issueId]?.[this.laneId]?.status ?? null;
        if (current !== op.payload.from) return null;
        op = { ...op, entityId: this.newId() };
      }
      const sim = applyOp(simView, op, ctx);
      if (!sim.ok) return null;
      simView = sim.state;
      raw.push(op);
    }

    return this.stampBatch(raw);
  }

  /** The operation an undo or redo step's spec stands for. */
  private historyOp(spec: UndoOpSpec, opId: string, basedOn: Record<string, number | string> | undefined, now: number): Operation {
    return {
      opId,
      schemaVersion: PROTOCOL_VERSION,
      streamId: this.streamOf(spec.type),
      type: spec.type,
      entityId: spec.entityId,
      ...(basedOn ? { basedOn } : {}),
      payload: structuredClone(spec.payload),
      clientTime: now,
    } as Operation;
  }

  /**
   * Marks an undo/redo request as failed and takes its unsent ops out of the queue. What was sent
   * stays until the server answers it. The server's reason replaces one found locally. Returns
   * whether any op was taken out.
   */
  private refuseDeferredUndo(deferred: DeferredUndo, reason: ServerRejection, fromServer: boolean): boolean {
    if (!deferred.refusal || (fromServer && !deferred.refusal.fromServer)) deferred.refusal = { reason, fromServer };
    const before = this.pending.length;
    this.pending = this.pending.filter((o) => !deferred.opIds.has(o.opId) || deferred.sentOpIds.has(o.opId));
    return this.pending.length !== before;
  }

  /**
   * Completes each undo/redo request whose outcome is now known: a failed one once none of its ops
   * is waiting for an answer, any other once the server has confirmed all of them.
   */
  private settleDeferredUndos(): void {
    if (this.settling) return;
    this.settling = true;
    try {
      for (;;) {
        const done = this.pendingUndos.find((d) =>
          d.refusal
            ? !this.pending.some((o) => d.opIds.has(o.opId))
            : [...d.opIds].every((id) => this.confirmedOpIds.has(id)),
        );
        if (!done) return;
        this.completeDeferredUndo(done);
      }
    } finally {
      this.settling = false;
    }
  }

  private completeDeferredUndo(deferred: DeferredUndo): void {
    const idx = this.pendingUndos.indexOf(deferred);
    if (idx < 0) return;
    this.pendingUndos.splice(idx, 1);
    for (const id of deferred.opIds) this.undoTrackedOpIds.delete(id);

    if (!deferred.refusal) {
      // Pop from source stack.
      if (deferred.kind === 'undo') {
        this.undoStack = this.undoStack.filter((s) => s.id !== deferred.step.id);
      } else {
        this.redoStack = this.redoStack.filter((s) => s.id !== deferred.step.id);
      }

      // Build map of (kind:entityId:group) -> newly emitted opId.
      const emittedByGroup = new Map<string, string>();
      for (let i = 0; i < deferred.step.inverse.length; i++) {
        const spec = deferred.step.inverse[i]!;
        const op = deferred.emittedOps[i]!;
        const kind = opKind(spec.type);
        for (const g of spec.groups) emittedByGroup.set(`${kind}:${spec.entityId}:${g}`, op.opId);
      }

      // Advance earlier steps on the source stack whose expectedOpId was this step's preOpId,
      // so consecutive undos (and add -> edit -> undo edit -> undo add) chain seamlessly.
      const sourceStack = deferred.kind === 'undo' ? this.undoStack : this.redoStack;
      for (const check of deferred.step.checks) {
        if (!check.preOpId) continue;
        const newOpId = emittedByGroup.get(`${check.kind}:${check.entityId}:${check.group}`);
        if (!newOpId) continue;
        for (const earlier of sourceStack) {
          for (const ec of earlier.checks) {
            if (ec.kind !== check.kind || ec.entityId !== check.entityId) continue;
            if (ec.group === check.group && ec.expectedOpId === check.preOpId) {
              ec.expectedOpId = newOpId;
            } else if (ec.group === '*') {
              const allowed = new Set([ec.expectedOpId, ...(ec.revertedOpIds ?? [])]);
              if (allowed.has(check.preOpId)) {
                ec.revertedOpIds = [...(ec.revertedOpIds ?? []), newOpId];
              }
            }
          }
        }
      }

      // Push the complementary step onto the opposite stack.
      const reverseChecks: UndoGroupCheck[] = [];
      const seenReverse = new Set<string>();
      for (const fc of deferred.step.forwardChecks) {
        const key = `${fc.kind}:${fc.entityId}:${fc.group}`;
        if (seenReverse.has(key)) continue;
        seenReverse.add(key);
        const emittedOpId = emittedByGroup.get(key);
        if (!emittedOpId) continue;
        const origCheck = deferred.step.checks.find(
          (c) => c.kind === fc.kind && c.entityId === fc.entityId && (c.group === fc.group || c.group === '*'),
        );
        if (fc.created) {
          // The record was created by the step this one reverses: keep the "nobody else edited it"
          // check, now also allowing our own restore op.
          reverseChecks.push({
            kind: fc.kind,
            entityId: fc.entityId,
            group: '*',
            expectedOpId: fc.created.expectedOpId,
            preOpId: origCheck?.expectedOpId ?? null,
            revertedOpIds: [...fc.created.revertedOpIds, emittedOpId],
          });
          continue;
        }
        reverseChecks.push({
          kind: fc.kind,
          entityId: fc.entityId,
          group: fc.group,
          expectedOpId: emittedOpId,
          preOpId: origCheck?.expectedOpId ?? null,
        });
      }

      const reverseStep: UndoStep = {
        id: this.newId(),
        label: deferred.step.label,
        at: this.clock(),
        checks: reverseChecks,
        inverse: deferred.step.forward,
        forward: deferred.step.inverse,
        forwardChecks: deferred.step.checks.map((c): ForwardCheck =>
          c.group === '*'
            ? {
                kind: c.kind,
                entityId: c.entityId,
                group: 'deleted',
                created: { expectedOpId: c.expectedOpId, revertedOpIds: [...(c.revertedOpIds ?? [])] },
              }
            : { kind: c.kind, entityId: c.entityId, group: c.group },
        ),
        sourceOpIds: deferred.emittedOps.map((o) => o.opId),
      };

      if (deferred.kind === 'undo') {
        // A new edit made while this undo was in flight discards redo, as it would have if the
        // undo had finished first.
        if (deferred.epoch === this.historyEpoch) this.redoStack = [...this.redoStack, reverseStep];
      } else {
        this.undoStack = [...this.undoStack, reverseStep];
      }

      this._editCount += 1;
      this.schedulePersist();
      this.notifyAll();
      deferred.resolve({ ok: true });
      return;
    }

    // Rejected by the server, or stale on rebase. Take back whatever part of it already applied.
    const takenBack = this.rollBackPartialHistory(deferred);
    const reason: 'changed' | 'forbidden' = takenBack && deferred.refusal.reason.code === 'forbidden' ? 'forbidden' : 'changed';
    if (reason === 'changed') {
      // The step as it was asked for. One cut down since, because part of its edit was refused,
      // has not been tried yet and stays.
      if (deferred.kind === 'undo') {
        this.undoStack = this.undoStack.filter((s) => s !== deferred.step);
      } else {
        this.redoStack = this.redoStack.filter((s) => s !== deferred.step);
      }
    }
    this.schedulePersist();
    this.notifyAll();
    deferred.resolve({ ok: false, reason });
    void this.flush();
  }

  /**
   * For a refused undo/redo sent in several chunks: if some of them were committed, queues
   * compensating ops (the step's `forward` ops for the groups those chunks touched) so the request
   * as a whole has no effect, and points the version checks at those ops. Nothing changed since is
   * overwritten (see `planRollback`). Returns false if some of what was saved had to be left.
   */
  private rollBackPartialHistory(deferred: DeferredUndo): boolean {
    const committed = deferred.emittedOps.flatMap((op, i) => {
      const spec = deferred.step.inverse[i];
      return spec && this.confirmedOpIds.has(op.opId) ? [{ spec, opId: op.opId }] : [];
    });
    // What was saved of the edit being reversed: anything refused since must not be put back.
    const remaining = remainingStep(deferred.step, deferred.refusedSourceOpIds);
    if (!committed.length || !remaining) return true;

    const touched = new Set<string>();
    for (const { spec } of committed) {
      for (const g of spec.groups) touched.add(`${recordKey(opKind(spec.type), spec.entityId)}:${g}`);
    }
    const specs = remaining.forward.filter((s) =>
      s.groups.some((g) => touched.has(`${recordKey(opKind(s.type), s.entityId)}:${g}`)),
    );
    if (!specs.length) return true;

    const now = this.clock();
    const ctx = this.optimisticContext();
    const ownerOf = (spec: UndoOpSpec): string =>
      (opKind(spec.type) === 'placement' ? own(this.view.placements, spec.entityId)?.markupId : undefined) ?? spec.entityId;
    const plan = planRollback({
      specs,
      state: this.view,
      before: deferred.before,
      saved: committed,
      checks: remaining.checks,
      refused: deferred.refusedSourceOpIds,
      ownerOf,
      build: (spec, basedOn) => this.historyOp(spec, this.newId(), basedOn, now),
      apply: (state, op) => applyOp(state, op, ctx),
    });
    const ops = this.stampBatch(plan.ops.map((planned) => planned.op));
    const res = applyUnits(this.view, ops, ctx);
    if (!res.ok || plan.skipped.size) this._lastError = 'Part of an undo was applied and could not be taken back';
    if (!res.ok) return false;

    this.pending = [...this.pending, ...ops];
    this.view = res.state;
    repointChecks(
      [...this.undoStack, ...this.redoStack],
      remaining.checks,
      plan.ops,
      committed.filter(({ spec }) => !plan.skipped.has(ownerOf(spec))),
    );
    this.refreshProjection();
    return !plan.skipped.size;
  }

  /**
   * Called when the connection drops. Undo/redo requests that never left the client are cancelled
   * (`offline`). Requests already sent may have been committed: their ops stay queued (resent with
   * the same opIds) and the request completes when the server confirms or refuses them.
   */
  private failInFlightUndos(reason: 'offline' | 'forbidden'): void {
    const active = this.pendingUndos.filter((d) => reason === 'forbidden' || !d.sentOpIds.size);
    if (!active.length) return;
    this.pendingUndos = this.pendingUndos.filter((d) => !active.includes(d));
    for (const d of active) {
      for (const id of d.opIds) this.undoTrackedOpIds.delete(id);
      // Drop unacknowledged undo ops so they don't silently execute later after reporting failure.
      this.pending = this.pending.filter((o) => !d.opIds.has(o.opId));
      d.resolve({ ok: false, reason });
    }
    this.rebaseAndProject();
    this.schedulePersist();
    this.notifyAll();
  }

  // ---- Incoming transport messages --------------------------------------------------------

  private attachTransport(transport: SyncTransport): void {
    if (this.unsubTransportMessage) this.unsubTransportMessage();
    if (this.unsubTransportState) this.unsubTransportState();
    this.transport = transport;
    this.unsubTransportMessage = transport.onMessage((msg) => this.handleMessage(msg));
    this.unsubTransportState = transport.onStateChange((state) => this.handleTransportState(state));
  }

  private handleTransportState(state: TransportState): void {
    if (this.destroyed) return;
    if (state === 'disconnected') {
      // An undo already sent keeps waiting: it is resent on reconnect and settles on the answer.
      this.inFlightOpIds.clear();
      this.failInFlightUndos('offline');
      if (this._connection !== 'revoked' && this._connection !== 'update_required') {
        this.setConnection('disconnected');
      }
    } else if (state === 'connecting') {
      if (this._connection !== 'revoked' && this._connection !== 'update_required') {
        this.setConnection(this.cursor ? 'reconnecting' : 'connecting');
      }
    }
  }

  private handleMessage(msg: ServerMessage): void {
    if (this.destroyed) return;

    switch (msg.type) {
      case 'welcome': {
        if (!msg.protocol.ok) {
          this._lastError = msg.protocol.reason;
          if (msg.protocol.reason === 'client_too_old') {
            this.setConnection('update_required');
          } else {
            this.setConnection('disconnected');
          }
          return;
        }
        // Only a successful welcome lifts a revocation.
        if (this.revoked) {
          this.revoked = false;
          this.notify();
        }
        if (msg.snapshot) {
          this.applySnapshot(msg.snapshot.state, msg.snapshot.cursor, msg.snapshot.appliedOpIds);
        }
        if (msg.events?.length) {
          for (const ev of msg.events) this.applyServerEvent(ev, false);
          this.rebaseAndProject();
        }
        if (msg.cursor) this.cursor = msg.cursor;
        this.setConnection('connected');
        this.schedulePersist();
        this.notifyAll();
        void this.flush();
        return;
      }

      case 'snapshot': {
        this.applySnapshot(msg.state, msg.cursor, msg.appliedOpIds);
        this.schedulePersist();
        this.notifyAll();
        void this.flush();
        return;
      }

      case 'ack': {
        this.handleAck(msg);
        return;
      }

      case 'reject': {
        this.handleReject(msg);
        return;
      }

      case 'event': {
        this.applyServerEvent(msg.event, true);
        this.schedulePersist();
        this.notifyAll();
        return;
      }

      case 'cursor': {
        this.cursor = msg.cursor;
        this.schedulePersist();
        return;
      }

      case 'revoked': {
        this.handleRevoked(msg.reason);
        return;
      }
    }
  }

  private applySnapshot(state: OpsState, cursor: string, appliedOpIds?: readonly string[]): void {
    this.confirmed = structuredClone(state);
    this.cursor = cursor;
    const alreadyApplied = new Set<string>(appliedOpIds ?? []);
    // Also detect any pending opIds already baked into records in the snapshot.
    for (const rec of [...Object.values(state.markups), ...Object.values(state.placements), ...Object.values(state.issues), ...Object.values(state.responses)]) {
      alreadyApplied.add(rec.createdBy);
      for (const v of Object.values(rec.versions)) alreadyApplied.add(v.op);
    }
    // What was known before is dropped: a server put back to a backup may be sent one of those
    // operations again, and its event must then be applied. An undo or redo still waiting keeps its
    // own, which later changes may have left nothing in the snapshot to show.
    const awaited = this.pendingUndos.flatMap((d) => [...d.opIds]).filter((id) => this.confirmedOpIds.has(id));
    this.confirmedOpIds = new Set([...alreadyApplied, ...awaited]);
    this.dropAppliedFromInbox();

    // Drop any pending ops that are already reflected in the snapshot.
    const newlyConfirmed = this.pending.filter((o) => alreadyApplied.has(o.opId));
    if (newlyConfirmed.length) {
      this.pending = this.pending.filter((o) => !alreadyApplied.has(o.opId));
      for (const op of newlyConfirmed) this.inFlightOpIds.delete(op.opId);
    }

    this.rebaseAndProject();
  }

  private handleAck(msg: Extract<ServerMessage, { type: 'ack' }>): void {
    const opIdSet = new Set(msg.opIds);
    const matchingPending = this.pending.filter((o) => opIdSet.has(o.opId));
    for (const id of msg.opIds) this.inFlightOpIds.delete(id);

    // Idempotent: skip re-applying if already confirmed (e.g. duplicate ack or echoed event arrived first).
    const unapplied = matchingPending.filter((o) => !this.confirmedOpIds.has(o.opId));
    if (unapplied.length) {
      const ctx: ApplyContext = {
        actor: msg.actor,
        laneId: msg.laneId,
        now: msg.serverTime,
        ...(this.statuses ? { statuses: this.statuses } : {}),
      };
      this.applyConfirmedUnit(unapplied, ctx);
    }
    for (const id of msg.opIds) this.confirmedOpIds.add(id);
    this.cursor = msg.cursor;
    this.pending = this.pending.filter((o) => !opIdSet.has(o.opId));

    // Also completes an undo/redo request this was the last answer for.
    this.rebaseAndProject();
    this.schedulePersist();
    this.notifyAll();
    void this.flush();
  }

  private handleReject(msg: Extract<ServerMessage, { type: 'reject' }>): void {
    const opIdSet = new Set(msg.opIds);
    for (const id of msg.opIds) this.inFlightOpIds.delete(id);
    // A refusal of what is already saved says nothing about it, such as of a copy resent with
    // different content while the first sending was still being committed. What was built on it stands.
    if (msg.opIds.every((id) => this.confirmedOpIds.has(id))) {
      void this.flush();
      return;
    }

    const matchingPending = this.pending.filter((o) => opIdSet.has(o.opId));
    this.pending = this.pending.filter((o) => !opIdSet.has(o.opId));

    // A refused chunk fails its whole undo/redo request, whose ops never go to the inbox.
    const deferred = this.pendingUndos.find((d) => msg.opIds.some((id) => d.opIds.has(id)));
    if (deferred) this.refuseDeferredUndo(deferred, msg.reason, true);

    if (!deferred && matchingPending.length) {
      const id = matchingPending[0]!.batchId ?? matchingPending[0]!.opId;
      if (!this.inbox.some((e) => e.id === id)) {
        this.pushInbox({
          id,
          ops: matchingPending,
          reason: msg.reason,
          rejectedAt: this.clock(),
          label: this.labelOps(matchingPending),
        });
      }
      this.dropInvalidatedUndoSteps(opIdSet);
    }

    // Rebase remaining pending ops, cascading any dependent ops to the inbox.
    this.rebaseAndProject(opIdSet, matchingPending);
    this.schedulePersist();
    this.notifyAll();
    void this.flush();
  }

  private applyServerEvent(event: ServerEvent, shouldRebase: boolean): void {
    const unapplied = event.ops.filter((o) => !this.confirmedOpIds.has(o.opId));
    const eventOpIds = new Set(event.ops.map((o) => o.opId));

    if (unapplied.length) {
      const ctx: ApplyContext = {
        actor: event.actor,
        laneId: event.laneId,
        now: event.serverTime,
        ...(this.statuses ? { statuses: this.statuses } : {}),
      };
      this.applyConfirmedUnit(unapplied, ctx);
      for (const op of unapplied) this.confirmedOpIds.add(op.opId);
      this.dropAppliedFromInbox();
    }

    this.cursor = event.cursor;

    // If this event includes any of our own pending ops (e.g. catch-up after a lost ack), clear them.
    const hadPending = this.pending.some((o) => eventOpIds.has(o.opId));
    if (hadPending) {
      this.pending = this.pending.filter((o) => !eventOpIds.has(o.opId));
      for (const id of eventOpIds) this.inFlightOpIds.delete(id);
    }

    if (shouldRebase) this.rebaseAndProject();
  }

  private applyConfirmedUnit(ops: readonly (Operation | ServerEvent['ops'][number])[], ctx: ApplyContext): void {
    if (ops.length === 1 && ops[0]!.batchId === undefined) {
      const res = applyOp(this.confirmed, ops[0]!, ctx);
      if (res.ok) this.confirmed = res.state;
      return;
    }
    const res = applyBatch(this.confirmed, ops, ctx);
    if (res.ok) {
      this.confirmed = res.state;
      return;
    }
    // Fallback: apply individually if an event carried unbatched ops together.
    let state = this.confirmed;
    for (const op of ops) {
      const r = applyOp(state, op, ctx);
      if (r.ok) state = r.state;
    }
    this.confirmed = state;
  }

  private handleRevoked(reason?: string): void {
    this._lastError = reason ?? 'Access removed';
    this.inFlightOpIds.clear();
    this.failInFlightUndos('forbidden');

    // Preserve any remaining local pending work in the rejected inbox so the user can export it.
    for (const unit of groupPendingUnits(this.pending)) {
      const id = unit[0]!.batchId ?? unit[0]!.opId;
      if (!this.inbox.some((e) => e.id === id)) {
        this.pushInbox({
          id,
          ops: unit,
          reason: { code: 'forbidden', ...(reason ? { message: reason } : {}) },
          rejectedAt: this.clock(),
          label: this.labelOps(unit),
        });
      }
    }

    // Clear cached document state apart from the rejected inbox.
    this.pending = [];
    this.confirmed = emptyState();
    this.view = emptyState();
    this.cursor = null;
    this.confirmedOpIds.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.clearSetup();
    this.refreshProjection();
    this.revoked = true;
    this.setConnection('revoked');
    this.schedulePersist();
    this.notifyAll();
  }

  // ---- Rebase, projection & persistence ---------------------------------------------------

  private rebaseAndProject(
    previouslyRejected?: ReadonlySet<string>,
    refusedOps?: readonly Operation[],
  ): void {
    const out = rebasePending({
      confirmed: this.confirmed,
      pending: this.pending,
      ctx: this.optimisticContext(),
      now: this.clock(),
      labelOf: (ops) => this.labelOps(ops),
      previouslyRejected,
      refusedOps,
      held: new Set(this.pendingUndos.flatMap((d) => [...d.sentOpIds])),
      awaitingServer: this.inFlightOpIds,
    });
    this.view = out.viewState;
    this.pending = out.kept;

    if (out.rejected.length) {
      for (const id of out.rejectedOpIds) this.inFlightOpIds.delete(id);

      // An undo's own operations are reported to its caller, never to the inbox; check that before
      // settling the undo below, which stops tracking them.
      for (const entry of out.rejected) {
        if (entry.ops.every((o) => this.undoTrackedOpIds.has(o.opId))) continue;
        if (!this.inbox.some((e) => e.id === entry.id)) this.pushInbox(entry);
      }

      this.dropInvalidatedUndoSteps(out.rejectedOpIds);

      // An undo/redo with an unsent op that went stale has failed.
      let dropped = false;
      for (const d of this.pendingUndos) {
        const stale = [...d.opIds].some((id) => out.rejectedOpIds.has(id) && !d.sentOpIds.has(id));
        if (stale && this.refuseDeferredUndo(d, { code: 'conflict', conflicts: [] }, false)) dropped = true;
      }
      // Other unsent ops of it were just applied to the view, so work the view out again without them.
      if (dropped) {
        this.rebaseAndProject();
        return;
      }
    }

    this.refreshProjection();
    this.settleDeferredUndos();
  }

  private dropInvalidatedUndoSteps(rejectedOpIds: ReadonlySet<string>): void {
    if (!rejectedOpIds.size) return;
    for (const d of this.pendingUndos) {
      for (const id of d.step.sourceOpIds) if (rejectedOpIds.has(id)) d.refusedSourceOpIds.add(id);
    }
    this.undoStack = this.undoStack.flatMap((step) => remainingStep(step, rejectedOpIds) ?? []);
  }

  /** The markups shown here at a position carried from an earlier revision that nobody has confirmed. */
  suggestedPlacements(): ReadonlySet<string> {
    return new Set([...this.placementByMarkup].filter(([, p]) => p.state === 'suggested').map(([markupId]) => markupId));
  }

  /**
   * The markups whose position on this revision nobody has confirmed: those suggested, and those
   * recorded as not found here. Anything that writes the document out as fact leaves them out.
   */
  unconfirmedPlacements(): ReadonlySet<string> {
    return new Set(
      Object.values(this.view.placements)
        .filter((p) => !p.deleted && p.revisionId === this.revisionId && p.state !== 'confirmed')
        .map((p) => p.markupId),
    );
  }

  private refreshProjection(): void {
    const projected = projectMarkups(this.view, {
      revisionId: this.revisionId,
      pages: this.pages,
      laneId: this.laneId,
      resolveAuthor: this.resolveAuthor,
      statuses: this.statuses,
    });
    this.projectedList = projected.markups;
    this.projectedMap = projected.byId;
    this.placementByMarkup = projected.placementByMarkupId;
    this.hasConnectors = this.projectedList.some((m) => m.type === 'connector');
  }

  private pushInbox(entry: InboxEntry): void {
    this.inbox = [...this.inbox, entry];
  }

  /**
   * Removes inbox entries the server turns out to have applied. When access is removed, work whose
   * acknowledgement had not arrived goes to the inbox although the server may already have
   * accepted it; once the server's state shows it was applied, the entry would be wrong.
   */
  private dropAppliedFromInbox(): void {
    if (!this.inbox.length) return;
    const kept = this.inbox.filter((e) => !e.ops.every((o) => this.confirmedOpIds.has(o.opId)));
    if (kept.length !== this.inbox.length) this.inbox = kept;
  }

  private optimisticContext(): ApplyContext {
    return {
      actor: this.actor,
      laneId: this.laneId,
      now: this.clock(),
      ...(this.statuses ? { statuses: this.statuses } : {}),
    };
  }

  private labelOps(ops: readonly Operation[]): string {
    return this.changeLabel(summarizeOps(ops));
  }

  private requirePageId(pageIndex: number): string {
    const pageId = this.pages[pageIndex];
    if (!pageId) throw new RangeError(`No page id mapped for pageIndex ${pageIndex}`);
    return pageId;
  }

  private applySetup(setup: Partial<PersistedSetup>): void {
    if (setup.scales) this.scaleSnapshot = structuredClone(setup.scales);
    if (setup.viewports) this.viewportSnapshot = structuredClone(setup.viewports);
    if (setup.sheets) this.sheetSnapshot = structuredClone(setup.sheets);
    if (setup.columnSet) {
      this.columnSnapshot = {
        columns: structuredClone(setup.columnSet.columns),
        statuses: setup.columnSet.statuses.length ? structuredClone(setup.columnSet.statuses) : DEFAULT_STATUSES,
      };
      this.customColumnSet = true;
    }
  }

  private clearSetup(): void {
    this.scaleSnapshot = {};
    this.viewportSnapshot = [];
    this.sheetSnapshot = {};
    this.columnSnapshot = DEFAULT_COLUMN_SET;
    this.customColumnSet = false;
  }

  private snapshotForPersist(): PersistedSyncState {
    // Undo/redo ops that never left the client are not persisted, so a crash before sending leaves
    // the step cleanly retryable. Sent ones are kept (with a marker) because the server may have
    // committed them; they resend with the same opIds and complete the step on reconnect.
    const sentHistory = this.pendingUndos.filter((d) => d.sentOpIds.size);
    const keep = new Set(sentHistory.flatMap((d) => [...d.opIds]));
    const persistPending = this.pending.filter((o) => !this.undoTrackedOpIds.has(o.opId) || keep.has(o.opId));
    const state: PersistedSyncState = {
      formatVersion: 1,
      confirmed: structuredClone(this.confirmed),
      cursor: this.cursor,
      pending: structuredClone(persistPending),
      inbox: structuredClone(this.inbox),
      undoStack: structuredClone(this.undoStack),
      redoStack: structuredClone(this.redoStack),
      confirmedOpIds: [...this.confirmedOpIds],
      setup: {
        scales: structuredClone(this.scaleSnapshot) as Record<number, Scale>,
        viewports: structuredClone(this.viewportSnapshot),
        sheets: structuredClone(this.sheetSnapshot) as Record<number, SheetInfo>,
        columnSet: this.customColumnSet ? structuredClone(this.columnSnapshot) : null,
      },
    };
    if (sentHistory.length) {
      state.history = sentHistory.map((d) => ({
        kind: d.kind,
        stepId: d.step.id,
        step: structuredClone(d.step),
        emittedOps: structuredClone(d.emittedOps),
        before: structuredClone(d.before),
        sentOpIds: [...d.sentOpIds],
        refusedSourceOpIds: [...d.refusedSourceOpIds],
        ...(d.refusal ? { refusal: structuredClone(d.refusal) } : {}),
      }));
    }
    if (this.revoked) {
      // Keep only the rejected inbox (the user's own unsynced work) and the revoked flag.
      delete state.setup;
      state.revoked = true;
    }
    return state;
  }

  /**
   * Queues a save of the latest state. Saves run one at a time and coalesce: a save queued while
   * another runs snapshots the state when it starts. A failed save is reported in `lastError` and
   * never stops later saves.
   */
  private schedulePersist(): void {
    if (!this.persistence || this.destroyed || this.persistQueued) return;
    this.persistQueued = true;
    const persistence = this.persistence;
    const key = this.key;
    const link = this.persistChain
      .catch(() => undefined)
      .then(() => {
        this.persistQueued = false;
        return persistence.save(key, this.snapshotForPersist());
      });
    this.persistChain = link;
    link.then(
      () => {
        if (this.persistError === null) return;
        if (this._lastError === this.persistError) this._lastError = null;
        this.persistError = null;
        this.notifySync();
      },
      (err: unknown) => {
        this.persistError = `Could not save local changes: ${err instanceof Error ? err.message : String(err)}`;
        this._lastError = this.persistError;
        this.notifySync();
      },
    );
  }

  private setConnection(next: ConnectionState): void {
    if (this._connection === next) return;
    this._connection = next;
    this.notifySync();
    if (next === 'revoked') this.notify();
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }

  private notifySync(): void {
    for (const l of [...this.syncListeners]) l();
  }

  private notifyAll(): void {
    this.notify();
    this.notifySync();
  }
}

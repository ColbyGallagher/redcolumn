import { MAX_BATCH_SIZE, type Actor, type Operation, type ProtocolRange } from '@nb/ops';
import type { PointerPlace, PresenceUser, ServerFrame, ServerMessage, ServerRejection } from '@nb/sync';
import type { Kysely } from 'kysely';
import type pg from 'pg';
import type { Logger } from 'pino';
import type { Broadcaster } from './broadcaster.ts';
import { loadReleasedOnStream, maySee, resolveDocumentAccess, sameSight, statusRules, type DocumentAccess } from './documentAccess.ts';
import type { Database } from './db.ts';
import type { OpPipeline, PipelineRejection } from './pipeline.ts';
import { Allowance, parsePointer, PointerOutbox, PointerThrottle } from './pointerRelay.ts';
import { CursorSealer, ensureReaderRole, eventsBetween, readFeed, type FeedPosition, type FeedUnit } from './syncFeed.ts';

/*
 * The live side of open documents. Each open document on each connection has its own queue, so
 * everything it is sent goes out in order: a committed change, to the document's stream or its
 * project's, only wakes the queue, which then reads what is new through row-level security. A
 * client therefore sees another person's change before the answer to an operation of its own that
 * lost to it.
 */

/** The most document streams one connection may have open. */
const MAX_OPEN_STREAMS = 32;
const MAX_PAGE_INDEX = 1_000_000;
/** How far a client's cursor may trail what was read for it before it is sent a newer one. */
export const MAX_UNREPORTED_EVENTS = 100;

export interface SyncHubOptions {
  db: Kysely<Database>;
  pool: pg.Pool;
  pipeline: OpPipeline;
  broadcaster: Broadcaster;
  logger: Logger;
  cursors?: CursorSealer;
  /** How a stream is read. Defaults to `readFeed`; tests use it to delay or fail a read. */
  feedReader?: typeof readFeed;
}

export interface SyncConnection {
  id: string;
  user: { id: string; name: string };
  send: (frame: ServerFrame) => void;
  /** Ends the connection in a way the client takes as "connect again". */
  close: () => void;
  /** For a connection that can be sent pointers: what still waits to go out on it, in bytes. */
  pointerBacklog?: () => number | null;
}

interface Subscription {
  streamId: string;
  access: DocumentAccess;
  /** The position everything up to has been delivered. */
  last: FeedPosition;
  /** The position of the newest cursor the client was sent: where it would carry on from. */
  told: FeedPosition;
  delivered: number;
  /** The `access` frame last sent, as text, so it is sent again only when it changes. */
  toldRules?: string;
  /** Operations sent on this connection that have not been answered. */
  awaiting: Set<string>;
  queue: Promise<void>;
  pumpQueued: boolean;
  closed: boolean;
  unsubscribe: () => void;
  pageIndex: number | null;
  /** Others were last told of a pointer here, so they are to be told when it goes. */
  pointing: boolean;
}

interface Watcher {
  connection: SyncConnection;
  pointers: PointerOutbox;
}

function toServerRejection(rejection: PipelineRejection, opId: string): ServerRejection {
  switch (rejection.code) {
    case 'op_id_conflict':
      return { code: 'op_id_reused', opId };
    case 'payload_too_large':
    case 'unsupported_operation':
      return { code: 'invalid', message: rejection.message };
    default:
      return rejection;
  }
}

export class SyncHub {
  private readonly options: SyncHubOptions;
  private readonly cursors: CursorSealer;
  /** Open subscriptions by stream, for presence and pointers. */
  private readonly watchers = new Map<string, Map<Subscription, Watcher>>();
  private readonly sessions = new Set<SyncSession>();
  private roleReady: Promise<void> | null = null;
  /** Reads and writes still running, so shutdown can wait for them. */
  private readonly running = new Set<Promise<unknown>>();

  constructor(options: SyncHubOptions) {
    this.options = options;
    this.cursors = options.cursors ?? new CursorSealer();
  }

  createSession(connection: SyncConnection): SyncSession {
    const session = new SyncSession(this, connection);
    this.sessions.add(session);
    return session;
  }

  /** Checks every open stream's access now: after a membership or role change, and on a timer. */
  async revalidate(): Promise<void> {
    await this.track(Promise.all([...this.sessions].map((session) => session.revalidate())));
  }

  /** @internal */
  track<T>(work: Promise<T>): Promise<T> {
    this.running.add(work);
    const done = () => void this.running.delete(work);
    work.then(done, done);
    return work;
  }

  /** Ends every session and waits for work already running, so the database can be closed after. */
  async close(): Promise<void> {
    for (const session of [...this.sessions]) session.dispose();
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  /** @internal */
  forget(session: SyncSession): void {
    this.sessions.delete(session);
  }

  /** @internal */
  ready(): Promise<void> {
    this.roleReady ??= ensureReaderRole(this.options.pool).catch((err) => {
      this.roleReady = null;
      throw err;
    });
    return this.roleReady;
  }

  /** @internal */
  get deps(): SyncHubOptions & { cursors: CursorSealer; feedReader: typeof readFeed } {
    return { ...this.options, cursors: this.cursors, feedReader: this.options.feedReader ?? readFeed };
  }

  /** @internal */
  watch(sub: Subscription, watcher: Watcher): void {
    let set = this.watchers.get(sub.streamId);
    if (!set) {
      set = new Map();
      this.watchers.set(sub.streamId, set);
    }
    set.set(sub, watcher);
  }

  /** @internal */
  unwatch(sub: Subscription): void {
    const set = this.watchers.get(sub.streamId);
    const left = set?.get(sub);
    if (!set || !left) return;
    set.delete(sub);
    left.pointers.forgetStream(sub.streamId);
    for (const { pointers } of set.values()) pointers.forgetSender(sub.streamId, left.connection.id);
    if (!set.size) this.watchers.delete(sub.streamId);
    this.announcePresence(sub.streamId);
  }

  /** Tells everyone on a stream who else has it open, as far as each may see them (`maySee`). @internal */
  announcePresence(streamId: string): void {
    const set = this.watchers.get(streamId);
    if (!set) return;
    for (const [viewer, { connection }] of set) {
      const users: PresenceUser[] = [];
      for (const [other, { connection: otherConnection }] of set) {
        if (!maySee(viewer.access, other.access)) continue;
        users.push({
          connectionId: otherConnection.id,
          userId: otherConnection.user.id,
          name: otherConnection.user.name,
          pageIndex: other.pageIndex,
        });
      }
      connection.send({ type: 'presence', streamId, users });
    }
  }

  /**
   * Passes a pointer on to those who see its owner in presence, other than the owner's own windows,
   * which do not show it. @internal
   */
  relayPointer(sub: Subscription, from: SyncConnection, at: PointerPlace | null): void {
    const set = this.watchers.get(sub.streamId);
    if (!set?.has(sub)) return;
    for (const [viewer, { connection, pointers }] of set) {
      if (!maySee(viewer.access, sub.access) || connection.user.id === from.user.id) continue;
      if ((connection.pointerBacklog?.() ?? null) === null) continue;
      pointers.put(sub.streamId, from.id, at);
    }
  }

  /**
   * After what a subscription may see, or who may see it, changed from `was`: a pointer that one of
   * two can no longer see is taken from their screen, in place of any move still on its way there,
   * and everyone is told again who is here. @internal
   */
  sightChanged(sub: Subscription, was: DocumentAccess): void {
    const set = this.watchers.get(sub.streamId);
    const own = set?.get(sub);
    if (!set || !own) return;
    const gone = (to: Watcher, from: Watcher) => {
      if ((to.connection.pointerBacklog?.() ?? null) === null) return;
      to.pointers.put(sub.streamId, from.connection.id, null);
    };
    for (const [other, watcher] of set) {
      if (other === sub) continue;
      if (sub.pointing && maySee(other.access, was) && !maySee(other.access, sub.access)) gone(watcher, own);
      if (other.pointing && maySee(was, other.access) && !maySee(sub.access, other.access)) gone(own, watcher);
    }
    this.announcePresence(sub.streamId);
  }
}

export class SyncSession {
  private readonly hub: SyncHub;
  private readonly connection: SyncConnection;
  private readonly subscriptions = new Map<string, Subscription>();
  private disposed = false;
  private readonly pointers: PointerOutbox;
  /** This connection's own allowance for pointer moves, apart from everything else it sends. */
  private readonly moves = new PointerThrottle<Subscription>(new Allowance(), (sub, at) => {
    sub.pointing = true;
    this.hub.relayPointer(sub, this.connection, at);
  });

  constructor(hub: SyncHub, connection: SyncConnection) {
    this.hub = hub;
    this.connection = connection;
    this.pointers = new PointerOutbox({ send: connection.send, backlog: () => connection.pointerBacklog?.() ?? 0 });
  }

  /**
   * Adds `task` to a stream's queue. A task still running when its subscription ends must send
   * nothing and register nothing: it asks `gone` after each wait. A failed task ends the
   * connection (`fail`).
   */
  private enqueue(sub: Subscription, task: () => Promise<void>): Promise<void> {
    sub.queue = sub.queue.then(async () => {
      if (this.gone(sub)) return;
      try {
        await task();
      } catch (err) {
        this.hub.deps.logger.error({ err, streamId: sub.streamId, userId: this.connection.user.id }, 'Sync stream failed');
        if (!this.gone(sub)) this.fail(sub.streamId);
      }
    });
    return this.hub.track(sub.queue);
  }

  /** Whether the subscription ended: the stream or the socket closed, or access went. */
  private gone(sub: Subscription): boolean {
    return sub.closed || this.disposed;
  }

  /**
   * For a stream that can no longer be kept up to date, such as after a failed read. Leaving the
   * socket open would show the client as synced while it received nothing, so the connection ends:
   * the client shows it is not synced, connects again and resends what was not answered.
   */
  private fail(streamId: string): void {
    this.connection.send({ type: 'error', code: 'internal_error', streamId });
    this.dispose();
    this.connection.close();
  }

  /** Tells the client what it may do, when that is not what it was last told. */
  private async sendAccess(sub: Subscription): Promise<void> {
    const released = await loadReleasedOnStream(this.hub.deps.db, sub.access, sub.streamId);
    if (!this.gone(sub)) this.tellAccess(sub, released);
  }

  private tellAccess(sub: Subscription, released: string[]): void {
    const role = sub.access.role;
    const rules = {
      ...statusRules(sub.access),
      ...(released.length ? { released: { ids: released, amend: sub.access.allowAmendmentWhileOpen } } : {}),
    };
    const told = JSON.stringify([role, rules]);
    if (told === sub.toldRules) return;
    sub.toldRules = told;
    this.connection.send({ type: 'access', streamId: sub.streamId, role, rules });
  }

  private message(sub: Subscription, message: ServerMessage): void {
    this.connection.send({ type: 'sync', streamId: sub.streamId, message });
  }

  /** A cursor to send to the client. */
  private cursor(sub: Subscription, position: FeedPosition): string {
    sub.told = position;
    return this.hub.deps.cursors.seal(sub.streamId, this.connection.user.id, position);
  }

  private drop(sub: Subscription): void {
    if (sub.closed) return;
    sub.closed = true;
    sub.unsubscribe();
    this.moves.forget(sub);
    if (this.subscriptions.get(sub.streamId) === sub) this.subscriptions.delete(sub.streamId);
    this.hub.unwatch(sub);
  }

  private revoke(sub: Subscription): void {
    this.message(sub, { type: 'revoked', reason: 'Access removed' });
    this.drop(sub);
  }

  /** Refuses a stream this user may not open. The same answer whether or not it exists. */
  private deny(streamId: string): void {
    this.connection.send({ type: 'sync', streamId, message: { type: 'revoked', reason: 'No access' } });
  }

  async open(streamId: string, cursor: string | null, pendingOpIds: readonly string[], protocol: ProtocolRange & { version: number }): Promise<void> {
    const { db, broadcaster, cursors } = this.hub.deps;
    const userId = this.connection.user.id;
    const previous = this.subscriptions.get(streamId);
    if (previous) this.drop(previous);
    if (this.subscriptions.size >= MAX_OPEN_STREAMS) {
      this.connection.send({ type: 'error', code: 'too_many_streams', streamId });
      return;
    }
    await this.hub.ready();
    const access = await resolveDocumentAccess(db, userId, streamId);
    if (!access || this.disposed) {
      if (!this.disposed) this.deny(streamId);
      return;
    }
    const sub: Subscription = {
      streamId,
      access,
      // Both are set by the first read, before anything is read from them or sealed.
      last: { document: 0, project: 0, sight: '' },
      told: { document: 0, project: 0, sight: '' },
      delivered: 0,
      awaiting: new Set(),
      queue: Promise.resolve(),
      pumpQueued: false,
      closed: false,
      unsubscribe: () => undefined,
      pageIndex: null,
      pointing: false,
    };
    this.subscriptions.set(streamId, sub);
    // Listen before reading, so nothing committed in between is missed. Issues are on the project's
    // stream, which has the project's id.
    const listening = [streamId, access.projectId].map((id) => broadcaster.subscribe(id, () => this.wake(sub)));
    sub.unsubscribe = () => listening.forEach((stop) => stop());

    await this.enqueue(sub, async () => {
      const after = cursor === null ? null : cursors.open(cursor, streamId, userId);
      const feed = await this.hub.deps.feedReader(db, userId, streamId, after, pendingOpIds);
      // A large document takes a while: by now the socket may have closed, or access gone.
      if (this.gone(sub)) return;
      if (feed.kind === 'denied') {
        this.revoke(sub);
        return;
      }
      sub.access = feed.access;
      sub.last = feed.head;
      // Read before anything is sent, so that the welcome and what may be done go out together.
      const released = await loadReleasedOnStream(db, sub.access, streamId);
      if (this.gone(sub)) return;
      const negotiated = { ok: true, version: protocol.version } as const;
      if (feed.kind === 'snapshot') {
        this.message(sub, {
          type: 'welcome',
          protocol: negotiated,
          snapshot: { state: feed.state, cursor: this.cursor(sub, feed.head), appliedOpIds: feed.appliedOpIds },
        });
      } else {
        const events = feed.units.map((unit) => this.event(sub, unit));
        // The cursor is for all that was read, which can be more than the events hold, so that the
        // next reconnect does not look through the rest again (see `pump`).
        this.message(sub, { type: 'welcome', protocol: negotiated, events, cursor: this.cursor(sub, feed.head) });
      }
      this.tellAccess(sub, released);
      this.hub.watch(sub, { connection: this.connection, pointers: this.pointers });
      this.hub.announcePresence(streamId);
    });
  }

  private actorOf(unit: FeedUnit): Actor {
    return { userId: unit.actorId, partyId: null, groupId: null };
  }

  private event(sub: Subscription, unit: FeedUnit) {
    sub.delivered += 1;
    return {
      ops: unit.ops,
      seq: sub.delivered,
      cursor: this.cursor(sub, unit.position),
      serverTime: unit.serverTime,
      actor: this.actorOf(unit),
      laneId: sub.access.laneId,
    };
  }

  private wake(sub: Subscription): void {
    if (sub.pumpQueued || sub.closed) return;
    sub.pumpQueued = true;
    void this.enqueue(sub, async () => {
      sub.pumpQueued = false;
      await this.pump(sub);
    });
  }

  /**
   * Delivers what is new on the stream: an `ack` for this connection's own operations, an `event`
   * otherwise. A reader too far behind gets a snapshot, which says which of the operations it is
   * waiting on were accepted: some, such as a status change, leave nothing else to know them by.
   */
  private async pump(sub: Subscription): Promise<void> {
    const { db } = this.hub.deps;
    // An id is awaited from before its write can commit until this queue answers it, so those
    // awaited once the read's snapshot exists include every one of them the snapshot holds.
    const feed = await this.hub.deps.feedReader(db, this.connection.user.id, sub.streamId, sub.last, () => sub.awaiting);
    if (this.gone(sub)) return;
    if (feed.kind === 'denied') {
      this.revoke(sub);
      return;
    }
    this.setAccess(sub, feed.access);
    if (feed.kind === 'snapshot') {
      sub.last = feed.head;
      // The snapshot answers these, so no `ack` for them follows.
      for (const id of feed.appliedOpIds) sub.awaiting.delete(id);
      this.message(sub, {
        type: 'snapshot',
        state: feed.state,
        cursor: this.cursor(sub, feed.head),
        appliedOpIds: feed.appliedOpIds,
      });
      await this.sendAccess(sub);
      return;
    }
    for (const unit of feed.units) {
      const opIds = unit.ops.map((op) => op.opId);
      const own = unit.actorId === this.connection.user.id && opIds.some((id) => sub.awaiting.has(id));
      const event = this.event(sub, unit);
      if (own) {
        for (const id of opIds) sub.awaiting.delete(id);
        this.message(sub, {
          type: 'ack',
          opIds,
          seq: event.seq,
          cursor: event.cursor,
          serverTime: event.serverTime,
          actor: event.actor,
          laneId: event.laneId,
        });
      } else {
        this.message(sub, { type: 'event', event });
      }
    }
    sub.last = feed.head;
    // The client may be moved past events it was not sent. A version's access rows are written with
    // it and an issue stays with its document, so only a change to what the reader may see could
    // make one of those theirs. Such a position then no longer counts and the reader gets a
    // snapshot (see `sightOf`).
    if (eventsBetween(sub.told, feed.head) >= MAX_UNREPORTED_EVENTS) {
      this.message(sub, { type: 'cursor', cursor: this.cursor(sub, feed.head) });
    }
    // Something may have been released, or withdrawn, since.
    await this.sendAccess(sub);
  }

  /**
   * Applies one operation, or one batch, from this connection and answers it in order. `streamId`
   * names the open document the operations come from: they are all for its stream, or all for its
   * project's.
   */
  async submit(streamId: string, ops: unknown): Promise<void> {
    const sub = this.subscriptions.get(streamId);
    if (!sub) {
      this.connection.send({ type: 'error', code: 'stream_not_open', streamId });
      return;
    }
    const list = Array.isArray(ops) ? (ops as Operation[]) : [];
    const target = list[0] && typeof list[0] === 'object' ? list[0].streamId : undefined;
    const valid =
      list.length > 0 &&
      list.length <= MAX_BATCH_SIZE &&
      (target === streamId || target === sub.access.projectId) &&
      list.every((op) => op && typeof op === 'object' && op.streamId === target && typeof op.opId === 'string');
    if (!valid) {
      this.connection.send({
        type: 'error',
        code: 'invalid_frame',
        streamId,
        message: 'A send frame holds operations for this document’s stream, or its project’s',
      });
      return;
    }

    const { db, pipeline } = this.hub.deps;
    const userId = this.connection.user.id;
    const actor: Actor = { userId, partyId: null, groupId: null };
    const opIds = list.map((op) => op.opId);
    for (const id of opIds) sub.awaiting.add(id);
    const options = { clientWrite: true };

    const single = list.length === 1 && list[0]!.batchId === undefined;
    let accepted: { receivedAt: string } | null = null;
    let refused: { failedOpId: string; rejection: PipelineRejection } | null = null;
    try {
      if (single) {
        const result = await pipeline.submitOperation(list[0], actor, undefined, options);
        if (result.ok) accepted = result;
        else refused = { failedOpId: opIds[0]!, rejection: result.rejection };
      } else {
        const result = await pipeline.submitBatch(list, actor, undefined, options);
        if (result.ok) accepted = result.results[0]!;
        else refused = { failedOpId: result.opId ?? opIds[0]!, rejection: result.rejection };
      }
    } catch (err) {
      // Unknown outcome: the client keeps the operations and sends them again after reconnecting.
      for (const id of opIds) sub.awaiting.delete(id);
      throw err;
    }

    await this.enqueue(sub, async () => {
      // A write refused because access went is reported as that, not as a rejected edit.
      if (refused?.rejection.code === 'forbidden') {
        const access = await resolveDocumentAccess(db, userId, streamId);
        if (this.gone(sub)) return;
        if (!access) {
          this.revoke(sub);
          return;
        }
      }
      await this.pump(sub);
      if (this.gone(sub)) return;
      if (refused) {
        for (const id of opIds) sub.awaiting.delete(id);
        this.message(sub, {
          type: 'reject',
          opIds,
          failedOpId: refused.failedOpId,
          reason: toServerRejection(refused.rejection, refused.failedOpId),
        });
        return;
      }
      if (accepted && opIds.some((id) => sub.awaiting.has(id))) {
        // A retry of operations delivered before: the stream will not bring them again.
        for (const id of opIds) sub.awaiting.delete(id);
        sub.delivered += 1;
        this.message(sub, {
          type: 'ack',
          opIds,
          seq: sub.delivered,
          cursor: this.cursor(sub, sub.last),
          serverTime: Date.parse(accepted.receivedAt),
          actor,
          laneId: sub.access.laneId,
        });
      }
    });
  }

  setPage(streamId: string, pageIndex: unknown): void {
    const sub = this.subscriptions.get(streamId);
    if (!sub) return;
    if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex > MAX_PAGE_INDEX) return;
    if (sub.pageIndex === pageIndex) return;
    sub.pageIndex = pageIndex;
    this.hub.announcePresence(streamId);
  }

  /** Takes a newer reading of the access to an open stream. */
  private setAccess(sub: Subscription, access: DocumentAccess): void {
    const was = sub.access;
    sub.access = access;
    if (sameSight(was, access)) return;
    // A move that was waiting to go was made on the other side of the change.
    this.moves.forget(sub);
    this.hub.sightChanged(sub, was);
  }

  /**
   * Where this connection's pointer is on a stream it has open. Kept only while it waits for the
   * allowance.
   */
  setPointer(streamId: string, value: unknown): void {
    const sub = this.subscriptions.get(streamId);
    if (!sub) return;
    const at = parsePointer(value, MAX_PAGE_INDEX);
    if (at === undefined) return;
    if (at !== null) {
      this.moves.move(sub, at);
      return;
    }
    // Never held back, or the pointer would stay on the others' screens. It can only follow a move.
    this.moves.forget(sub);
    if (!sub.pointing) return;
    sub.pointing = false;
    this.hub.relayPointer(sub, this.connection, null);
  }

  close(streamId: string): void {
    const sub = this.subscriptions.get(streamId);
    if (sub) this.drop(sub);
  }

  async revalidate(): Promise<void> {
    const { db, logger } = this.hub.deps;
    for (const sub of [...this.subscriptions.values()]) {
      try {
        const access = await resolveDocumentAccess(db, this.connection.user.id, sub.streamId);
        if (sub.closed) continue;
        if (!access) {
          this.revoke(sub);
        } else {
          this.setAccess(sub, access);
          await this.sendAccess(sub);
        }
      } catch (err) {
        logger.warn({ err, streamId: sub.streamId }, 'Failed to re-check document access');
        // Access that cannot be confirmed ends the connection too: this may be a removed member.
        if (!this.gone(sub)) {
          this.fail(sub.streamId);
          return;
        }
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const sub of [...this.subscriptions.values()]) this.drop(sub);
    this.moves.dispose();
    this.pointers.dispose();
    this.hub.forget(this);
  }
}

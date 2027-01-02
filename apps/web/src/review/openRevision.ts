import { msg } from '@nb/i18n';
import type { Markup } from '@nb/markup';
import { IndexedDbSyncPersistence, SyncDocument, WsSyncTransport, type SyncDocumentOptions, type SyncPersistence } from '@nb/sync';
import { EXPECTED_USER_HEADER, ServerClientError } from '../connect/client';
import { desktopServerConnection, desktopSocketUrl } from '../connect/desktopServer';
import type { ServerAddress } from '../connect/serverAddress';
import { desktop } from '../desktop/host';
import { holdInMemory, type StoredFile } from '../storage/fileStore';
import { openLocal, sealLocal } from '../storage/localCrypto';
import { getOpenInfo, getRevisionFile, serverFileId, type FetchLike, type RevisionOpenInfo, type RevisionTarget } from './documentsApi';
import type { KeptRevision } from './offlineCache';
import { heldDocuments } from './heldDocuments';
import { ReviewDocument } from './ReviewDocument';
import { changeLabel } from './syncText';
import { signOutCount } from './signOutMarks.ts';
import { isUnreachable, serverWorkspace, type OfflineScope } from './serverWorkspace';
import { sha256Hex } from './upload';
import { claimWindowSlot, sendLeftoverChanges, type WindowSlot } from './windowSlots';

/*
 * Opens a revision from the server for the viewer: its PDF from the server's blob store, and its
 * markups as a `SyncDocument` over a WebSocket to the same server. The PDF stays in memory while
 * the tab is open. Unsent changes are kept on this device (sealed when local encryption is on),
 * per server, user, revision and window, so they survive a reload.
 *
 * A document belongs to whoever was signed in when it was asked for. Opening it is given up if
 * that changes, its sockets refuse anyone else's session, and once open it syncs and takes edits
 * only while they are the one signed in.
 */

/** How soon after carrying on a document may ask again about a session its socket found ended. */
const RESUME_GAP_MS = 5000;

export const isServerFileId = (id: string): boolean => id.startsWith('server:');

/** The server cannot be reached, and this device has no copy of the revision to open instead. */
export class NotKeptOffline extends Error {
  constructor() {
    super('not_kept_offline');
    this.name = 'NotKeptOffline';
  }
}

export interface OpenedRevision {
  file: StoredFile;
  bytes: ArrayBuffer;
  /** Starts the synced document. Call it once, when a tab is going to show it. */
  createStore: () => Promise<ReviewDocument>;
}

export interface OpenRevisionHooks {
  /** Called after a markup is added here. */
  onAdded: (doc: ReviewDocument, markup: Markup) => void;
}

/** One per document: closing a document closes its own connection, never another's. */
function devicePersistence(): SyncPersistence | null {
  if (typeof indexedDB === 'undefined') return null;
  return new IndexedDbSyncPersistence({ dbName: 'nb-server-docs', sealer: { seal: sealLocal, open: openLocal } });
}

/** Why a revision did not open, for the person trying. */
export function describeOpenError(err: unknown, unreachable: string): string {
  if (err instanceof NotKeptOffline) return msg('{unreachable} This document was not saved on this device. Open it once while online to use it offline.', { unreachable });
  if (isUnreachable(err)) return unreachable;
  if (err instanceof ServerClientError) {
    if (err.status === 401) return msg('Your session has expired. Please sign in again.');
    if (err.code === 'revision_not_ready') return msg('The server is still reading this PDF. Try again in a moment.');
    // The host has lost the file: the project and its other documents are as before.
    if (err.code === 'file_not_found') return msg('The file of this document is missing from the server. Ask whoever hosts the workspace about it.');
    if (err.status === 404) return msg('This document is not available. You may no longer have access to it.');
    return msg('Could not open the document ({code}).', { code: err.code });
  }
  return err instanceof Error ? msg('Could not open the document: {value}', { value: err.message }) : msg('Could not open the document.');
}

function socketUrl(location: Pick<Location, 'protocol' | 'host'>): string {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;
}

/**
 * `fetch` on the server that `userId`'s document came from: the desktop app may have been moved to
 * another since, which must not be asked about it. `server` is null in a browser, which has one.
 */
function fetchFrom(server: ServerAddress | null, userId: string): FetchLike {
  const bridge = server ? desktop()?.servers : undefined;
  if (!server || !bridge) return serverWorkspace.fetch;
  const own = desktopServerConnection(server, bridge).fetchImpl;
  return (input, init) => {
    // While the window is still on it, asked as everything else is, which notices a session ending.
    if (serverWorkspace.storageKey === server.storageKey) return serverWorkspace.fetch(input, init);
    const headers = new Headers(init?.headers);
    if (input.startsWith('/api/')) headers.set(EXPECTED_USER_HEADER, userId);
    return own(input, { ...init, headers });
  };
}

function createTransport(userId: string): WsSyncTransport {
  const server = serverWorkspace.remoteServer;
  const ownFetch = fetchFrom(server, userId);
  const desktopServers = server ? desktop()?.servers : undefined;
  if (server && desktopServers) {
    return new WsSyncTransport({
      url: desktopSocketUrl(server.origin),
      userId,
      // Made each time, at the address a hosted server has then.
      createSocket: () => desktopServerConnection(server, desktopServers).socket(),
      checkSessionEnded: async () => (await ownFetch('/auth/me', { cache: 'no-store' })).status === 401,
    });
  }
  return new WsSyncTransport({
    url: socketUrl(window.location),
    userId,
    checkSessionEnded: async () => (await fetch('/auth/me', { credentials: 'same-origin', cache: 'no-store' })).status === 401,
  });
}

/** Connects `doc` over `transport`, and again whenever the transport says it is time. */
function startSync(doc: SyncDocument, transport: WsSyncTransport): void {
  transport.onReconnectDue(() => void doc.connect().catch((err: unknown) => console.warn('Reconnect failed:', err)));
  void doc.connect(transport).catch((err: unknown) => console.warn('Could not connect:', err));
}

/** Gives up unless `userId`, who asked for the document, is still the one signed in. */
function stillSignedIn(userId: string): void {
  if (serverWorkspace.userId !== userId) throw new ServerClientError(401, 'unauthenticated');
}

/** What a revision's unsent changes are saved under, for one person. */
const documentKey = (info: RevisionOpenInfo): string =>
  `${serverWorkspace.storageKey}|${info.user.id}|${info.streamId}:${info.revision.id}`;

async function startDocument(info: RevisionOpenInfo, hooks: OpenRevisionHooks, copySavedAt: number | null): Promise<ReviewDocument> {
  const owner = info.user.id;
  const names = new Map(info.members.map((m) => [m.userId, m.name]));
  names.set(info.user.id, info.user.name);
  const transport = createTransport(owner);
  // Read with the transport's, so that both are for one server.
  const serverFetch = fetchFrom(serverWorkspace.remoteServer, owner);
  let review: ReviewDocument | null = null;
  const key = documentKey(info);
  const options: SyncDocumentOptions = {
    key,
    streamId: info.streamId,
    projectStreamId: info.projectStreamId,
    scopeId: info.scopeId,
    revisionId: info.revision.id,
    pages: info.pages,
    actor: { userId: info.user.id, partyId: null, groupId: null },
    laneId: info.laneId,
    context: {
      actor: { id: info.user.id, name: info.user.name },
      onAdded: (_inner, markup) => {
        if (review) hooks.onAdded(review, markup);
      },
    },
    resolveAuthor: (actor) => names.get(actor.userId) ?? msg('Unknown user'),
    changeLabel,
    statuses: info.statuses,
    persistence: false,
  };
  const device = devicePersistence();
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  let slot: WindowSlot | null = null;
  let inner: SyncDocument;
  /** Why unsent changes will not outlive the tab, when they will not. */
  let notKept: string | null = null;
  try {
    if (device && locks) {
      slot = await claimWindowSlot(key, locks, device);
      if (!slot) notKept = msg('This document is open in too many windows. Changes made in this one are only kept until it closes.');
    } else if (device) {
      // Without locks, two windows could overwrite each other's saved changes.
      notKept = msg('This browser cannot keep unsent changes safely. New changes are only kept until the tab closes.');
    }
    inner = await SyncDocument.open({ ...options, persistence: slot?.persistence ?? false });
  } catch (err) {
    console.error('Could not read the changes kept on this device:', err);
    notKept = msg('Changes kept on this device could not be read. New changes are only kept until the tab closes.');
    slot?.release();
    slot = null;
    inner = await SyncDocument.open(options);
  }
  try {
    // From here to the end nothing waits, so a later change is heard by `onSession` below.
    stillSignedIn(owner);
  } catch (err) {
    await inner.destroy();
    slot?.release();
    await device?.close?.();
    throw err;
  }
  review = new ReviewDocument(
    inner,
    transport,
    {
      projectId: info.project.id,
      projectName: info.project.name,
      documentId: info.document.id,
      documentTitle: info.document.title,
      documentNumber: info.document.number,
      revisionLabel: info.revision.label,
      revisionId: info.revision.id,
      userId: info.user.id,
      userName: info.user.name,
      role: info.role,
      statuses: info.statuses,
      rules: info.rules,
    },
    names,
  );
  review.openedFromCopySavedAt = copySavedAt;
  review.serverFetch = serverFetch;
  if (notKept) review.report(notKept);
  const online = () => transport.retryNow();
  window.addEventListener('online', online);
  review.onDestroy(() => window.removeEventListener('online', online));
  // The transport is attached only now, by `connect`, so an attempt that failed to open never hears it.
  startSync(inner, transport);
  review.keptOnDevice = !!slot;
  const startLeftovers = () => {
    if (!slot || !device || !locks) return null;
    return sendLeftoverChanges({
      key,
      ownSlot: slot.slot,
      locks,
      persistence: device,
      open: async (persistence) => {
        const left = await SyncDocument.open({ ...options, context: { actor: { id: info.user.id, name: info.user.name } }, persistence });
        const leftTransport = createTransport(owner);
        leftTransport.onSessionEnded(() => void serverWorkspace.check());
        startSync(left, leftTransport);
        return left;
      },
      adopt: async (entries) => {
        inner.adoptRejected(entries);
        await inner.whenPersisted();
      },
    });
  };
  let leftovers = startLeftovers();
  /** Settles once every leftover sender stopped so far has let its slot go. */
  let stopped: Promise<unknown> = Promise.resolve();
  const stopLeftovers = (): Promise<unknown> => {
    if (leftovers) stopped = Promise.all([stopped, leftovers.stop()]);
    leftovers = null;
    return stopped;
  };

  const opened = review;
  let resumedAt = 0;
  let askAgain: ReturnType<typeof setTimeout> | undefined;
  // It syncs, and takes edits, only while the person who opened it is the one signed in.
  opened.onDestroy(
    serverWorkspace.onSession((userId) => {
      if (userId !== owner) {
        void stopLeftovers();
        opened.endSession();
      } else if (opened.sessionEnded && !opened.closing) {
        resumedAt = Date.now();
        void opened.resumeSession().catch((err: unknown) => console.warn('Could not reconnect:', err));
        leftovers ??= startLeftovers();
      }
    }),
  );
  // The server is asked who is signed in: the Projects panel then shows the sign-in prompt, or
  // someone else's projects, or the document carries on if the session is still its owner's.
  opened.onDestroy(
    transport.onSessionEnded(() => {
      void stopLeftovers();
      clearTimeout(askAgain);
      // Not at once, over and over, if the socket and the server's other answer ever disagree.
      if (Date.now() - resumedAt < RESUME_GAP_MS) askAgain = setTimeout(() => void serverWorkspace.check(), RESUME_GAP_MS);
      else void serverWorkspace.check();
    }),
  );
  // Runs once the document has saved for the last time: the other slots first, then this one.
  review.onDestroy(async () => {
    clearTimeout(askAgain);
    await stopLeftovers();
    slot?.release();
    await device?.close?.();
  });
  return review;
}

/**
 * Keeps what opening a revision needed, for opening it again with no server. It is for the person
 * in `scope` only while they stay signed in: checked before each write and after the last, and what
 * was written is dropped if they have gone (a sign-out drops the copy, so nothing may land after it).
 */
export async function keepRevision(scope: OfflineScope | null, target: RevisionTarget, info: RevisionOpenInfo, bytes: ArrayBuffer): Promise<void> {
  if (!scope) return;
  const { cache, userId } = scope;
  try {
    if (!scope.current()) return;
    await cache.saveOpenInfo(userId, target, info);
    // A copy already kept is used again: it moves to the back of the line to be dropped.
    if (scope.current() && !(await cache.touchFile(userId, target, info.revision.fileSha256))) {
      if (scope.current()) await cache.saveFile(userId, target, info.revision.fileSha256, bytes);
    }
    if (!scope.current()) await scope.abandon();
  } catch (err) {
    console.warn('Could not keep this revision on this device:', err);
  }
}

/** Opens a revision for `userId`, who asked for it. */
export async function openRevision(target: RevisionTarget, userId: string, hooks: OpenRevisionHooks): Promise<OpenedRevision> {
  const fetchImpl = serverWorkspace.fetchAs(userId);
  const scope = serverWorkspace.offlineScope(userId);
  // Taken before anything is asked, so that a sign-out while it downloads counts.
  const server = serverWorkspace.storageKey;
  const signOuts = signOutCount(server);
  let info: RevisionOpenInfo;
  let bytes: ArrayBuffer;
  /** Set when the revision is the copy this device kept, because the server could not be reached. */
  let copy: KeptRevision | null = null;
  try {
    info = await getOpenInfo(target, fetchImpl);
    if (info.user.id !== userId) throw new ServerClientError(401, 'unauthenticated');
    bytes = await getRevisionFile(target, fetchImpl);
    if ((await sha256Hex(bytes)) !== info.revision.fileSha256) throw new Error(msg('The file from the server does not match what was uploaded.'));
  } catch (err) {
    if (!isUnreachable(err)) throw err;
    serverWorkspace.markOffline();
    copy = (await scope?.cache.loadRevision(userId, target).catch(() => null)) ?? null;
    if (!copy || copy.info.user.id !== userId) throw new NotKeptOffline();
    // The copy is checked as a download is: what is read back from storage is not taken on trust.
    if ((await sha256Hex(copy.bytes)) !== copy.info.revision.fileSha256) throw new NotKeptOffline();
    stillSignedIn(userId);
    // Used again, so it is not the first to be dropped.
    if (scope?.current()) void scope.cache.touchFile(userId, target, copy.info.revision.fileSha256).catch(() => undefined);
    info = copy.info;
    bytes = copy.bytes;
  }
  const savedAt = copy?.at ?? null;
  // The viewer takes ownership of `bytes`; indexing and search read this copy.
  const held = bytes.slice(0);
  // Kept for this person, so it opens with no server to ask. Failing to keep it loses only that.
  if (!copy) void keepRevision(scope, target, info, held);
  const title = info.document.title.trim();
  const now = Date.now();
  return {
    file: {
      id: serverFileId(target),
      hash: info.revision.fileSha256,
      name: /\.pdf$/i.test(title) ? title : `${info.document.number}.pdf`,
      size: info.revision.fileSize,
      addedAt: now,
      lastOpenedAt: now,
    },
    bytes,
    createStore: async () => {
      stillSignedIn(userId);
      const release = holdInMemory(info.revision.fileSha256, held);
      try {
        // One put out of view with changes only it holds comes back as it was.
        const doc = heldDocuments.take(documentKey(info)) ?? (await startDocument(info, hooks, savedAt));
        doc.onDestroy(release);
        doc.signedOutSinceOpened = () => signOutCount(server) > signOuts;
        return doc;
      } catch (err) {
        release();
        throw err;
      }
    },
  };
}

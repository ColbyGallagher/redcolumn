import { msg } from '@nb/i18n';
import * as Y from 'yjs';
import { ownMarkupsOnly, type EditRule, type MarkupStore } from '@nb/markup';
import { accessFor, canAddMarkups, isExpired, sameName, SESSION_ROOM, type AccessPolicy, type Attendee, type Permissions, type RecordEntry, type SessionDocument, type SessionMeta } from '../protocol';
import { dropRecentSession, forgetCurrentSession, inviteLink, readLocal, rememberSession, writeLocal } from '../local';
import { appendRecord, describeChanges, recordId, watchMarkups } from '../record';
import { attendeeColor, type Backend, type CollabSession, type ConnectionStatus, type Presence, type SessionUpdate, type StudioSnapshot } from '../types';
import { DriveAuthError, DriveForbiddenError, type DriveApi, type DriveFile, type DriveProps } from './DriveApi';
import { claimSeat, inPool } from './rooms';
import { sessionJournal, type SessionJournal } from './pending';
import { secretFragment, sealedJsonBytes, type Identity, type PublicIdentity, type SessionSecret } from '../crypto/keys';
import { SessionCrypto, type AdmittedSeat, type EncManifest } from '../crypto/sessionCrypto';
import { appFolderHostKeys, forgetSessionKeys, myIdentity, rememberSessionKeys, sessionKeys, type HostKeyStore } from '../crypto/store';

/**
 * A Live Session kept in a OneDrive folder, with no server of ours in between:
 *
 *   Apps/redcolumn/<name> (redcolumn session)/     shared "anyone with the link"
 *     session.json                     name, host, status, permissions (written by the host only)
 *     *.pdf                            the session's documents
 *     <attendee>.nbseat                one per attendee browser: who they are and where they are
 *     <seat>.<room>.nbsnap             that seat's full Yjs state of one room, now and then
 *     <seat>.<room>.nbdelta            that seat's own edits to the room since its snapshot, in chunks:
 *     <seat>.<room>.<n>.nbdelta        this one and the numbered ones each hold only the edits of one save
 *
 * Each attendee writes only their own seat's files, so nobody's writes collide. A room is the
 * Record and chat, or one document's markups. Reading everyone else's room files and merging them
 * gives everyone the same state; an edit uploads only the small delta of the room it touched, and
 * the delta is folded into a new snapshot once it grows. Presence (who is where) rides on each
 * seat's properties. Everyone polls the folder every few seconds.
 *
 * Seats from before room files (v1) hold every room's state inside the seat; they are still read,
 * and this browser's own v1 seat is moved to room files the first time it saves.
 */

const MANIFEST = 'manifest';
/** How long a Live Session's invite link lets new people in, when the session has no end date. */
export const LINK_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const SEAT = 'seat';
const DOCUMENT = 'document';
/** Seats whose content is only `{ v: 2 }`, so readers need not download them. */
const SEAT_V2 = '2';
const SNAPSHOT = 'nbsnap';
const DELTA = 'nbdelta';
/** `<seat>.<room>[.<chunk>].<kind>`; OneDrive may add " 1" before the extension when a name is taken. */
const ROOM_FILE = /^([^.]+)\.([^.]+?)(?:\.(\d+))?(?: \d+)?\.(nbsnap|nbdelta)$/;
const BINARY = 'application/octet-stream';
/** Chunks past this many bytes in all, or a quarter of the snapshot if larger, are folded into a new snapshot. */
const DELTA_MAX = 64 * 1024;
/** Chunk files a room keeps per seat; the next save after they are all used folds them into a snapshot. */
const CHUNKS_MAX = 8;
/** Downloads at once while reading the folder. */
const READ_CONCURRENCY = 4;
/** A seat not heard from for this long shows as away. */
const ONLINE_MS = 60_000;
const HEARTBEAT_MS = 20_000;
const FLUSH_DELAY_MS = 1200;
const PRESENCE_DELAY_MS = 800;
/** Transaction origin for state merged in from other attendees' seats. */
const REMOTE = Symbol('remote');
const RECOVERED = Symbol('recovered');

interface Manifest {
  v: 1;
  name: string;
  host: string;
  createdAt: number;
  status: 'active' | 'finished';
  endedAt: number | null;
  /** The host ended the session; its folder goes next. */
  ended?: boolean;
  permissions: Permissions;
  /** Who may view or markup (advisory: each app respects it; Drive sharing is what enforces). */
  access?: AccessPolicy;
  /** Documents the host removed (their files may belong to other attendees, so they stay). */
  removed: string[];
  /** Emails the host invited, listed as attendees until they join. */
  invited?: string[];
  /** When the session ends by itself; the host's app finishes it then. */
  expiresAt?: number | null;
  /** Each updated document's revision (OneDrive cannot keep properties on a PDF). */
  revisions?: Record<string, number>;
  /** End-to-end encryption: the host's keys, the admitted seats and later session keys. */
  enc?: EncManifest;
  /** The host's signature over the rest (encrypted sessions). */
  sig?: string;
}

/** A seat's content: v1 seats carry every room's state (base64 Yjs updates); v2 seats none. */
interface SeatContent {
  v: 1 | 2;
  rooms?: Record<string, string>;
  /** Encrypted sessions: the keys this seat signs with and has later session keys wrapped for. */
  keys?: PublicIdentity;
}

/** What this browser has saved of one room, and what it has not yet. */
interface Outbox {
  /** Our own updates to the room that no file holds yet. */
  pending: Uint8Array[];
  snapshotId?: string;
  snapshotSize: number;
  /** Our chunk files by number (0 is the one without a number), as far as we know them. */
  chunks: { id?: string; size: number }[];
  /** Chunks from 0 up that hold edits since our snapshot; the next save goes in this one. */
  used: number;
  /** Every update of ours to the room, ever (merged into one at each snapshot): what our snapshot holds. */
  own: Uint8Array[];
  /** Write the whole room into the snapshot, as older versions did: set when some of our own files could not be read. */
  full: boolean;
  /** Write a full snapshot next save (our v1 seat held this room). */
  compact: boolean;
}

interface RoomWrite {
  room: string;
  o: Outbox;
  kind: typeof SNAPSHOT | typeof DELTA;
  /** The chunk a delta goes in. */
  slot: number;
  bytes: Uint8Array;
  /** How many pending updates `bytes` covers. */
  taken: number;
}

const SEATS_KEY = 'nb.drive.seats';

/** This browser's seat in a session folder, if it has joined before. */
export function rememberedSeat(folderId: string): string | null {
  return readLocal<Record<string, string>>(SEATS_KEY, {})[folderId] ?? null;
}

function rememberSeat(folderId: string, seatId: string) {
  writeLocal(SEATS_KEY, { ...readLocal<Record<string, string>>(SEATS_KEY, {}), [folderId]: seatId });
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Drive allows 124 bytes per property (key plus value, UTF-8); names are cut to fit. */
function fit(key: string, value: string): string {
  const enc = new TextEncoder();
  let v = value;
  while (enc.encode(key + v).length > 124) v = v.slice(0, -1);
  return v;
}

function hash(s: string): number {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return Math.abs(h);
}

const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' });
const binary = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>], { type: BINARY });

const roomFileName = (seatId: string, room: string, kind: typeof SNAPSHOT | typeof DELTA, slot = 0) => (slot ? `${seatId}.${room}.${slot}.${kind}` : `${seatId}.${room}.${kind}`);

export interface DriveSessionOptions {
  /** Signs the user in (Microsoft's popup); only succeeds from a click. */
  authorize: () => Promise<void>;
  /** Poll interval while visible; 0 disables the timers (tests drive `poll`/`flush` directly). */
  pollMs?: number;
  /** How long after the last edit it is saved; 1200 ms when absent. */
  flushMs?: number;
  onRemoved: (docId: string) => void;
  /** The attendee's Microsoft email, which identifies them for access (Drive sessions are all signed in). */
  email?: string | null;
  /** The signed-in Microsoft email now (after a reconnect signs in again). */
  identify?: () => string | null;
  /** An encrypted session's link secret (otherwise the one this browser remembers for it). */
  secret?: SessionSecret | null;
  /** This person's keys (tests pass their own; the app keeps them in IndexedDB). */
  identity?: () => Promise<Identity>;
  /** Where a host keeps its session keys (the host's app folder by default). */
  hostKeys?: HostKeyStore;
  /** Durable pending changes; injectable for restart/failure tests. */
  journal?: SessionJournal;
}

interface Init {
  folderId: string;
  manifestId: string;
  manifest: Manifest;
  isHost: boolean;
  seatId: string | null;
  /** Ends this tab's claim on the seat. */
  release: (() => void) | null;
  /** Remember the seat for this browser (false when another tab holds the remembered one). */
  remember: boolean;
  viewOnly: boolean;
  needsAuth: boolean;
  crypto?: SessionCrypto | null;
}

/** Text for a session whose link lost its #key part. */
const MISSING_KEY = 'This session is end-to-end encrypted, and the link you opened is missing its key (the part after #). Ask for the full invite link.';

export class DriveSession implements CollabSession {
  readonly backend: Backend;
  private api: DriveApi;
  private opts: DriveSessionOptions;
  private folderId: string;
  private manifestId: string;
  private manifest: Manifest;
  private manifestVersion = '';
  private seatId: string | null;
  private releaseSeat: (() => void) | null;
  /** Our own markups only: the edit rule without the right to edit anyone's. */
  private ownRule: EditRule;
  private rememberSeat: boolean;
  /** Versions we wrote ourselves, as `<file id>@<version>`. */
  private ownVersions = new Set<string>();
  /** The version of each file last read (or written by us). */
  private seen = new Map<string, string>();
  private rooms = new Map<string, Y.Doc>();
  private outboxes = new Map<string, Outbox>();
  /** Our seat still holds v1 room state, to be moved to room files. */
  private seatV1 = false;
  /** The folder has been read once, so our own room files are known before we write any. */
  private synced = false;
  private listeners = new Set<() => void>();
  private snap: StudioSnapshot;
  private files: DriveFile[] = [];
  private attached = new Map<string, { store: MarkupStore; detach: () => void }>();
  private here: { docId: string | null; page: number | null } = { docId: null, page: null };
  private dirty = false;
  private flushing: Promise<void> | null = null;
  private polling: Promise<void> | null = null;
  /** Something changed while a read was under way: read again when it finishes. */
  private stale = false;
  /** Stops listening for changes (drives that announce them). */
  private unwatch: (() => void) | null = null;
  /** The drive's change stream is connected (a relay): changes arrive by it, so the folder is not polled. */
  private streamOnline = false;
  /** Wakes the poll loop waiting while the change stream is connected. */
  private wakePoll: (() => void) | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private presenceTimer: ReturnType<typeof setTimeout> | undefined;
  private loaded: Promise<void>;
  private markLoaded!: () => void;
  private destroyed = false;
  private localWork: Promise<void> = Promise.resolve();
  private localRevision = 0;
  /** Set for an end-to-end encrypted session. */
  private crypto: SessionCrypto | null;
  /** The session key our room files were last written with: a newer one rewrites them. */
  private writtenEpoch = 0;
  /** Seats the host could not admit (unreadable seat files), so they are not retried every poll. */
  private unadmittable = new Set<string>();

  private constructor(api: DriveApi, me: string, init: Init, opts: DriveSessionOptions) {
    this.api = api;
    // Sessions run on OneDrive, a folder or a relay; Projects' other drives never carry one.
    this.backend = (api.backend ?? 'onedrive') as Backend;
    this.opts = opts;
    this.folderId = init.folderId;
    this.manifestId = init.manifestId;
    this.manifest = init.manifest;
    this.seatId = init.seatId;
    this.releaseSeat = init.release;
    this.ownRule = ownMarkupsOnly(me);
    this.rememberSeat = init.remember;
    this.crypto = init.crypto ?? null;
    this.writtenEpoch = this.crypto?.latest ?? 0;
    this.loaded = new Promise((r) => (this.markLoaded = r));
    const meta = this.buildMeta([]);
    this.snap = {
      backend: this.backend,
      meta,
      isHost: init.isHost,
      me,
      status: 'connecting',
      pendingChanges: 0,
      localSave: 'saved',
      syncing: false,
      record: [],
      presence: [],
      inviteLink: inviteLink({ backend: this.backend, id: init.folderId }) + (this.crypto ? `#${secretFragment(this.crypto.secret)}` : ''),
      needsAuth: init.needsAuth,
      viewOnly: init.viewOnly,
      email: opts.email ?? null,
      folderUrl: api.folderUrl?.(init.folderId),
    };
    const record = this.room(SESSION_ROOM).getArray<RecordEntry>('record');
    record.observe(() => this.set({ record: record.toArray() }));
    rememberSession({ backend: this.backend, id: init.folderId }, init.manifest.name);
    if (this.crypto) rememberSessionKeys(init.folderId, { ...this.crypto.secret, epochs: this.crypto.knownEpochs() });
    if (init.seatId && init.remember) rememberSeat(init.folderId, init.seatId);
  }

  private startTimers() {
    // A drive that announces changes (a relay) is read the moment one comes in, not only on the next poll.
    this.unwatch =
      this.api.watch?.(
        this.folderId,
        () => this.changed(),
        (online) => {
          this.streamOnline = online;
          if (!online) this.wakePoll?.();
        },
      ) ?? null;
    if (this.opts.pollMs !== 0) {
      void this.pollLoop();
      this.every(HEARTBEAT_MS, () => void this.pushPresence());
      document.addEventListener('visibilitychange', this.onVisible);
    }
  }

  /** Starts a session: a new shared folder in the host's Drive with the manifest and the host's seat. */
  static async create(api: DriveApi, name: string, me: string, permissions: Permissions, opts: DriveSessionOptions & { linkCanEdit: boolean; access?: AccessPolicy; expiresAt?: number | null; encrypt?: boolean }): Promise<DriveSession> {
    await opts.authorize();
    const created = await api.createFolder(`${name} (redcolumn session)`, { nbStudio: 'session' });
    // Everyone reads with the API key, so the folder must be readable by link; editing by link is optional.
    // The invite link lets new people in until the session ends, or for a week (people who joined keep access).
    const expires = opts.expiresAt ?? Date.now() + LINK_LIFETIME_MS;
    const folderId = (await api.shareWithLink(created, opts.linkCanEdit ? 'writer' : 'reader', { expires })) || created;
    const manifest: Manifest = { v: 1, name, host: me, createdAt: Date.now(), status: 'active', endedAt: null, permissions, removed: [], ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}) };
    if (opts.access) {
      manifest.access = opts.access;
      manifest.permissions = { ...permissions, markup: canAddMarkups(opts.access.default) };
    }
    let crypto: SessionCrypto | null = null;
    let mf: DriveFile;
    let seat: DriveFile;
    if (opts.encrypt) {
      // End to end: the key goes in the invite link's #fragment; the host's keys go to the host's app folder.
      const started = await SessionCrypto.start(await (opts.identity ?? myIdentity)());
      crypto = started.crypto;
      await (opts.hostKeys ?? appFolderHostKeys(api)).save(folderId, started.hostKeys);
      seat = await DriveSession.createSeat(api, folderId, me, opts.email, crypto);
      manifest.enc = { v: 1, host: started.host, seats: { [seat.id]: { name: me, ...(opts.email ? { email: opts.email } : {}), keys: crypto.me.pub, host: true } }, epochs: [] };
      mf = await api.createFile(folderId, 'session.json', 'application/json', await crypto.sealManifest(manifest), { nbRole: MANIFEST, nbEnc: '1' });
    } else {
      mf = await api.createFile(folderId, 'session.json', 'application/json', json(manifest), { nbRole: MANIFEST });
      seat = await DriveSession.createSeat(api, folderId, me, opts.email);
    }
    const release = await claimSeat(folderId, seat.id);
    const session = new DriveSession(api, me, { folderId, manifestId: mf.id, manifest, isHost: true, seatId: seat.id, release, remember: true, viewOnly: false, needsAuth: false, crypto }, opts);
    session.manifestVersion = mf.version;
    try { await session.recoverPending(); }
    catch (err) { session.destroy(); throw err; }
    // A brand-new folder has nothing to read yet.
    session.synced = true;
    session.markLoaded();
    session.note('session', `started the session “${name}”`);
    session.startTimers();
    return session;
  }

  /**
   * Joins a session folder. With `interactive` (a click), signs in and adds this attendee's seat;
   * without (rejoining on page load), it reads straight away and asks to reconnect before writing.
   */
  static async join(api: DriveApi, folderId: string, me: string, opts: DriveSessionOptions & { interactive: boolean }): Promise<DriveSession> {
    // OneDrive has no key-based reads, so there a click signs in before the folder can be read.
    const signInFirst = opts.interactive && api.backend === 'onedrive';
    if (signInFirst) await opts.authorize();
    let files: DriveFile[];
    try {
      files = await api.list(folderId);
    } catch (err) {
      if (err instanceof TypeError || err instanceof DriveAuthError) throw err;
      if (api.backend === 'folder') throw new Error(msg('Cannot read that session folder: {value}', { value: err instanceof Error ? err.message : String(err) }));
      if (api.backend === 'relay') throw new Error(msg('Cannot open that session: {value}', { value: err instanceof Error ? err.message : String(err) }));
      throw new Error(msg('Cannot open that session folder. The host needs to share it with “Anyone with the link”.'));
    }
    const mf = files.find((f) => f.properties.nbRole === MANIFEST);
    if (!mf) throw new Error(msg('That folder is not a redcolumn session.'));
    const raw = new Uint8Array(await api.download(mf.id));
    let crypto: SessionCrypto | null = null;
    let manifest: Manifest;
    if (mf.properties.nbEnc === '1' || sealedJsonBytes(raw)) {
      const known = sessionKeys(folderId);
      const secret = opts.secret ?? known;
      if (!secret) throw new Error(MISSING_KEY);
      crypto = await SessionCrypto.create(secret, await (opts.identity ?? myIdentity)(), known && known.key === secret.key ? known.epochs : undefined);
      try {
        manifest = await crypto.openManifest<Manifest>(raw);
      } catch (err) {
        throw new Error(err instanceof Error && /signed/.test(err.message) ? err.message : msg('This session’s key does not open it. Ask for the invite link again.'));
      }
    } else manifest = JSON.parse(new TextDecoder().decode(raw)) as Manifest;

    let needsAuth = false;
    if (opts.interactive && !signInFirst) await opts.authorize();
    let isHost = false;
    const remembered = rememberedSeat(folderId);
    let seatId = remembered && files.some((f) => f.id === remembered && f.properties.nbRole === SEAT) ? remembered : null;
    let release = seatId ? await claimSeat(folderId, seatId) : null;
    // Another tab of this browser is in the session on that seat: this tab takes a seat of its own.
    const shared = !!seatId && !release;
    if (shared) seatId = null;
    let viewOnly = false;
    try {
      isHost = await api.ownedByMe(mf.id);
      if (crypto && isHost) await DriveSession.loadHostKeys(api, folderId, crypto, opts);
      if (!seatId) {
        seatId = (await DriveSession.createSeat(api, folderId, me, opts.email, crypto)).id;
        release = await claimSeat(folderId, seatId);
      }
    } catch (err) {
      if (err instanceof DriveAuthError) needsAuth = true;
      else if (err instanceof DriveForbiddenError) viewOnly = true;
      else {
        // Free the seat, so trying again in this tab rejoins it rather than making another.
        release?.();
        throw err;
      }
    }
    if (accessFor(manifest, me, isHost, opts.email) === 'none') {
      release?.();
      throw new Error(msg('You do not have access to this session. Ask the host to add you.'));
    }
    if (crypto) await crypto.learn(manifest.enc, seatId);
    const session = new DriveSession(api, me, { folderId, manifestId: mf.id, manifest, isHost, seatId, release, remember: !shared, viewOnly, needsAuth, crypto }, opts);
    session.manifestVersion = mf.version;
    try { await session.recoverPending(); }
    catch (err) { session.destroy(); throw err; }
    await session.poll(files);
    session.startTimers();
    return session;
  }

  /** A host's keys for an encrypted session, from its app folder; without them the host only takes part. */
  private static async loadHostKeys(api: DriveApi, folderId: string, crypto: SessionCrypto, opts: DriveSessionOptions) {
    if (crypto.host) return;
    const keys = await (opts.hostKeys ?? appFolderHostKeys(api)).load(folderId).catch(() => null);
    if (keys && !(await crypto.adoptHost(keys))) console.warn('Drive session: the saved host keys do not match this session.');
  }

  private static async createSeat(api: DriveApi, folderId: string, me: string, email?: string | null, crypto?: SessionCrypto | null): Promise<DriveFile> {
    const content: SeatContent = { v: 2, ...(crypto ? { keys: crypto.me.pub } : {}) };
    const tag = Math.random().toString(36).slice(2, 6);
    return api.createFile(folderId, `${me} (${tag}).nbseat`, 'application/json', crypto ? await crypto.sealJson(content) : json(content), {
      nbRole: SEAT,
      nbV: SEAT_V2,
      nbName: fit('nbName', me),
      ...(email ? { nbEmail: fit('nbEmail', email) } : {}),
      nbSeen: String(Date.now()),
    });
  }

  get id() {
    return this.folderId;
  }

  get meta() {
    return this.snap.meta;
  }

  get me() {
    return this.snap.me;
  }

  private get writable(): boolean {
    return !!this.seatId && !this.snap.viewOnly && !this.snap.removed;
  }

  get canMarkup(): boolean {
    const { meta, isHost, me, email } = this.snap;
    return this.writable && meta.status === 'active' && !isExpired(meta) && canAddMarkups(accessFor(meta, me, isHost, email));
  }

  /** May edit anyone's markups, not only their own. */
  get canEditAny(): boolean {
    const { meta, isHost, me, email } = this.snap;
    return this.canMarkup && accessFor(meta, me, isHost, email) === 'markupAny';
  }

  /** Read-only without markup access; limited to our own markups without the right to edit anyone's. */
  private applyRights(store: MarkupStore) {
    store.setReadOnly(!this.canMarkup);
    store.setEditRule(this.canEditAny ? null : this.ownRule);
  }

  get canAddDocuments(): boolean {
    const { meta, isHost } = this.snap;
    return this.canMarkup && (isHost || meta.permissions.addDocuments);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snap;

  private set(patch: Partial<StudioSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    for (const l of this.listeners) l();
  }

  /** The shared doc for a room, created on first use; local edits to it are saved to our room files. */
  private room(name: string): Y.Doc {
    let doc = this.rooms.get(name);
    if (!doc) {
      doc = new Y.Doc();
      doc.on('update', (u: Uint8Array, origin: unknown) => {
        this.set({ revision: (this.snap.revision ?? 0) + 1 });
        if (origin === REMOTE || origin === RECOVERED) return;
        const o = this.outbox(name);
        o.pending.push(u);
        o.own.push(u);
        void this.saveLocally().catch(() => {});
        this.markDirty();
      });
      this.rooms.set(name, doc);
    }
    return doc;
  }

  private outbox(room: string): Outbox {
    let o = this.outboxes.get(room);
    if (!o) {
      o = { pending: [], snapshotSize: 0, chunks: [], used: 0, own: [], full: false, compact: false };
      this.outboxes.set(room, o);
    }
    return o;
  }

  private journalScope(): string {
    return JSON.stringify([this.backend, this.folderId, this.seatId]);
  }

  private pendingCount(): number {
    return [...this.outboxes.values()].reduce((n, o) => n + o.pending.length, 0);
  }

  private async recoverPending() {
    if (!this.seatId) return;
    const saved = await (this.opts.journal ?? sessionJournal).read(this.journalScope());
    for (const entry of saved) {
      const bytes = entry.sealed ? await this.crypto?.openBytes(entry.bytes) : entry.bytes;
      if (!bytes) throw new Error(msg('Pending session changes could not be recovered with this key. They have been kept on this device.'));
      Y.applyUpdate(this.room(entry.room), bytes, RECOVERED);
      const o = this.outbox(entry.room);
      o.pending.push(bytes);
      o.own.push(bytes);
    }
    this.dirty = saved.length > 0;
    this.set({ pendingChanges: this.pendingCount(), localSave: 'saved' });
  }

  /** Capture now and serialize transactions, so an older save cannot overwrite a newer edit. */
  saveLocally(): Promise<void> {
    if (!this.seatId) return Promise.resolve();
    const scope = this.journalScope();
    const revision = ++this.localRevision;
    const rooms = [...this.outboxes].filter(([, o]) => o.pending.length).map(([room, o]) => ({ room, bytes: Y.mergeUpdates(o.pending) }));
    this.set({ pendingChanges: this.pendingCount(), localSave: 'saving' });
    const work = this.localWork.then(async () => {
      const entries = await Promise.all(rooms.map(async ({ room, bytes }) => ({ room, bytes: this.crypto ? await this.crypto.sealBytes(bytes) : bytes, sealed: !!this.crypto })));
      await (this.opts.journal ?? sessionJournal).write(scope, entries);
      if (revision === this.localRevision) this.set({ localSave: 'saved' });
    }).catch((err: unknown) => {
      if (revision === this.localRevision) this.set({ localSave: 'error' });
      throw err;
    });
    this.localWork = work.catch(() => {});
    return work;
  }

  private note(kind: RecordEntry['kind'], text: string, extra: Partial<RecordEntry> = {}) {
    appendRecord(this.room(SESSION_ROOM).getArray<RecordEntry>('record'), [{ id: recordId(), at: Date.now(), author: this.me, kind, text, ...extra }]);
  }

  // ---- Reading: poll the folder and merge what changed ----

  private onVisible = () => {
    if (!document.hidden) void this.poll();
  };

  private async pollLoop() {
    while (!this.destroyed) {
      if (this.streamOnline) {
        // Changes come by the stream; poll again only once it drops.
        await new Promise<void>((r) => (this.wakePoll = r));
        this.wakePoll = null;
        continue;
      }
      await this.poll();
      const visible = typeof document === 'undefined' || !document.hidden;
      await new Promise<void>((r) => this.later(visible ? (this.opts.pollMs ?? 3000) : 15_000, r));
    }
  }

  /** Reads the folder once and merges any changed seats, room files and the manifest. */
  poll(prefetched?: DriveFile[]): Promise<void> {
    this.polling ??= this.readFolder(prefetched).finally(() => (this.polling = null));
    return this.polling;
  }

  /** The drive said the folder changed: read it now, or again once the read under way is done (it may have started before the change). */
  private changed() {
    if (this.destroyed || this.snap.removed) return;
    if (!this.polling) {
      void this.poll();
      return;
    }
    if (this.stale) return;
    this.stale = true;
    void this.polling.then(() => {
      this.stale = false;
      void this.poll();
    });
  }

  private async readFolder(prefetched?: DriveFile[]) {
    if (this.destroyed) return;
    try {
      const files = prefetched ?? (await this.api.list(this.folderId));
      const mf = files.find((f) => f.id === this.manifestId);
      // The manifest is never deleted while the session lasts: without it, the host ended it.
      if (!mf && this.synced) return this.folderGone();
      if (mf && mf.version !== this.manifestVersion) {
        const raw = new Uint8Array(await this.api.download(mf.id));
        if (this.crypto) {
          try {
            this.manifest = await this.crypto.openManifest<Manifest>(raw);
          } catch (err) {
            // Someone other than the host changed it: keep the last one the host signed.
            console.warn('Drive session:', err);
          }
        } else this.manifest = JSON.parse(new TextDecoder().decode(raw)) as Manifest;
        this.manifestVersion = mf.version;
        await this.learnKeys();
      }
      if (this.crypto && this.snap.isHost && this.crypto.host) await this.admitSeats(files);
      for (const f of files) {
        const room = ROOM_FILE.exec(f.name);
        if (!room || room[1] !== this.seatId) continue;
        const o = this.outbox(room[2]!);
        if (room[4] === SNAPSHOT) o.snapshotId ??= f.id;
        else (o.chunks[Number(room[3] ?? 0)] ??= { size: f.size }).id ??= f.id;
      }
      const changed = files.filter((f) => this.seen.get(f.id) !== f.version && (f.properties.nbRole === SEAT || ROOM_FILE.test(f.name)));
      await inPool(changed, READ_CONCURRENCY, (f) => this.readFile(f));
      this.files = files;
      const before = this.snap.meta.documents;
      const meta = this.buildMeta(files);
      this.set({ meta, presence: this.buildPresence(files), status: 'online' });
      // Drive sessions have no server: the host's app finishes the session at its end date.
      if (this.snap.isHost && this.writable && isExpired(meta)) void this.update({ status: 'finished' }).catch(() => undefined);
      for (const a of this.attached.values()) this.applyRights(a.store);
      for (const d of before) if (!meta.documents.some((n) => n.id === d.id)) this.opts.onRemoved(d.id);
      if (!this.synced) {
        // A snapshot of only our own edits is whole only if we read every file of ours; otherwise it holds the room.
        for (const f of files) {
          const room = ROOM_FILE.exec(f.name);
          if (room && room[1] === this.seatId && !this.seen.has(f.id)) this.outbox(room[2]!).full = true;
        }
        this.synced = true;
        if (this.dirty) this.markDirty();
      }
    } catch (err) {
      if (this.destroyed) return;
      if (this.synced && err instanceof Error && /could not find/.test(err.message)) return this.folderGone();
      if (!(err instanceof TypeError)) console.warn('Drive session:', err);
      if (err instanceof DriveAuthError) this.set({ needsAuth: true });
      this.set({ status: 'offline' });
    } finally {
      this.markLoaded();
    }
  }

  /** The session folder was removed (ended by the host): stop syncing and say so. */
  private folderGone() {
    this.unwatch?.();
    this.unwatch = null;
    this.set({ removed: true, status: 'offline', presence: [] });
    for (const a of this.attached.values()) this.applyRights(a.store);
    forgetCurrentSession(this.folderId);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** Takes any newer session key wrapped for our seat; our room files are then rewritten with it. */
  private async learnKeys() {
    if (!this.crypto || !(await this.crypto.learn(this.manifest.enc, this.seatId))) return;
    rememberSessionKeys(this.folderId, { ...this.crypto.secret, epochs: this.crypto.knownEpochs() });
    // Room files that could not be opened before may open now.
    this.seen.clear();
    if (this.crypto.latest > this.writtenEpoch) this.rewriteRooms();
  }

  /** Writes every room we have written before again, as snapshots under the newest key. */
  private rewriteRooms() {
    for (const o of this.outboxes.values()) if (o.snapshotId || o.chunks.some((c) => c?.id)) o.compact = true;
    this.markDirty();
  }

  /**
   * The host lets each new seat in: reads the keys it published, lists it in the manifest, and wraps
   * the later session keys for it. From then on others accept that seat's files, and only that
   * seat's (a seat file someone rewrites with other keys is not trusted).
   */
  private async admitSeats(files: DriveFile[]) {
    const enc = this.manifest.enc;
    if (!enc || !this.crypto) return;
    let next = enc;
    for (const f of files) {
      if (f.properties.nbRole !== SEAT || next.seats[f.id] || this.unadmittable.has(f.id)) continue;
      try {
        const content = await this.crypto.openJson<SeatContent>(new Uint8Array(await this.api.download(f.id)));
        if (!content.keys?.sign || !content.keys.dh) throw new Error('no keys');
        // The drive's own record of who made the seat outranks what the seat says about itself.
        const email = f.createdBy ?? f.properties.nbEmail;
        const seat: AdmittedSeat = { name: f.properties.nbName ?? 'Someone', ...(email ? { email } : {}), ...(f.createdBy ? { verified: true } : {}), keys: content.keys };
        next = await this.crypto.wrapAllFor({ ...next, seats: { ...next.seats, [f.id]: seat } }, f.id, content.keys);
      } catch (err) {
        if (err instanceof TypeError || err instanceof DriveAuthError) throw err;
        this.unadmittable.add(f.id);
      }
    }
    if (next !== enc) await this.writeManifest({ enc: next });
  }

  /** Whether a room file from this seat may change this room: admitted, not removed, and (for documents) allowed to mark up. */
  private seatMay(seat: AdmittedSeat, room: string): boolean {
    if (seat.revoked) return false;
    if (room === SESSION_ROOM) return true;
    // A verified seat is matched by its email only, so a seat cannot claim someone else's name to get their access.
    return canAddMarkups(accessFor(this.manifest, seat.verified && seat.email ? seat.email : seat.name, !!seat.host, seat.email));
  }

  /** Merges one changed file: a room file, or a seat from before room files. Our own writes are skipped. */
  private async readFile(f: DriveFile) {
    const room = ROOM_FILE.exec(f.name);
    const merge = !this.ownVersions.has(`${f.id}@${f.version}`) && (room || f.properties.nbV !== SEAT_V2);
    let data: ArrayBuffer | null = null;
    if (merge) {
      try {
        data = await this.api.download(f.id);
      } catch (err) {
        // Offline or signed out: the whole read is retried. A file removed meanwhile is skipped.
        if (err instanceof TypeError || err instanceof DriveAuthError) throw err;
        console.warn(`Drive session: could not read ${f.name}:`, err);
      }
    }
    if (data && this.crypto) {
      // Encrypted: only room files, signed by an admitted seat that may change that room.
      if (!room) return void this.seen.set(f.id, f.version);
      const seat = this.manifest.enc?.seats[room[1]!];
      if (!seat) return; // Not admitted yet: read again once the host lets the seat in.
      if (!this.seatMay(seat, room[2]!)) return void this.seen.set(f.id, f.version);
      const opened = await this.crypto.openRoom(new Uint8Array(data), seat.keys.sign);
      if (opened === 'wait') return; // A newer key, not wrapped for us yet.
      if (opened === 'bad') {
        console.warn(`Drive session: ignored ${f.name}, which its seat did not sign.`);
        return void this.seen.set(f.id, f.version);
      }
      data = opened.slice().buffer;
    }
    if (data) {
      try {
        if (room) {
          const bytes = new Uint8Array(data);
          Y.applyUpdate(this.room(room[2]!), bytes, REMOTE);
          if (room[1] === this.seatId) this.adoptOwn(room[2]!, room[4]!, Number(room[3] ?? 0), bytes);
        } else {
          const rooms = Object.entries((JSON.parse(new TextDecoder().decode(data)) as SeatContent).rooms ?? {});
          for (const [name, b64] of rooms) Y.applyUpdate(this.room(name), fromBase64(b64), REMOTE);
          // Our own seat from before room files: its rooms go into snapshots on the next save.
          if (f.id === this.seatId && rooms.length) {
            this.seatV1 = true;
            for (const [name] of rooms) Object.assign(this.outbox(name), { compact: true, full: true });
            this.markDirty();
          }
        }
      } catch (err) {
        // A damaged file is skipped rather than stopping the session for everyone.
        console.warn(`Drive session: skipped ${f.name}:`, err);
      }
    }
    this.seen.set(f.id, f.version);
  }

  /**
   * Our own room file, written on an earlier visit. A chunk's edits are not in our snapshot, so
   * the next save goes in the chunk after the last one there is, rather than over them.
   */
  private adoptOwn(room: string, kind: string, slot: number, bytes: Uint8Array) {
    // Once read, our files change only by our own writes (one tab per seat).
    if (this.synced) return;
    const o = this.outbox(room);
    o.own.push(bytes);
    if (kind === SNAPSHOT) return void (o.snapshotSize = bytes.byteLength);
    (o.chunks[slot] ??= { size: 0 }).size = bytes.byteLength;
    o.used = Math.max(o.used, slot + 1);
  }

  private buildMeta(files: DriveFile[]): SessionMeta {
    const m = this.manifest;
    const documents: SessionDocument[] = files
      .filter((f) => f.properties.nbRole === DOCUMENT && !m.removed.includes(f.id))
      .map((f) => ({ id: f.id, name: f.name, size: f.size, addedBy: f.properties.nbBy ?? '', addedAt: Date.parse(f.createdTime) || 0, version: Math.max(Number(f.properties.nbRev ?? 1) || 1, m.revisions?.[f.id] ?? 1) }))
      .sort((a, b) => a.addedAt - b.addedAt);
    const attendees: Attendee[] = [];
    for (const f of files) {
      if (f.properties.nbRole !== SEAT || !f.properties.nbName) continue;
      const seen = Number(f.properties.nbSeen ?? 0);
      const a = attendees.find((x) => x.name === f.properties.nbName);
      if (a) a.lastSeen = Math.max(a.lastSeen, seen);
      else attendees.push({ name: f.properties.nbName, ...(f.properties.nbEmail ? { email: f.properties.nbEmail } : {}), firstJoined: Date.parse(f.createdTime) || seen, lastSeen: seen });
    }
    return { id: this.folderId, name: m.name, host: m.host, createdAt: m.createdAt, status: m.status, endedAt: m.endedAt, ...(m.ended ? { ended: true } : {}), permissions: m.permissions, access: m.access, documents, attendees, invited: m.invited ?? [], expiresAt: m.expiresAt ?? null };
  }

  private buildPresence(files: DriveFile[]): Presence[] {
    const now = Date.now();
    const out: Presence[] = [];
    for (const f of files) {
      if (f.properties.nbRole !== SEAT || !f.properties.nbName) continue;
      const self = f.id === this.seatId;
      if (!self && now - Number(f.properties.nbSeen ?? 0) > ONLINE_MS) continue;
      const name = f.properties.nbName;
      const page = f.properties.nbPage ? Number(f.properties.nbPage) : null;
      out.push({
        clientId: hash(f.id),
        name,
        color: attendeeColor(name),
        docId: self ? this.here.docId : f.properties.nbDoc || null,
        page: self ? this.here.page : page,
        self,
      });
    }
    if (!this.seatId) out.push({ clientId: 0, name: this.me, color: attendeeColor(this.me), docId: this.here.docId, page: this.here.page, self: true });
    return out;
  }

  // ---- Writing: our room files, our seat's presence and, for the host, the manifest ----

  private markDirty() {
    this.dirty = true;
    if (this.opts.pollMs === 0 || this.destroyed) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = this.later(this.opts.flushMs ?? FLUSH_DELAY_MS, () => void this.flush());
  }

  /** Saves our edits (debounced after edits): each changed room's delta, or a new snapshot of it. */
  flush(): Promise<void> {
    if (this.flushing) {
      // Save again once the current write finishes, so the last edit is never left behind.
      return this.flushing.then(() => (this.dirty ? this.flush() : undefined));
    }
    // Until the folder has been read, our own room files are unknown and must not be written over.
    if (!this.dirty || !this.writable || this.snap.needsAuth || !this.synced) return Promise.resolve();
    this.dirty = false;
    // Encoded now, synchronously, so a flush started just before leaving still has everything.
    const writes = [...this.outboxes].filter(([, o]) => o.compact || o.pending.length).map(([room, o]) => this.planWrite(room, o));
    const migrating = this.seatV1;
    this.set({ syncing: true });
    this.flushing = this.saveLocally().then(() => inPool(writes, READ_CONCURRENCY, (w) => this.saveRoom(w)))
      .then(() => (migrating ? this.finishMigration() : undefined))
      .catch((err: unknown) => this.writeFailed(err))
      .finally(() => { this.flushing = null; this.set({ syncing: false, pendingChanges: this.pendingCount() }); });
    return this.flushing;
  }

  /** What to write for a room: its delta, or a full snapshot once the delta has grown too big. */
  private planWrite(room: string, o: Outbox): RoomWrite {
    const taken = o.pending.length;
    const delta = Y.mergeUpdates(o.pending);
    const held = o.chunks.slice(0, o.used).reduce((n, c) => n + (c?.size ?? 0), 0);
    if (o.compact || o.used >= CHUNKS_MAX || held + delta.byteLength > Math.max(DELTA_MAX, o.snapshotSize / 4)) {
      // Our own edits only, so a snapshot costs what we wrote rather than the whole room for every reader.
      const bytes = o.full ? Y.encodeStateAsUpdate(this.room(room)) : Y.mergeUpdates(o.own);
      if (!o.full) o.own = [bytes];
      return { room, o, kind: SNAPSHOT, slot: 0, bytes, taken };
    }
    return { room, o, kind: DELTA, slot: o.used, bytes: delta, taken };
  }

  private async saveRoom({ room, o, kind, slot, bytes, taken }: RoomWrite) {
    await this.writeRoomFile(room, o, kind, slot, bytes);
    if (kind === DELTA) {
      // Only this save's edits went up; edits made during the upload follow in the next chunk.
      o.pending.splice(0, taken);
      o.used = slot + 1;
      await this.saveLocally();
      return;
    }
    o.compact = false;
    o.snapshotSize = bytes.byteLength;
    o.pending.splice(0, taken);
    // The chunks' edits are in the snapshot now. They are left as they are (readers would only have to
    // download them again to learn nothing) and written over as the chunks are used again, from the first.
    o.used = 0;
    await this.saveLocally();
    const n = o.pending.length;
    if (!n) return;
    // Edits made during the upload go in the first chunk.
    const next = Y.mergeUpdates(o.pending);
    await this.saveLocally();
    await this.writeRoomFile(room, o, DELTA, 0, next);
    o.pending.splice(0, n);
    o.used = 1;
    await this.saveLocally();
  }

  private async writeRoomFile(room: string, o: Outbox, kind: RoomWrite['kind'], slot: number, plain: Uint8Array) {
    const id = kind === SNAPSHOT ? o.snapshotId : o.chunks[slot]?.id;
    // Encrypted sessions sign each file with our key, then seal it with the newest session key.
    const bytes = this.crypto ? await this.crypto.sealRoom(plain) : plain;
    if (this.crypto) this.writtenEpoch = Math.max(this.writtenEpoch, this.crypto.latest);
    if (id) this.ownVersions.add(`${id}@${await this.api.updateContent(id, binary(bytes))}`);
    else {
      const f = await this.api.createFile(this.folderId, roomFileName(this.seatId!, room, kind, slot), BINARY, binary(bytes), {});
      if (kind === SNAPSHOT) o.snapshotId = f.id;
      else (o.chunks[slot] ??= { size: 0 }).id = f.id;
      this.ownVersions.add(`${f.id}@${f.version}`);
    }
    if (kind === DELTA) (o.chunks[slot] ??= { size: 0 }).size = plain.byteLength;
  }

  /** Our v1 seat's rooms are all in snapshots now: empty the seat, so it is small to rewrite and read. */
  private async finishMigration() {
    const seatId = this.seatId!;
    const content: SeatContent = { v: 2 };
    this.ownVersions.add(`${seatId}@${await this.api.updateContent(seatId, json(content))}`);
    this.ownVersions.add(`${seatId}@${await this.api.updateProperties(seatId, { nbV: SEAT_V2 })}`);
    this.seatV1 = false;
  }

  private writeFailed(err: unknown) {
    this.dirty = true;
    if (err instanceof DriveAuthError) this.set({ needsAuth: true });
    else if (err instanceof DriveForbiddenError) this.set({ viewOnly: true });
    else {
      if (!(err instanceof TypeError)) console.warn('Drive session:', err);
      this.set({ status: 'offline' });
      // Try again shortly.
      if (this.opts.pollMs !== 0 && !this.destroyed) this.flushTimer = this.later(5000, () => void this.flush());
    }
  }

  setPresence(docId: string | null, page: number | null) {
    if (this.here.docId === docId && this.here.page === page) return;
    this.here = { docId, page };
    this.set({ presence: this.buildPresence(this.files) });
    if (this.opts.pollMs === 0) return;
    clearTimeout(this.presenceTimer);
    this.presenceTimer = this.later(PRESENCE_DELAY_MS, () => void this.pushPresence());
  }

  private async pushPresence(seen = Date.now()) {
    if (!this.writable || this.snap.needsAuth) return;
    const props: DriveProps = { nbSeen: String(seen), nbDoc: this.here.docId ?? '', nbPage: this.here.page != null ? String(this.here.page) : '' };
    try {
      this.ownVersions.add(`${this.seatId}@${await this.api.updateProperties(this.seatId!, props)}`);
    } catch (err) {
      if (err instanceof DriveAuthError) this.set({ needsAuth: true });
    }
  }

  private async writeManifest(patch: Partial<Manifest>) {
    if (!this.snap.isHost) throw new Error(msg('Only the session host can change the session.'));
    const next = { ...this.manifest, ...patch };
    this.manifestVersion = await this.api.updateContent(this.manifestId, this.crypto ? await this.crypto.sealManifest(next) : json(next));
    this.manifest = next;
    this.set({ meta: this.buildMeta(this.files) });
    for (const a of this.attached.values()) this.applyRights(a.store);
  }

  sendChat(text: string) {
    const trimmed = text.trim();
    if (!trimmed || this.meta.status !== 'active' || !this.writable) return;
    appendRecord(this.room(SESSION_ROOM).getArray<RecordEntry>('record'), [{ id: recordId(), at: Date.now(), author: this.me, kind: 'chat', text: trimmed.slice(0, 2000) }]);
  }

  /** Links a document's store to its room: edits flow both ways, and our own edits go in the Record. */
  async attach(docId: string, store: MarkupStore): Promise<void> {
    this.attached.get(docId)?.detach();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.loaded, new Promise((r) => (timer = setTimeout(r, 4000)))]);
    clearTimeout(timer);
    const room = this.room(docId);
    const fromStore = Symbol('store');
    const fromRoom = Symbol('room');
    Y.applyUpdate(store.yjs.doc, Y.encodeStateAsUpdate(room), fromRoom);
    Y.applyUpdate(room, Y.encodeStateAsUpdate(store.yjs.doc), fromStore);
    const toRoom = (u: Uint8Array, origin: unknown) => {
      if (origin !== fromRoom) Y.applyUpdate(room, u, fromStore);
    };
    const toStore = (u: Uint8Array, origin: unknown) => {
      if (origin !== fromStore) Y.applyUpdate(store.yjs.doc, u, fromRoom);
    };
    store.yjs.doc.on('update', toRoom);
    room.on('update', toStore);
    const unwatch = watchMarkups(room, (origin) => origin === fromStore, (changes) => {
      const name = this.meta.documents.find((d) => d.id === docId)?.name ?? 'a document';
      appendRecord(this.room(SESSION_ROOM).getArray<RecordEntry>('record'), describeChanges(changes, this.me, docId, name, Date.now()));
    });
    const detach = () => {
      store.yjs.doc.off('update', toRoom);
      room.off('update', toStore);
      unwatch();
      if (this.attached.get(docId)?.store === store) this.attached.delete(docId);
    };
    store.yjs.doc.on('destroy', detach);
    this.attached.set(docId, { store, detach });
    this.applyRights(store);
  }

  async fetchDocument(docId: string): Promise<ArrayBuffer> {
    const data = await this.api.download(docId);
    if (!this.crypto) return data;
    const plain = await this.crypto.openBytes(new Uint8Array(data));
    if (!plain) throw new Error(msg('This document is encrypted with a newer key that the host has not shared with you yet.'));
    return plain.slice().buffer;
  }

  /** A document's bytes as uploaded: sealed with the newest key in an encrypted session. */
  private async documentBody(bytes: ArrayBuffer): Promise<Blob> {
    const body = this.crypto ? await this.crypto.sealBytes(new Uint8Array(bytes)) : new Uint8Array(bytes);
    return new Blob([body as Uint8Array<ArrayBuffer>], { type: 'application/pdf' });
  }

  async addDocument(name: string, bytes: ArrayBuffer): Promise<SessionDocument> {
    if (!this.canAddDocuments) throw new Error(this.writable ? msg('The host has not allowed attendees to add documents.') : msg('You can only view this session.'));
    const file = await this.api.createFile(this.folderId, name, 'application/pdf', await this.documentBody(bytes), {
      nbRole: DOCUMENT,
      nbBy: fit('nbBy', this.me),
    });
    this.files = [...this.files, file];
    this.set({ meta: this.buildMeta(this.files) });
    this.note('document', `added ${name}`, { docId: file.id });
    return this.meta.documents.find((d) => d.id === file.id)!;
  }

  async updateDocument(docId: string, bytes: ArrayBuffer, name?: string): Promise<SessionDocument> {
    if (!this.snap.isHost) throw new Error(msg('Only the session host can update documents.'));
    const doc = this.meta.documents.find((d) => d.id === docId);
    if (!doc) throw new Error(msg('No such document in this session'));
    const version = (doc.version ?? 1) + 1;
    await this.api.updateContent(docId, await this.documentBody(bytes));
    // Kept in the manifest, which every drive can hold (OneDrive has no properties on a PDF).
    await this.writeManifest({ revisions: { ...this.manifest.revisions, [docId]: version } });
    this.files = this.files.map((f) => (f.id === docId ? { ...f, size: bytes.byteLength } : f));
    this.set({ meta: this.buildMeta(this.files) });
    this.note('document', `updated ${name ?? doc.name} to revision ${version}`, { docId });
    return this.meta.documents.find((d) => d.id === docId)!;
  }

  sendAlert(docId: string, markupId: string, page: number, text: string) {
    if (this.meta.status !== 'active') return;
    this.note('alert', text.trim().slice(0, 500), { docId, page, markupId });
  }

  async removeDocument(docId: string) {
    const doc = this.meta.documents.find((d) => d.id === docId);
    await this.writeManifest({ removed: [...this.manifest.removed, docId] });
    if (doc) this.note('document', `removed ${doc.name}`, { docId });
    this.opts.onRemoved(docId);
  }

  async update(patch: SessionUpdate) {
    const before = this.manifest;
    const next: Partial<Manifest> = {};
    if (patch.permissions) next.permissions = { ...before.permissions, ...patch.permissions };
    // Before access policies, the markup lock was the default for everyone.
    if (patch.permissions?.markup !== undefined && before.access && !patch.access) next.access = { ...before.access, default: patch.permissions.markup ? 'markup' : 'view' };
    if (patch.access) {
      next.access = patch.access;
      next.permissions = { ...(next.permissions ?? before.permissions), markup: canAddMarkups(patch.access.default) };
    }
    if (patch.name?.trim()) next.name = patch.name.trim().slice(0, 120);
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt !== null && patch.expiresAt <= Date.now()) throw new Error(msg('The end date must be in the future.'));
      next.expiresAt = patch.expiresAt;
    }
    if (patch.status === 'finished' && before.status !== 'finished') Object.assign(next, { status: 'finished', endedAt: Date.now() });
    // Record lines first: once finished, the session no longer takes edits.
    const p = next.permissions;
    if (p && !next.access && p.markup !== before.permissions.markup) this.note('session', p.markup ? 'allowed attendees to markup' : 'locked markups to the host');
    if (p && p.addDocuments !== before.permissions.addDocuments) this.note('session', p.addDocuments ? 'allowed attendees to add documents' : 'stopped attendees adding documents');
    if (next.access) this.note('session', 'updated attendee permissions');
    if (next.name) this.note('session', `renamed the session to “${next.name}”`);
    if (next.expiresAt !== undefined) this.note('session', next.expiresAt ? `set the session to end ${new Date(next.expiresAt).toLocaleString()}` : 'removed the session’s end date');
    const np = next.permissions;
    if (np && (np.saveCopy ?? true) !== (before.permissions.saveCopy ?? true)) this.note('session', np.saveCopy === false ? 'stopped attendees saving copies' : 'allowed attendees to save copies');
    if (np && (np.invite ?? true) !== (before.permissions.invite ?? true)) this.note('session', np.invite === false ? 'stopped attendees inviting others' : 'allowed attendees to invite others');
    if (next.status) this.note('session', patch.expiresAt === undefined && isExpired(this.meta) ? 'the session reached its end date and finished' : 'finished the session');
    await this.flush();
    if (this.crypto && next.access && before.enc) {
      const enc = await this.revokeSeats(before.enc, { ...before, ...next });
      if (enc !== before.enc) {
        next.enc = enc;
        this.note('session', 'changed the session key, so removed people cannot read what comes next');
        await this.flush();
      }
    }
    await this.writeManifest(next);
    if (next.enc && next.enc !== before.enc) await this.resealDocuments();
  }

  /**
   * Seats whose person no longer has any access are taken out, and a new session key is wrapped
   * for everyone else. Files they already read cannot be taken back.
   */
  private async revokeSeats(enc: EncManifest, after: Manifest): Promise<EncManifest> {
    const out = Object.entries(enc.seats).filter(([, s]) => !s.revoked && !s.host && accessFor(after, s.name, false, s.email) === 'none');
    if (!out.length || !this.crypto?.host) return enc;
    const seats = { ...enc.seats };
    for (const [id, s] of out) seats[id] = { ...s, revoked: true };
    const rotated = await this.crypto.rotate({ ...enc, seats });
    await (this.opts.hostKeys ?? appFolderHostKeys(this.api)).save(this.folderId, await this.crypto.hostKeys());
    rememberSessionKeys(this.folderId, { ...this.crypto.secret, epochs: this.crypto.knownEpochs() });
    this.rewriteRooms();
    return rotated;
  }

  /** The host seals the session's documents again with the newest key. */
  private async resealDocuments() {
    for (const d of this.meta.documents) {
      try {
        await this.api.updateContent(d.id, await this.documentBody(await this.fetchDocument(d.id)));
      } catch (err) {
        console.warn(`Drive session: could not re-encrypt ${d.name}:`, err);
      }
    }
  }

  async end() {
    if (!this.snap.isHost) throw new Error(msg('Only the host can end the session.'));
    if (!this.api.removeFolder) throw new Error(msg('This drive cannot remove the session folder.'));
    // Finishing first means attendees still open see it read-only, with this line, before the files go.
    this.note('session', 'ended the session and removed its files');
    if (this.meta.status !== 'finished') await this.update({ status: 'finished' });
    else await this.flush();
    await this.prepareCloseout();
    // Attendees who read this before the folder goes are told why; the rest find it gone.
    await this.writeManifest({ ended: true });
    await this.api.removeFolder(this.folderId);
    forgetCurrentSession(this.folderId);
    dropRecentSession(this.folderId);
    forgetSessionKeys(this.folderId);
    this.destroy();
  }

  async prepareCloseout(): Promise<void> {
    await this.saveLocally();
    await this.poll();
    await this.flush();
    await this.poll();
    if (this.pendingCount() || this.snap.localSave !== 'saved' || this.snap.status !== 'online' || this.snap.needsAuth || this.snap.viewOnly || this.snap.denied || this.snap.removed) {
      throw new Error(msg('This session still has unsynchronised changes or cannot be reached. Reconnect and try again; its files have not been removed.'));
    }
  }

  async invite(emails: string[]) {
    // An encrypted session's key never goes through the drive's invite email: the host sends the full link another way.
    const message = this.crypto
      ? msg('Join the Live Session “{name}” in redcolumn. It is end-to-end encrypted: ask {me} for the full invite link, which carries its key. The folder: {value}', { name: this.meta.name, me: this.me, value: this.snap.inviteLink.split('#')[0] })
      : msg('Join the Live Session “{name}” in redcolumn: {inviteLink}', { name: this.meta.name, inviteLink: this.snap.inviteLink });
    const failed: string[] = [];
    for (const email of emails) {
      try {
        // Every attendee writes their own seat file (presence, chat), so the folder needs write; the app limits what they may change.
        await this.api.shareWithUser(this.folderId, email, message, 'writer');
      } catch (err) {
        if (err instanceof DriveAuthError) {
          this.set({ needsAuth: true });
          throw err;
        }
        failed.push(email);
      }
    }
    // Only the host writes the manifest; others' invites still share the folder but are not listed.
    const known = this.manifest.invited ?? [];
    const invited = [...known];
    for (const e of emails) if (!failed.includes(e) && !invited.some((k) => sameName(k, e))) invited.push(e);
    if (this.snap.isHost && invited.length > known.length) await this.writeManifest({ invited });
    if (failed.length) throw new Error(msg('Could not invite {failed}.', { failed: failed.join(', ') }));
  }

  async reconnect() {
    await this.opts.authorize();
    this.set({ needsAuth: false, email: this.opts.identify?.() ?? this.snap.email ?? null });
    try {
      const isHost = await this.api.ownedByMe(this.manifestId);
      if (this.crypto && isHost) await DriveSession.loadHostKeys(this.api, this.folderId, this.crypto, this.opts);
      if (!this.seatId && !this.snap.viewOnly) {
        this.seatId = (await DriveSession.createSeat(this.api, this.folderId, this.me, this.snap.email, this.crypto)).id;
        this.releaseSeat = await claimSeat(this.folderId, this.seatId);
        if (this.rememberSeat) rememberSeat(this.folderId, this.seatId);
      }
      this.set({ isHost });
    } catch (err) {
      if (err instanceof DriveForbiddenError) this.set({ viewOnly: true });
      else throw err;
    }
    for (const a of this.attached.values()) this.applyRights(a.store);
    await Promise.all([this.flush(), this.pushPresence(), this.poll()]);
  }

  retry() {
    void this.saveLocally().catch(() => {});
    void this.poll();
    void this.flush();
  }

  leave() {
    forgetCurrentSession(this.folderId);
    void this.flush();
    // Show as away straight away rather than after the timeout.
    void this.pushPresence(0);
    this.destroy();
  }

  private later(ms: number, fn: () => void): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  private every(ms: number, fn: () => void) {
    const tick = () => {
      fn();
      if (!this.destroyed) this.later(ms, tick);
    };
    this.later(ms, tick);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unwatch?.();
    this.unwatch = null;
    this.wakePoll?.();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible);
    for (const a of [...this.attached.values()]) a.detach();
    this.listeners.clear();
    const release = this.releaseSeat;
    // A rejoin must not race an old writer clearing the same durable journal.
    void (this.flushing ?? Promise.resolve()).then(() => this.localWork).finally(() => release?.());
    this.releaseSeat = null;
  }
}

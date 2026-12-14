import type { MarkupStore } from '@nb/markup';
import { accessFor, type Access, type AccessPolicy, type Permissions, type RecordEntry, type SessionDocument, type SessionMeta } from './protocol';

/**
 * Where a session lives: a folder in the host's OneDrive (through Microsoft Graph), a folder on
 * this computer that everyone reaches through their own sync client or a file share, or a
 * redcolumn relay the team runs itself (services/relay).
 */
export type Backend = 'onedrive' | 'folder' | 'relay';

export type ConnectionStatus = 'connecting' | 'online' | 'offline';

export interface Presence {
  clientId: number;
  name: string;
  /** Microsoft email, when signed in. */
  email?: string | null;
  color: string;
  docId: string | null;
  page: number | null;
  self: boolean;
}

export interface StudioSnapshot {
  backend: Backend;
  meta: SessionMeta;
  isHost: boolean;
  me: string;
  /** This attendee's Microsoft email, when signed in. */
  email?: string | null;
  status: ConnectionStatus;
  /** Local durability and writes to the configured storage, not delivery to other reviewers. */
  pendingChanges?: number;
  localSave?: 'saving' | 'saved' | 'error';
  syncing?: boolean;
  /** Changes to review rooms, including remote changes; excludes participant presence. */
  revision?: number;
  record: RecordEntry[];
  presence: Presence[];
  /** A link that opens this session in the app. */
  inviteLink: string;
  /** Sign-in has lapsed; edits are kept and saved once the user reconnects. */
  needsAuth?: boolean;
  /** This attendee may view but not write (the folder is shared view-only with them). */
  viewOnly?: boolean;
  /** The session folder, for "Open in OneDrive". */
  folderUrl?: string;
  /** The host has taken this attendee's access away; the session no longer syncs. */
  denied?: boolean;
  /** The session folder is gone (the host ended the session); it no longer syncs. */
  removed?: boolean;
}

/** What the attendee of a snapshot may do. */
export function myAccess(snap: Pick<StudioSnapshot, 'meta' | 'me' | 'isHost' | 'email'>): Access {
  return accessFor(snap.meta, snap.me, snap.isHost, snap.email);
}

export interface SessionUpdate {
  name?: string;
  permissions?: Partial<Permissions>;
  access?: AccessPolicy;
  status?: 'finished';
  /** When the session ends by itself; null for never. */
  expiresAt?: number | null;
}

/** A joined session, whichever backend carries it. */
export interface CollabSession {
  readonly backend: Backend;
  readonly id: string;
  readonly meta: SessionMeta;
  readonly me: string;
  readonly canMarkup: boolean;
  readonly canAddDocuments: boolean;
  subscribe(listener: () => void): () => void;
  getSnapshot(): StudioSnapshot;
  setPresence(docId: string | null, page: number | null): void;
  sendChat(text: string): void;
  /** Syncs a document's markups with the session; resolves after the first sync (or a short wait offline). */
  attach(docId: string, store: MarkupStore): Promise<void>;
  fetchDocument(docId: string): Promise<ArrayBuffer>;
  addDocument(name: string, bytes: ArrayBuffer): Promise<SessionDocument>;
  removeDocument(docId: string): Promise<void>;
  /** Host: replaces a document with a new revision; its markups stay on the same pages. */
  updateDocument(docId: string, bytes: ArrayBuffer, name?: string): Promise<SessionDocument>;
  /** Sends a Markup Alert: everyone is shown the markup and can jump to it. */
  sendAlert(docId: string, markupId: string, page: number, text: string): void;
  update(patch: SessionUpdate): Promise<void>;
  /** Refresh and confirm this participant's writes before preparing a closeout archive. */
  prepareCloseout?(): Promise<void>;
  saveLocally?(): Promise<void>;
  /**
   * Host: ends the session for good. It finishes (everyone's documents become read-only), then
   * its folder and every file in it go to the drive's trash. Save anything wanted first.
   */
  end?(): Promise<void>;
  /** Invites people by email (OneDrive sessions). */
  invite?(emails: string[]): Promise<void>;
  /** Signs in again after it lapsed (OneDrive sessions); must run from a click. */
  reconnect?(): Promise<void>;
  retry(): void;
  leave(): void;
  destroy(): void;
}

const COLORS = ['#e11d48', '#2563eb', '#16a34a', '#9333ea', '#ea580c', '#0891b2', '#ca8a04', '#db2777'];

/** A stable color per attendee name, used for their presence dot and Record lines. */
export function attendeeColor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return COLORS[Math.abs(h) % COLORS.length]!;
}

/** The Record as CSV, for the session report. */
export function recordToCsv(meta: SessionMeta, record: readonly RecordEntry[]): string {
  const cell = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const docName = (id?: string) => meta.documents.find((d) => d.id === id)?.name ?? '';
  const header = ['Time', 'Author', 'Type', 'Detail', 'Document', 'Page'];
  const rows = record.map((e) => [new Date(e.at).toISOString(), e.author, e.kind, e.text, docName(e.docId), e.page != null ? e.page + 1 : ''].map(cell).join(','));
  return [header.join(','), ...rows].join('\r\n');
}

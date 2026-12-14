/**
 * The cloud-drive operations a Drive session needs. `OneDrive` implements them over Microsoft
 * Graph; tests use an in-memory fake.
 *
 * Access model: everything in a session folder is shared through one sharing link, so every
 * attendee reads it as themselves without needing per-file access.
 */

/** Custom properties on a file; each key plus value must fit in 124 bytes. */
export type DriveProps = Record<string, string>;

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  /** Increases on every content or metadata change. */
  version: string;
  size: number;
  createdTime: string;
  properties: DriveProps;
  /** Who made the file, as the drive itself reports it (not as the file claims), when it says. */
  createdBy?: string;
}

export interface DriveApi {
  /** Which drive this is (OneDrive when absent; 'folder' is a shared folder on this computer; 'relay' a redcolumn relay). */
  readonly backend?: 'onedrive' | 'folder' | 'relay';
  /** A web link that opens the session folder. */
  folderUrl?(folderId: string): string;
  /** Lists a public folder's files (read with the API key). */
  list(folderId: string): Promise<DriveFile[]>;
  /** Downloads a file in a public folder (read with the API key). */
  download(fileId: string): Promise<ArrayBuffer>;
  createFolder(name: string, properties: DriveProps): Promise<string>;
  createFile(folderId: string, name: string, mimeType: string, body: Blob, properties: DriveProps): Promise<DriveFile>;
  /** Replaces a file's content; returns the new version. */
  updateContent(fileId: string, body: Blob): Promise<string>;
  /** Merges properties; returns the new version. */
  updateProperties(fileId: string, properties: DriveProps): Promise<string>;
  /**
   * Shares a file or folder with anyone who has the link. May return the ID others open the
   * folder by from then on (OneDrive: the link's share ID), which becomes the session's ID.
   */
  shareWithLink(fileId: string, role: 'reader' | 'writer', options?: LinkOptions): Promise<string | void>;
  /** Shares with one person (a reader unless `role` says writer, so a missing role fails safe), emailing them `message`. */
  shareWithUser(fileId: string, email: string, message: string, role?: 'reader' | 'writer'): Promise<void>;
  /** Whether this user owns the file (the host owns the session's manifest). */
  ownedByMe(fileId: string): Promise<boolean>;
  /** Reads a file kept in the app's own folder (Apps/redcolumn), or null when it is not there yet. */
  readAppFile?(name: string): Promise<string | null>;
  /** Writes a file in the app's own folder, replacing one of the same name. */
  writeAppFile?(name: string, text: string): Promise<void>;
  /** Deletes one of the app's own lock files (Projects release their check-out locks this way); anything else is refused. */
  remove?(fileId: string): Promise<void>;
  /** Removes a session folder the app made and everything in it, to the drive's trash or recycle bin (Ending a session). */
  removeFolder?(folderId: string): Promise<void>;
  /**
   * Calls `onChange` as soon as anything in a folder changes (drives that can say so, such as a
   * relay), so a session reads it at once instead of at its next poll, and `onOnline` as the change
   * stream connects (the session then stops polling) and drops (it polls again). Returns a stop function.
   */
  watch?(folderId: string, onChange: () => void, onOnline?: (online: boolean) => void): () => void;
  /** Who a folder is shared with, as the drive reports it (for those allowed to see). */
  listPermissions?(folderId: string): Promise<DrivePermission[]>;
  /** Changes what one of those people (or the link) may do. */
  setPermissionRole?(folderId: string, permissionId: string, role: 'reader' | 'writer'): Promise<void>;
  /** Stops sharing with one of those people (or the link). */
  removePermission?(folderId: string, permissionId: string): Promise<void>;
}

/** One way a folder is shared. */
export interface DrivePermission {
  id: string;
  kind: 'owner' | 'user' | 'link';
  /** The person's name, or what the link is. */
  name: string;
  email?: string;
  role: 'owner' | 'reader' | 'writer';
  /** Passed down from a folder above, so it cannot be changed here. */
  inherited: boolean;
}

/** Sign-in lapsed (or was never given); retry after `reconnect`. */
/** How a sharing link is made, where the drive supports it. */
export interface LinkOptions {
  /** When the link stops letting new people in (ms since 1970). Drives that cannot expire links ignore it. */
  expires?: number;
}

export class DriveAuthError extends Error {}

/** The user may view but not change this file or folder. */
export class DriveForbiddenError extends Error {}

/** The file is locked, usually because it is open for editing (such as in Excel for the web). */
export class DriveLockedError extends Error {}

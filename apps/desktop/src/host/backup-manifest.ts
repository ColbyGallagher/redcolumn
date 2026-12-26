/**
 * What a backup holds: a snapshot, and in it the manifest of a server backup folder (`runBackup` in
 * services/server/src/admin.ts). Read as untrusted input: it names the files a restore writes.
 *
 * The limits allow 600,000 files, about 250 bytes of manifest and 450 of snapshot each. A snapshot is read
 * and written whole. Measured with 500,000 files and 80-character paths (manifest 104 MiB, snapshot
 * 187 MiB), Node 24 on Windows: listing or cleaning up 9 such backups peaks at 1.1 GiB and making one at
 * 1.2 GiB; with a single letter outside ASCII, which makes V8 keep the texts at two bytes a character, at
 * 1.3 and 1.5 GiB. Reading one snapshot blocks its thread for about 10 seconds.
 */
import { BackupError } from './backup-error';

export const DUMP_FILE = 'database.dump';
export const MANIFEST_FILE = 'manifest.json';
export const BLOBS = 'blobs';
export const MANIFEST_MAX_BYTES = 192 * 1024 * 1024;
export const MANIFEST_MAX_FILES = 600_000;

/** The version of a snapshot, and of its manifest, that lists lost files in `lost`. */
export const LOST_VERSION = 2;

export const PART_BYTES = 1024 * 1024 * 1024;
export const SNAPSHOT_MAX_BYTES = 384 * 1024 * 1024;
export const BACKUP_KINDS = ['scheduled', 'manual', 'before-update'] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

export interface Part {
  object: string;
  size: number;
}

export interface Snapshot {
  /** `LOST_VERSION` when the manifest lists files that are lost, so that an app without that refuses it. */
  version: 1 | typeof LOST_VERSION;
  createdAt: string;
  kind: BackupKind;
  manifest: string;
  parts: Record<string, Part[]>;
  settings: Record<string, string>;
}

/** Every part a snapshot names, without a second list of them all. */
export function* partsOf(snapshot: Snapshot): Generator<Part> {
  for (const parts of Object.values(snapshot.parts)) yield* parts;
}

export interface ManifestFile {
  /** Relative to the backup folder, with forward slashes. */
  path: string;
  sha256: string;
  sizeBytes: number;
}

/** How near a backup is to the limits, from 0 to 1. Above 1 it cannot be made: warn well before. */
export function limitUsed(manifestBytes: number, files: number, snapshotBytes: number): number {
  return Math.max(manifestBytes / MANIFEST_MAX_BYTES, files / MANIFEST_MAX_FILES, snapshotBytes / SNAPSHOT_MAX_BYTES);
}

export const SNAPSHOT_NAME = /^(\d{8}T\d{6}Z)-[0-9a-f]{16}$/;

/** A time as snapshot names write it. */
export const stamp = (date: Date) => date.toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';

/** When a backup was made, from its file name. */
export function snapshotTime(name: string): Date {
  const n = SNAPSHOT_NAME.exec(name)![1]!;
  return new Date(`${n.slice(0, 4)}-${n.slice(4, 6)}-${n.slice(6, 8)}T${n.slice(9, 11)}:${n.slice(11, 13)}:${n.slice(13, 15)}Z`);
}

/** Whether a file may be a snapshot by its name: the form, and a time that exists. */
export function isSnapshotName(name: string): boolean {
  const written = SNAPSHOT_NAME.exec(name)?.[1];
  if (!written) return false;
  const time = snapshotTime(name);
  // 30 February is read as a day in March, and month 13 as no time at all.
  return !Number.isNaN(time.getTime()) && stamp(time) === written;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** A relative path that means the same file, inside the folder, on every system. */
export function isSafePath(path: string): boolean {
  return (
    path.length <= 1024 &&
    path.split('/').every(
      (part) =>
        part !== '' && part !== '.' && part !== '..' && part.length <= 255 &&
        !/[\u0000-\u001f<>:"\\|?*]/.test(part) && !/[. ]$/.test(part) && !RESERVED.test(part),
    )
  );
}

function entry(raw: unknown, path: string): ManifestFile {
  const { sha256, sizeBytes } = (raw ?? {}) as Partial<ManifestFile>;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(sizeBytes) || sizeBytes! < 0) {
    throw new BackupError('source_invalid');
  }
  return { path, sha256, sizeBytes: sizeBytes! };
}

/**
 * The files a backup holds: the database first, then each blob. A version 2 manifest also names files that
 * were lost before it was made: they are checked as the rest are, and are not among these.
 */
export function manifestFiles(text: string): ManifestFile[] {
  let raw: { version?: unknown; database?: { file?: unknown }; blobs?: unknown; lost?: unknown };
  try {
    raw = JSON.parse(text) ?? {};
  } catch {
    throw new BackupError('source_invalid');
  }
  if (typeof raw.version === 'number' && raw.version > LOST_VERSION) throw new BackupError('newer_version');
  if ((raw.version !== 1 && raw.version !== LOST_VERSION) || raw.database?.file !== DUMP_FILE || !Array.isArray(raw.blobs)) {
    throw new BackupError('source_invalid');
  }
  const lost: unknown = raw.version === LOST_VERSION ? raw.lost : [];
  if (!Array.isArray(lost) || (raw.version === LOST_VERSION && lost.length === 0)) throw new BackupError('source_invalid');
  if (raw.blobs.length + lost.length >= MANIFEST_MAX_FILES) throw new BackupError('too_large');

  const seen = new Set<string>();
  const blobEntry = (blob: unknown) => {
    const path = (blob as { path?: unknown } | null)?.path;
    if (typeof path !== 'string' || !isSafePath(path)) throw new BackupError('source_invalid');
    // Windows and macOS do not tell these apart.
    const folded = path.normalize('NFC').toUpperCase();
    if (seen.has(folded)) throw new BackupError('source_invalid');
    seen.add(folded);
    return entry(blob, `${BLOBS}/${path}`);
  };
  const files = [entry(raw.database, DUMP_FILE), ...raw.blobs.map(blobEntry)];
  const gone = lost.map(blobEntry);

  const sizes = new Map<string, number>();
  for (const file of [...files, ...gone]) {
    if ((sizes.get(file.sha256) ?? file.sizeBytes) !== file.sizeBytes) throw new BackupError('source_invalid');
    sizes.set(file.sha256, file.sizeBytes);
  }
  // Content that is kept is not lost.
  const kept = new Set(files.map((file) => file.sha256));
  if (gone.some((file) => kept.has(file.sha256))) throw new BackupError('source_invalid');
  return files;
}

/** A manifest with the files of this content taken from its blobs and named as lost. */
export function withLost(text: string, lost: ReadonlySet<string>): string {
  const manifest = JSON.parse(text) as { blobs: { sha256: string }[] };
  const blobs = manifest.blobs.filter((blob) => !lost.has(blob.sha256));
  const gone = manifest.blobs.filter((blob) => lost.has(blob.sha256));
  return `${JSON.stringify({ ...manifest, version: LOST_VERSION, blobs, lost: gone }, null, 2)}\n`;
}

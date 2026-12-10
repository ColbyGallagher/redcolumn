import { listFiles, removeFile, type StoredFile } from '../storage/fileStore';
import { announceDraftDeleted, writeDraft } from './derivedDrafts';

/** Deletes a working copy from this device, its markups with it, and closes its tab. */
export async function deleteWorkingCopy(fileId: string, file?: StoredFile): Promise<void> {
  const stored = file ?? (await listFiles()).find((f) => f.id === fileId);
  announceDraftDeleted(fileId);
  if (stored) await removeFile(stored);
  writeDraft(fileId, null);
  // The id is never used again, so its markups would only be left behind. This waits for the
  // closing tab to let go of them.
  indexedDB.deleteDatabase(`nb-markups-${fileId}`);
}

import { listFiles, removeFile } from '../storage/fileStore';
import { announceDraftDeleted, writeDraft } from './derivedDrafts';

/**
 * Deletes a working copy from this device, its markups with it, and closes its tab. If the file
 * cannot be removed, it throws with the tab still open.
 */
export async function deleteWorkingCopy(fileId: string): Promise<void> {
  // Read now: a page operation gives the entry new contents.
  const stored = (await listFiles()).find((f) => f.id === fileId);
  if (stored) await removeFile(stored);
  announceDraftDeleted(fileId);
  writeDraft(fileId, null);
  // The id is never used again, so its markups would only be left behind. This waits for the
  // closing tab to let go of them.
  indexedDB.deleteDatabase(`nb-markups-${fileId}`);
}

import { msg } from '@nb/i18n';
import { ServerClientError } from '../connect/client';
import { listFiles, readFile, saveFile, type StoredFile } from '../storage/fileStore';
import { issuedFileName, issueFile, mayDerive, newDraftId, unissuedDraftsOf, writeDraft, type DerivedDraft, type DraftContents, type IssueAttempt } from './derivedDrafts';
import { derivedFileBytes } from './derivedFile';
import { getOpenInfo, getRevisionFile, type RevisionTarget } from './documentsApi';
import { serverWorkspace } from './serverWorkspace';
import { readSheetsOfFile, sha256Hex, uploadPdf } from './upload';

/** Making a working copy of a server revision, and issuing it as a new revision. */

export interface WorkingCopy {
  file: StoredFile;
  bytes: ArrayBuffer;
}

/**
 * A working copy of the revision in this device's library, for a project or server admin to
 * change. One already started and not issued is carried on with.
 */
export async function createWorkingCopy(target: RevisionTarget, userId: string): Promise<WorkingCopy> {
  const fetchImpl = serverWorkspace.fetchAs(userId);
  const info = await getOpenInfo(target, fetchImpl);
  // The server refuses the issue itself; this keeps the file tools from being offered for nothing.
  const { user } = serverWorkspace.getSnapshot();
  if (!mayDerive(info.role, user?.id === userId ? user : null)) throw new ServerClientError(403, 'forbidden');
  const of = { origin: serverWorkspace.storageKey, userId, documentId: target.documentId, sourceRevisionId: target.revisionId };
  const started = new Set(unissuedDraftsOf(of));
  const kept = (await listFiles()).find((f) => started.has(f.id));
  if (kept) return { file: kept, bytes: await readFile(kept.hash) };

  const bytes = await getRevisionFile(target, fetchImpl);
  if ((await sha256Hex(bytes)) !== info.revision.fileSha256) throw new Error(msg('The file from the server does not match what was uploaded.'));
  const id = newDraftId();
  const name = msg('Draft from revision {label} of {number}.pdf', { label: info.revision.label, number: info.document.number }).replace(/[/\\]/g, '-');
  // Written before the file, so a working copy is never in the library without saying what it is.
  writeDraft(id, { ...of, projectId: target.projectId, documentNumber: info.document.number, sourceLabel: info.revision.label });
  const file = await saveFile(name, bytes.slice(0), id);
  return { file, bytes };
}

export interface IssueRequest {
  label: string;
  summary: string;
  /** Kept between tries, so a dropped upload carries on. */
  attempt: IssueAttempt;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

/** Uploads the working copy as a new revision of its document, saying which revision it came from. */
export async function issueWorkingCopy(draft: DerivedDraft, file: StoredFile, contents: DraftContents, request: IssueRequest): Promise<void> {
  const upload = await issueFile(request.attempt, async () => {
    const fallbackFont: NonNullable<Parameters<typeof derivedFileBytes>[2]>['fallbackFont'] = async (doc, name, text) =>
      (await import('../documents/archiveFonts')).embedFontForText(doc, name, text);
    const bytes = await derivedFileBytes(await readFile(file.hash), contents, { fallbackFont });
    return new File([bytes as Uint8Array<ArrayBuffer>], issuedFileName(draft.documentNumber), { type: 'application/pdf' });
  });
  await uploadPdf(draft.projectId, upload, {
    attempt: request.attempt.upload,
    revision: {
      documentId: draft.documentId,
      revisionLabel: request.label,
      derivedFrom: { revisionId: draft.sourceRevisionId, summary: request.summary },
    },
    readSheetSuggestions: readSheetsOfFile,
    fetchImpl: serverWorkspace.fetchAs(draft.userId),
    ...(request.onProgress ? { onProgress: request.onProgress } : {}),
  });
}

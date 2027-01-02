import { msg } from '@nb/i18n';
import { useId } from 'react';
import type { DocumentSummary } from './documentsApi';
import { createSessionBlock, MAX_REVIEW_SESSION_DOCUMENTS } from './reviewSessions';

/** "Create review session…" for the ticked documents, or why it cannot be done just now. */
export function CreateSessionAction({
  documents,
  offline,
  olderServer,
  onCreate,
}: {
  documents: readonly DocumentSummary[];
  offline: boolean;
  olderServer: boolean;
  onCreate: () => void;
}) {
  const reasonId = useId();
  const block = createSessionBlock(documents, { offline, olderServer });
  const reason =
    block === 'offline'
      ? msg('You are offline. Reconnect to create a review session.')
      : block === 'older_server'
        ? msg('This server needs updating before it can manage review sessions.')
        : block === 'none_ready'
          ? msg('None of the selected documents has a ready revision yet.')
          : block === 'too_many'
            ? msg('A review session holds up to {max} documents.', { max: MAX_REVIEW_SESSION_DOCUMENTS })
            : null;
  return (
    <>
      <button
        type="button"
        className="btn documents-btn"
        aria-haspopup="dialog"
        aria-describedby={reason ? reasonId : undefined}
        disabled={!!reason}
        onClick={onCreate}
      >
        {msg('Create review session…')}
      </button>
      {reason && (
        <span id={reasonId} className="documents-selection-reason">
          {reason}
        </span>
      )}
    </>
  );
}

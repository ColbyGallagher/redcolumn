import { msg } from '@nb/i18n';
import { useEffect, useSyncExternalStore } from 'react';
import { MAX_DETAILS } from '../desktop/actionText';
import { allowAssistant, assistantPrompt, assistantPromptDetails, denyAssistant, subscribeAssistantPrompt } from '../desktop/assistantConfirm';

/** Allow or Deny for a destructive assistant action. Deny is focused so Enter does not allow it. */
export function AssistantConfirmDialog() {
  const message = useSyncExternalStore(subscribeAssistantPrompt, assistantPrompt, () => null);
  const details = useSyncExternalStore(subscribeAssistantPrompt, assistantPromptDetails, assistantPromptDetails);
  useEffect(() => {
    if (!message) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        denyAssistant();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [message]);
  if (!message) return null;
  return (
    <div className="modal-backdrop assistant-confirm" onMouseDown={denyAssistant}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="assistant-confirm-title" onMouseDown={(e) => e.stopPropagation()}>
        <h3 id="assistant-confirm-title">{msg('Allow the assistant?')}</h3>
        <p>{message}</p>
        {details.length > 0 && (
          <ul className="assistant-confirm-details">
            {details.slice(0, MAX_DETAILS).map((line, i) => (
              <li key={i}>{line}</li>
            ))}
            {details.length > MAX_DETAILS && <li className="more">{msg('and {count} more', { count: details.length - MAX_DETAILS })}</li>}
          </ul>
        )}
        <div className="actions">
          <button type="button" className="btn" autoFocus onClick={denyAssistant}>
            {msg('Deny')}
          </button>
          <button type="button" className="btn primary" onClick={allowAssistant}>
            {msg('Allow')}
          </button>
        </div>
      </div>
    </div>
  );
}

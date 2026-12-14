import { msg } from '@nb/i18n';
import { useEffect, useRef, useState } from 'react';
import { useSettings } from '../settings/settings';

/** Edits one markup's comment (right-click → Add Comment). Ctrl+Enter saves, Escape cancels. */
export function CommentDialog({ title, initial, onSave, onClose }: { title: string; initial: string; onSave: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  const { spellCheck } = useSettings();
  useEffect(() => {
    const el = ref.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    // Pointer events, not mouse ones: a finger's tap opens this window on its pointerup (a punch item
    // placed), and the mousedown the browser then makes up for that tap would land on the backdrop and
    // close it at once.
    <div className="modal-backdrop" onPointerDown={onClose}>
      <form
        className="modal comment-dialog"
        role="dialog"
        aria-label={title}
        onPointerDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          onSave(text);
        }}
      >
        <h3>{title}</h3>
        <textarea
          spellCheck={spellCheck}
          ref={ref}
          value={text}
          rows={5}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) onSave(text);
          }}
          placeholder={msg('Comment')}
        />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary">
            {msg('OK')}
          </button>
        </div>
      </form>
    </div>
  );
}

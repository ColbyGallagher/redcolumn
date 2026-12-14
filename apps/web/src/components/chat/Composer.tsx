import { msg } from '@nb/i18n';
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { activeMention, chipBefore, insertMention, mentionRanges, rankMentions, type ActiveMention, type Mentionable, type MentionKind } from '../../chat/mentions';

interface Props {
  value: string;
  onChange: (text: string) => void;
  /** Mentions picked so far; the ones still in the text are sent. */
  picked: readonly Mentionable[];
  onPick: (item: Mentionable) => void;
  options: () => Mentionable[];
  busy: boolean;
  onSend: () => void;
  onStop: () => void;
  placeholder: string;
}

const kindLabel = (kind: MentionKind) => {
  switch (kind) {
    case 'document':
      return msg('Document');
    case 'sheet':
      return msg('Sheet');
    case 'image':
      return msg('Picture');
    case 'attachment':
      return msg('Attachment');
    case 'model':
      return msg('3D model');
  }
};

function KindIcon({ kind }: { kind: MentionKind }) {
  const d =
    kind === 'document'
      ? 'M4 1.5h5l3 3v10H4zM9 1.5v3h3'
      : kind === 'sheet'
        ? 'M2 3h12v10H2zM2 10h12M10 10v3'
        : kind === 'image'
          ? 'M2 3h12v10H2zM2 11l3.5-3.5 3 3 2-2L14 12M10.5 6.2a.9.9 0 1 0 .01 0'
          : kind === 'model'
            ? 'M8 1.5l6 3.2v6.6L8 14.5l-6-3.2V4.7zM2 4.7l6 3.3 6-3.3M8 8v6.5'
            : 'M10.5 4.5L5.8 9.2a1.3 1.3 0 0 0 1.8 1.8l5-5a2.5 2.5 0 0 0-3.5-3.5L3.9 7.6a3.7 3.7 0 0 0 5.2 5.2l4-4';
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" d={d} />
    </svg>
  );
}

/**
 * The message box. "@" offers the open documents, sheets and media; a picked one shows as a chip
 * (drawn behind the text, so the box stays a plain text field) and Backspace removes it whole.
 */
export function Composer({ value, onChange, picked, onPick, options, busy, onSend, onStop, placeholder }: Props) {
  const box = useRef<HTMLTextAreaElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<ActiveMention | null>(null);
  const [index, setIndex] = useState(0);
  const all = useMemo(() => (active ? options() : []), [active !== null, options]);
  const found = active ? rankMentions(all, active.query) : [];
  const open = !!active && found.length > 0;

  // The box grows with its text, up to a limit, then scrolls.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, el.scrollHeight)}px`;
  }, [value]);

  const look = (text: string, caret: number) => {
    const m = activeMention(text, caret);
    setActive(m);
    setIndex(0);
  };
  const pick = (item: Mentionable) => {
    const el = box.current;
    if (!el || !active) return;
    const out = insertMention(value, active, el.selectionStart, item);
    onPick(item);
    onChange(out.text);
    setActive(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(out.caret, out.caret);
    });
  };

  // The text again, behind the box, with each chip marked.
  const ranges = mentionRanges(value, picked);
  const layers: ReactNode[] = [];
  let at = 0;
  ranges.forEach((r, i) => {
    layers.push(value.slice(at, r.start));
    layers.push(
      <mark key={i} className={`chat-chip ${r.item.kind}`}>
        {value.slice(r.start, r.end)}
      </mark>,
    );
    at = r.end;
  });
  layers.push(`${value.slice(at)}\n`);

  return (
    <form
      className="chat-composer"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) onSend();
      }}
    >
      {open && (
        <ul className="chat-mentions" role="listbox" aria-label={msg('Mention')}>
          {found.map((item, i) => (
            <li key={item.key} role="option" aria-selected={i === index} className={i === index ? 'on' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(item)} onMouseEnter={() => setIndex(i)}>
              <span className={`chat-mention-icon ${item.kind}`}>
                <KindIcon kind={item.kind} />
              </span>
              <span className="chat-mention-text">
                <span className="chat-mention-label">{item.label}</span>
                <span className="chat-mention-detail">{item.detail ? `${kindLabel(item.kind)} · ${item.detail}` : kindLabel(item.kind)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="chat-composer-field">
        <div className="chat-composer-backdrop" ref={backdrop} aria-hidden="true">
          {layers}
        </div>
        <textarea
          ref={box}
          value={value}
          rows={1}
          aria-label={msg('Message')}
          placeholder={placeholder}
          spellCheck
          onChange={(e) => {
            onChange(e.target.value);
            look(e.target.value, e.target.selectionStart);
          }}
          onScroll={(e) => {
            if (backdrop.current) backdrop.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onClick={(e) => look(value, e.currentTarget.selectionStart)}
          onBlur={() => setActive(null)}
          onKeyDown={(e) => {
            if (open) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                pick(found[index]!);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setActive(null);
                return;
              }
            }
            const el = e.currentTarget;
            if (e.key === 'Backspace' && el.selectionStart === el.selectionEnd) {
              const chip = chipBefore(value, el.selectionStart, picked);
              if (chip) {
                e.preventDefault();
                onChange(value.slice(0, chip.start) + value.slice(chip.end));
                requestAnimationFrame(() => el.setSelectionRange(chip.start, chip.start));
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!busy) onSend();
            }
          }}
        />
      </div>
      <div className="chat-composer-bar">
        <span className="chat-composer-hint">{msg('@ to mention a document, sheet or picture · Shift+Enter for a new line')}</span>
        {busy ? (
          <button type="button" className="chat-send stop" onClick={onStop} aria-label={msg('Stop')} title={msg('Stop')}>
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor" />
            </svg>
          </button>
        ) : (
          <button type="submit" className="chat-send" disabled={!value.trim()} aria-label={msg('Send')} title={msg('Send (Enter)')}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />
            </svg>
          </button>
        )}
      </div>
    </form>
  );
}

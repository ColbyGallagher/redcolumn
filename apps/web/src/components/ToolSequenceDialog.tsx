import { msg } from '@nb/i18n';
import { useId, useState } from 'react';
import type { ToolSequence } from '@nb/markup';
import { formatNumber } from '../markup/sequence';

interface Props {
  /** The tool's name, for the title. */
  name: string;
  sequence?: ToolSequence;
  /** The new settings; undefined turns numbering off. */
  onOk: (sequence: ToolSequence | undefined) => void;
  onCancel: () => void;
}

/** A Tool Library tool's Sequence…: how each copy it places is numbered. */
export function ToolSequenceDialog({ name, sequence, onOk, onCancel }: Props) {
  const id = useId();
  const [on, setOn] = useState(true);
  const [prefix, setPrefix] = useState(sequence?.prefix ?? '');
  const [suffix, setSuffix] = useState(sequence?.suffix ?? '');
  const [start, setStart] = useState(String(sequence?.start ?? 1));
  const [increment, setIncrement] = useState(String(sequence?.increment ?? 1));
  const [digits, setDigits] = useState(String(sequence?.digits ?? 1));

  const whole = (s: string, min: number, max: number) => (/^\d+$/.test(s.trim()) && Number(s) >= min && Number(s) <= max ? Number(s) : null);
  const first = whole(start, 0, 999_999_999);
  const step = whole(increment, 1, 999_999);
  const width = whole(digits, 1, 12);
  const next: ToolSequence | null =
    first !== null && step !== null && width !== null
      ? { start: first, increment: step, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}), ...(width > 1 ? { digits: width } : {}) }
      : null;

  const field = (label: string, value: string, set: (v: string) => void, numeric: boolean) => (
    <>
      <label htmlFor={`${id}-${label}`}>{label}</label>
      <input id={`${id}-${label}`} value={value} disabled={!on} inputMode={numeric ? 'numeric' : undefined} maxLength={40} onChange={(e) => set(e.target.value)} />
    </>
  );

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <form
        className="modal"
        role="dialog"
        aria-label={msg('Sequence')}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (!on) onOk(undefined);
          else if (next) onOk(next);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
        }}
      >
        <h3>{msg('Sequence · {name}', { name })}</h3>
        <label>
          <input type="checkbox" autoFocus checked={on} onChange={(e) => setOn(e.target.checked)} /> {msg('Number each copy')}
        </label>
        <div className="form-grid">
          {field(msg('Prefix'), prefix, setPrefix, false)}
          {field(msg('Suffix'), suffix, setSuffix, false)}
          {field(msg('Start'), start, setStart, true)}
          {field(msg('Increment'), increment, setIncrement, true)}
          {field(msg('Digits'), digits, setDigits, true)}
        </div>
        <p className="scale-note">{on && next ? msg('Starts at {value}, then goes on from the highest number in the document.', { value: formatNumber(next, next.start) }) : ''}</p>
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={on && !next}>
            {msg('OK')}
          </button>
        </div>
      </form>
    </div>
  );
}

import { msg } from '@nb/i18n';
import { useId, useState } from 'react';
import type { ToolSequence } from '@nb/markup';
import { formatNumber } from '../markup/sequence';

/**
 * A sequence's boxes: prefix, suffix, start, increment and digits. `onChange` gets the settings
 * typed, or null while one of the numbers cannot be used.
 */
export function SequenceFields({ sequence, disabled, onChange }: { sequence?: ToolSequence; disabled?: boolean; onChange: (sequence: ToolSequence | null) => void }) {
  const id = useId();
  const [typed, setTyped] = useState(() => ({
    prefix: sequence?.prefix ?? '',
    suffix: sequence?.suffix ?? '',
    start: String(sequence?.start ?? 1),
    increment: String(sequence?.increment ?? 1),
    digits: String(sequence?.digits ?? 1),
  }));

  const whole = (s: string, min: number, max: number) => (/^\d+$/.test(s.trim()) && Number(s) >= min && Number(s) <= max ? Number(s) : null);
  const read = ({ prefix, suffix, start, increment, digits }: typeof typed): ToolSequence | null => {
    const first = whole(start, 0, 999_999_999);
    const step = whole(increment, 1, 999_999);
    const width = whole(digits, 1, 12);
    return first !== null && step !== null && width !== null
      ? { start: first, increment: step, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}), ...(width > 1 ? { digits: width } : {}) }
      : null;
  };

  const field = (label: string, key: keyof typeof typed, numeric: boolean) => (
    <>
      <label htmlFor={`${id}-${key}`}>{label}</label>
      <input
        id={`${id}-${key}`}
        value={typed[key]}
        disabled={disabled}
        inputMode={numeric ? 'numeric' : undefined}
        maxLength={40}
        onChange={(e) => {
          const next = { ...typed, [key]: e.target.value };
          setTyped(next);
          onChange(read(next));
        }}
      />
    </>
  );

  return (
    <div className="form-grid">
      {field(msg('Prefix'), 'prefix', false)}
      {field(msg('Suffix'), 'suffix', false)}
      {field(msg('Start'), 'start', true)}
      {field(msg('Increment'), 'increment', true)}
      {field(msg('Digits'), 'digits', true)}
    </div>
  );
}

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
  const [on, setOn] = useState(true);
  const [next, setNext] = useState<ToolSequence | null>(sequence ?? { start: 1, increment: 1 });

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
        <SequenceFields sequence={sequence} disabled={!on} onChange={setNext} />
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

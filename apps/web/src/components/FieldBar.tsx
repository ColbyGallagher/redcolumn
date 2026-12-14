import { useEffect, useState } from 'react';
import { msg } from '@nb/i18n';
import type { Command } from '../commands/appCommands';
import { RIBBON_ICONS } from './Ribbon';

/**
 * The field bar: on a phone or tablet (a touch screen), the punch-walk commands in finger-sized
 * buttons over the bottom of the drawing, so a punch item can be placed, photographed and moved
 * through its statuses without the ribbon. Hidden with a mouse.
 */

/** The commands, in order, with the short name each button shows. */
export const FIELD_COMMANDS: readonly { id: string; label: () => string }[] = [
  { id: 'punch.item', label: () => msg('Punch') },
  { id: 'capture.addPhotos', label: () => msg('Photo') },
  { id: 'punch.nextStatus', label: () => msg('Status') },
  { id: 'tool.select', label: () => msg('Select') },
  { id: 'edit.undo', label: () => msg('Undo') },
];

const COARSE = '(pointer: coarse)';

export function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(() => typeof matchMedia === 'function' && matchMedia(COARSE).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia(COARSE);
    const update = () => setCoarse(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return coarse;
}

export function FieldBar({ commands }: { commands: ReadonlyMap<string, Command> }) {
  const coarse = useCoarsePointer();
  if (!coarse) return null;
  return (
    <div className="field-bar" role="toolbar" aria-label={msg('Field')}>
      {FIELD_COMMANDS.map(({ id, label }) => {
        const c = commands.get(id);
        if (!c || c.managed) return null;
        return (
          <button
            key={id}
            type="button"
            className={`field-btn${c.checked ? ' active' : ''}`}
            data-field-command={id}
            disabled={!c.enabled}
            aria-pressed={c.checked === undefined ? undefined : c.checked}
            title={!c.enabled && c.hint ? c.hint : c.label}
            onClick={() => c.run()}
          >
            <span className="field-icon" aria-hidden="true">
              {RIBBON_ICONS[id] ?? FIELD_ICONS[id]}
            </span>
            <span className="field-label">{label()}</span>
          </button>
        );
      })}
    </div>
  );
}

const icon = (d: string) => (
  <svg viewBox="0 0 16 16" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);

/** Icons for the field commands the ribbon has none for. */
const FIELD_ICONS: Record<string, ReturnType<typeof icon>> = {
  'punch.item': icon('M4 14.5V2h8l-2 3 2 3H4'),
  'capture.addPhotos': icon('M2 5h3l1.5-2h3L11 5h3v8H2zM8 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5'),
  'punch.nextStatus': icon('M2.5 8h9M8.5 4.5 12 8l-3.5 3.5M14 3v10'),
  'tool.select': icon('M3 2l9 5-4 1.2L6.5 13z'),
  'edit.undo': icon('M5.5 3 2.5 6l3 3M2.5 6h7a4 4 0 0 1 0 8H7'),
};

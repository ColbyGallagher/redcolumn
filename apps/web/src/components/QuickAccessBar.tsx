import type { ReactNode } from 'react';
import { msg } from '@nb/i18n';
import type { Command } from '../commands/appCommands';
import { shortcutLabel } from '../commands/shortcuts';
import { RIBBON_ICONS } from './Ribbon';

const icon = (d: string): ReactNode => (
  <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
    <path fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" d={d} />
  </svg>
);

/** Icons for commands the ribbon draws as text; others show their name. */
const QAT_ICONS: Record<string, ReactNode> = {
  'file.save': icon('M2.5 2.5h9l2 2v9h-11zM5 2.5v4h6v-4M5 13.5v-4h6v4'),
  'file.saveAs': icon('M2.5 2.5h9l2 2v4M2.5 2.5v11h6M5 2.5v4h6v-4M10 13.5l4-4M12.5 8l1.5 1.5'),
  'file.print': icon('M4.5 6V2.5h7V6M4.5 11.5h-2v-5h11v5h-2M4.5 9.5h7v4h-7z'),
  'file.open': icon('M1.5 4V13h11l2-6h-11l-2 6M1.5 4h4l1.5 1.5h5V7'),
};

interface Props {
  commands: ReadonlyMap<string, Command>;
  ids: readonly string[];
  onCustomize: () => void;
}

/**
 * The Quick Access Toolbar: commands the user picked (Save, Undo, Redo and Print to start with),
 * one click away whatever ribbon tab is showing. Right-click a button to remove it; the arrow
 * opens Customize Toolbars.
 */
export function QuickAccessBar({ commands, ids, onCustomize }: Props) {
  return (
    <div className="qat" role="toolbar" aria-label={msg('Quick Access Toolbar')}>
      {ids.map((id) => {
        const c = commands.get(id);
        // Removed by the organisation's policy, or not in this version of the app.
        if (!c || c.managed) return null;
        const key = shortcutLabel(id);
        const glyph = RIBBON_ICONS[id] ?? QAT_ICONS[id];
        return (
          <button
            key={id}
            type="button"
            className={`qat-btn${c.checked ? ' active' : ''}${glyph ? '' : ' text'}`}
            data-qat-command={id}
            disabled={!c.enabled}
            aria-pressed={c.checked === undefined ? undefined : c.checked}
            aria-label={msg('{command} (Quick Access Toolbar)', { command: c.label.replace(/…$/, '') })}
            title={!c.enabled && c.hint ? c.hint : `${c.label}${key ? ` (${key})` : ''}`}
            onClick={() => c.run()}
          >
            {glyph ?? c.label.replace(/…$/, '')}
          </button>
        );
      })}
      <button type="button" className="qat-btn qat-more" aria-label={msg('Customize Quick Access Toolbar')} title={msg('Customize Quick Access Toolbar')} onClick={onCustomize}>
        <span aria-hidden="true">▾</span>
      </button>
    </div>
  );
}

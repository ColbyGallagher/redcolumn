import { msg } from '@nb/i18n';
import { findPanel, spotOf, type DockLayout, type DockSpot } from '../workspace/dockLayout';

/** Where Arrange Panels can put a panel: a dock spot, its own window, or hidden. */
export type PanelChoice = DockSpot | 'window' | 'hidden';

interface Props {
  /** The panels to arrange, in rail order, with their names. */
  panels: readonly { id: string; title: string; canHide: boolean }[];
  dock: DockLayout;
  hidden: readonly string[];
  /** Whether the window is wide enough for the right side, the bottom dock and stacks (else panels share the left drawer). */
  wide: boolean;
  onChoose: (id: string, choice: PanelChoice) => void;
  onShift: (id: string, delta: -1 | 1) => void;
  onReset: () => void;
  onClose: () => void;
}

/**
 * Window › Arrange Panels: every panel with where it goes, picked from a list, and Up and Down to
 * change its place among its neighbours. It does with the keyboard what dragging panels does.
 */
export function ArrangePanelsDialog({ panels, dock, hidden, wide, onChoose, onShift, onReset, onClose }: Props) {
  const spots: { value: PanelChoice; label: string }[] = [
    { value: 'left', label: msg('Left side') },
    ...(wide
      ? [
          { value: 'right' as const, label: msg('Right side') },
          { value: 'bottom' as const, label: msg('Bottom dock') },
          { value: 'belowLeft' as const, label: msg('Stacked below the left panel') },
          { value: 'belowRight' as const, label: msg('Stacked below the right panel') },
        ]
      : []),
    { value: 'window', label: msg('Its own window') },
  ];
  const choiceOf = (id: string): PanelChoice => (hidden.includes(id) ? 'hidden' : dock.floating.includes(id) ? 'window' : (spotOf(dock, id) ?? 'left'));
  const neighbours = (id: string) => {
    const place = findPanel(dock, id);
    const tabs = place ? dock[place.zone][place.stack]!.tabs : [];
    return { first: !place || place.index === 0, last: !place || place.index === tabs.length - 1 };
  };
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal arrange-panels"
        role="dialog"
        aria-label={msg('Arrange Panels')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      >
        <h3>{msg('Arrange Panels')}</h3>
        <p>{msg('Choose where each panel goes. Panels in the same place show as tabs; Up and Down change their order.')}</p>
        <table className="arrange-panels-list">
          <thead>
            <tr>
              <th scope="col">{msg('Panel')}</th>
              <th scope="col">{msg('Where')}</th>
              <th scope="col">{msg('Order')}</th>
            </tr>
          </thead>
          <tbody>
            {panels.map(({ id, title, canHide }) => {
              const choice = choiceOf(id);
              const { first, last } = neighbours(id);
              return (
                <tr key={id} data-arrange-panel={id}>
                  <th scope="row">{title}</th>
                  <td>
                    <select aria-label={msg('Where {panel} goes', { panel: title })} value={choice} onChange={(e) => onChoose(id, e.target.value as PanelChoice)}>
                      {spots.map((s) => (
                        <option key={s.value} value={s.value}>
                          {s.label}
                        </option>
                      ))}
                      {(canHide || choice === 'hidden') && <option value="hidden">{msg('Hidden')}</option>}
                    </select>
                  </td>
                  <td className="arrange-order">
                    <button type="button" className="btn small" aria-label={msg('Move {panel} up', { panel: title })} disabled={first || choice === 'hidden'} onClick={() => onShift(id, -1)}>
                      ↑
                    </button>
                    <button type="button" className="btn small" aria-label={msg('Move {panel} down', { panel: title })} disabled={last || choice === 'hidden'} onClick={() => onShift(id, 1)}>
                      ↓
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="actions">
          <button type="button" className="btn" onClick={onReset}>
            {msg('Reset')}
          </button>
          <button type="button" className="btn primary" onClick={onClose} autoFocus>
            {msg('Done')}
          </button>
        </div>
      </div>
    </div>
  );
}

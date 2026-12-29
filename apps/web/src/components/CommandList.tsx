import { useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';

export interface ListRow {
  id: string;
  label: string;
  icon?: ReactNode;
}

interface Props {
  label: string;
  rows: readonly ListRow[];
  selected: string;
  onSelect: (id: string) => void;
  /** Double-click or Enter. */
  onActivate?: (id: string) => void;
  onContextMenu?: (e: MouseEvent, id: string) => void;
}

/** Where an arrow key moves the selection in a list of `length` rows; null for any other key. */
export function stepFor(key: string, at: number, length: number): number | null {
  if (key === 'ArrowDown') return Math.min(length - 1, at + 1);
  if (key === 'ArrowUp') return Math.max(0, at - 1);
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return null;
}

/**
 * A list of commands with one selected. Its own rows rather than `<select size>`: the browser only
 * reports a listbox's choice on release, so any redraw during the press put the old one back.
 */
export function CommandList({ label, rows, selected, onSelect, onActivate, onContextMenu }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const at = rows.findIndex((r) => r.id === selected);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && at >= 0) {
      e.preventDefault();
      onActivate?.(selected);
      return;
    }
    const next = stepFor(e.key, at, rows.length);
    const row = next === null ? undefined : rows[next];
    if (!row) return;
    e.preventDefault();
    onSelect(row.id);
    root.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(row.id)}"]`)?.focus();
  };

  return (
    <div ref={root} className="ct-list" role="listbox" aria-label={label} onKeyDown={onKeyDown}>
      {rows.map((r, i) => (
        <div
          key={r.id}
          data-row={r.id}
          className="ct-item"
          role="option"
          aria-selected={r.id === selected}
          tabIndex={i === Math.max(0, at) ? 0 : -1}
          onClick={() => onSelect(r.id)}
          onDoubleClick={() => onActivate?.(r.id)}
          onContextMenu={
            onContextMenu &&
            ((e) => {
              onSelect(r.id);
              onContextMenu(e, r.id);
            })
          }
        >
          <span className="ct-icon" aria-hidden="true">
            {r.icon}
          </span>
          <span className="ct-name">{r.label}</span>
        </div>
      ))}
    </div>
  );
}

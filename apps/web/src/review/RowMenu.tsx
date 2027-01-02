import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ContextMenu, type ContextMenuState, type MenuEntry } from '../components/ContextMenu';

/**
 * A row's further actions, behind one button. The menu is put on the page's body: the project's view
 * would otherwise be what a fixed menu is placed in.
 */
export function RowMenu({ label, items }: { label: string; items: MenuEntry[] }) {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const open = !!menu;
  // A press on the button closes the menu as a press anywhere else does, and must not open it again.
  const closedAt = useRef(-Infinity);
  const close = () => {
    // Only a closing with the pointer on the button can be followed by that press's own click.
    if (button.current?.matches(':hover')) closedAt.current = performance.now();
    setMenu(null);
  };

  useEffect(() => {
    if (open) list.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [open]);

  // Arrows move between the entries, Tab leaves the menu for the button that opened it.
  const move = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      setMenu(null);
      button.current?.focus();
      return;
    }
    const entries = [...(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const to =
      e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? entries.length - 1 : null;
    if (to === null || !entries.length) return;
    e.preventDefault();
    entries[(to + entries.length) % entries.length]!.focus();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn documents-btn documents-more"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          // A click from the keyboard has no pointer press before it, so is never the closing one.
          const closing = e.detail > 0 && performance.now() - closedAt.current < 300;
          closedAt.current = -Infinity;
          if (closing) return;
          const at = button.current!.getBoundingClientRect();
          setMenu({ x: at.left, y: at.bottom + 2, items, returnFocus: button.current });
        }}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {menu &&
        createPortal(
          <div ref={list} onKeyDown={move}>
            {/* The entries as they are now, so one that becomes unavailable says so. */}
            <ContextMenu menu={{ ...menu, items }} onClose={close} />
          </div>,
          document.body,
        )}
    </>
  );
}

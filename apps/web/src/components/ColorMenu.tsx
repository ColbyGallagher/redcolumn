import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent as ReactDragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { msg } from '@nb/i18n';
import { useFloatingPopup } from './useFloatingPopup';
import { addRecentColor, clearSlot, dropOnSlot, parseHex, RECENT_COLORS, savedSlots } from '../workspace/customColors';
import { profiles, updateWorkspace } from '../workspace/profiles';

const NO_COLORS: readonly string[] = [];
/** What is dragged between the recent and saved colours: the colour, and the slot it comes from (saved colours only). */
const COLOR_DRAG = 'application/x-nb-colour';

/** Office-style palette: a greys row, then the standard hues from light to dark. */
const PALETTE: string[][] = [
  ['#000000', '#404040', '#7f7f7f', '#bfbfbf', '#e5e7eb', '#ffffff'],
  ['#fecaca', '#fed7aa', '#fef9c3', '#bbf7d0', '#bae6fd', '#e9d5ff'],
  ['#f87171', '#fb923c', '#facc15', '#4ade80', '#38bdf8', '#c084fc'],
  ['#dc2626', '#ea580c', '#eab308', '#16a34a', '#0284c7', '#9333ea'],
  ['#991b1b', '#9a3412', '#a16207', '#166534', '#075985', '#6b21a8'],
];

interface ColorMenuProps {
  /** What the color is for: names the button and the menu ("Line color", "Fill color"). */
  label: string;
  /** Short word on the button, beside the icon. */
  short: string;
  icon: ReactNode;
  /** Current color; null for none (only when `noneLabel` is set). */
  value: string | null;
  /** The color shown on the button's bar while `value` is null (what "same as line" resolves to). */
  fallback?: string;
  onChange: (color: string | null) => void;
  /** Called while hovering a swatch (hex or null for none), and with undefined when leaving or closing. */
  onPreview?: (color: string | null | undefined) => void;
  /** Adds a "No fill"-style entry at the top that sets the color to null. */
  noneLabel?: string;
  disabled?: boolean;
  /** Draws the button as a labelled row control (properties panel) instead of a toolbar button. */
  wide?: boolean;
  title?: string;
  /** The selected markups disagree on this color: the button shows a mixed state instead of one color. */
  mixed?: boolean;
  /** Draws the button as a plain swatch (for dialogs), not an icon with a label. */
  swatch?: boolean;
  /** The id of the button, for a label's `for`. */
  id?: string;
  autoFocus?: boolean;
  /** Swatch mode: this in place of the colour (a compact button for a toolbar). */
  glyph?: ReactNode;
  /** Called when the menu opens or closes. */
  onOpenChange?: (open: boolean) => void;
}

/**
 * A Word/Excel-style color button: the icon with a bar in the current color under it, and a palette
 * dropdown with "No fill", standard colors and a custom picker.
 */
export function ColorMenu({ label, short, icon, value, fallback, onChange, onPreview, noneLabel, disabled, wide, title, mixed, swatch, id, autoFocus, glyph, onOpenChange }: ColorMenuProps) {
  const [open, setOpen] = useState(false);
  const [hex, setHex] = useState('');
  const wasOpen = useRef(false);
  const openChange = useRef(onOpenChange);
  openChange.current = onOpenChange;
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    openChange.current?.(open);
  }, [open]);
  const recent = useSyncExternalStore(profiles.subscribe, () => profiles.active().state.recentColors) ?? NO_COLORS;
  const savedRaw = useSyncExternalStore(profiles.subscribe, () => profiles.active().state.savedColors);
  const saved = savedSlots(savedRaw);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const native = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const previewRef = useRef(onPreview);
  previewRef.current = onPreview;
  const floating = useFloatingPopup(root, open);
  useEffect(() => {
    if (!open) {
      previewRef.current?.(undefined);
      return;
    }
    const close = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!root.current?.contains(t) && !pop.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const win = root.current?.ownerDocument.defaultView ?? window;
    win.addEventListener('pointerdown', close);
    win.addEventListener('keydown', onKey);
    return () => {
      win.removeEventListener('pointerdown', close);
      win.removeEventListener('keydown', onKey);
    };
  }, [open]);
  useEffect(() => () => previewRef.current?.(undefined), []);

  const remember = (color: string) => updateWorkspace((w) => ({ ...w, recentColors: addRecentColor(w.recentColors ?? [], color) }));
  /**
   * The native picker fires `input` all the while it is dragged: each shows in the recent colours at once,
   * replacing the one before it, so each opening of More colors leaves one recent colour (the list from before it was opened), however much it is moved.
   */
  const before = useRef<string[] | null>(null);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frame = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef('');
  /** The colour the native picker is showing mid-drag: the input is controlled, so without it each step would snap back until the colour was applied. */
  const [dragged, setDragged] = useState<string | null>(null);
  /** Puts a colour in the recent colours at once, in place of the one a drag was showing there. */
  const record = (color: string) => {
    clearTimeout(settle.current);
    const base = before.current ?? [...(profiles.active().state.recentColors ?? [])];
    updateWorkspace((w) => ({ ...w, recentColors: addRecentColor(base, color) }));
  };
  const live = (color: string) => {
    before.current ??= [...(profiles.active().state.recentColors ?? [])];
    // Only once the drag pauses: each step rewrote the whole profile and made the page lag.
    clearTimeout(settle.current);
    settle.current = setTimeout(() => record(color), 300);
  };
  /** The native picker fires `input` for every pixel it is dragged: the colour is applied about twelve times a second at most. */
  const drag = (color: string) => {
    latest.current = color;
    setDragged(color);
    live(color);
    if (frame.current) return;
    frame.current = setTimeout(() => {
      frame.current = undefined;
      onChange(latest.current);
    }, 80);
  };
  useEffect(() => {
    if (!open) {
      before.current = null;
      setDragged(null);
    }
  }, [open]);
  useEffect(
    () => () => {
      clearTimeout(settle.current);
      clearTimeout(frame.current);
    },
    [],
  );
  const pick = (color: string | null) => {
    onPreview?.(undefined);
    if (color) remember(color);
    onChange(color);
    setOpen(false);
  };
  // The native picker fires `input` all the while it is dragged (a live preview) and `change` once
  // when it is committed; only that one goes in the recent colours.
  useEffect(() => {
    const el = native.current;
    if (!open || !el) return;
    const commit = () => {
      clearTimeout(frame.current);
      frame.current = undefined;
      record(el.value);
      onChange(el.value);
    };
    el.addEventListener('change', commit);
    return () => el.removeEventListener('change', commit);
  });
  const saveTo = (slot: number, color: string, from?: number) => updateWorkspace((w) => ({ ...w, savedColors: dropOnSlot(w.savedColors, slot, color, from) }));
  const forget = (slot: number) => updateWorkspace((w) => ({ ...w, savedColors: clearSlot(w.savedColors, slot) }));
  const dragStart = (e: ReactDragEvent, color: string, from?: number) => {
    e.dataTransfer.setData(COLOR_DRAG, JSON.stringify({ color, from }));
    e.dataTransfer.effectAllowed = 'copyMove';
  };
  const dropped = (e: ReactDragEvent, slot: number) => {
    e.preventDefault();
    setDragOver(null);
    try {
      const d = JSON.parse(e.dataTransfer.getData(COLOR_DRAG)) as { color?: unknown; from?: unknown };
      if (typeof d.color === 'string' && /^#[0-9a-f]{6}$/i.test(d.color)) saveTo(slot, d.color, typeof d.from === 'number' ? d.from : undefined);
    } catch {
      // Not a colour from this menu.
    }
  };
  const typed = parseHex(hex);
  const norm = value?.toLowerCase() ?? null;
  return (
    <div className={`color-menu${wide ? ' wide' : ''}${swatch ? ' swatch' : ''}`} ref={root}>
      {swatch ? (
        <button
          type="button"
          id={id}
          autoFocus={autoFocus}
          className={`color-field${glyph ? ' glyph' : ''}${open ? ' open' : ''}`}
          style={glyph ? undefined : { background: value ?? fallback ?? '#ffffff' }}
          disabled={disabled}
          title={title ?? label}
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen((v) => !v)}
        >
          {glyph}
        </button>
      ) : (
        <button
        type="button"
        className={`btn color-btn${open ? ' open' : ''}`}
        disabled={disabled}
        title={mixed ? msg('{name} (mixed)', { name: title ?? label }) : (title ?? label)}
        aria-label={label}
        data-mixed={mixed || undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="color-btn-icon">
          <span className="field-icon">{icon}</span>
          <span className={`color-bar${mixed ? ' mixed' : value || fallback ? '' : ' none'}`} style={!mixed && (value || fallback) ? { background: value ?? fallback } : undefined} />
        </span>
        <span className="field-label">{wide ? (mixed ? msg('Mixed') : (value ?? noneLabel ?? msg('None'))) : short}</span>
        <span className="color-caret" aria-hidden="true">
          ▾
        </span>
        </button>
      )}
      {open && floating && createPortal(
        <div
          className="color-pop"
          role="dialog"
          aria-label={label}
          ref={pop}
          style={{ ...floating, minWidth: undefined }}
          // The popover sits in the React tree of whatever opened it. A toolbar that cancels mouse-downs (the text editor's, to keep its selection) would also stop a swatch being dragged.
          onMouseDown={(e) => e.stopPropagation()}
          onMouseLeave={() => onPreview?.(undefined)}
        >
          <div className="color-pop-title">{label}</div>
          {noneLabel && (
            <button type="button" className={`color-none${value === null ? ' on' : ''}`} onMouseEnter={() => onPreview?.(null)} onFocus={() => onPreview?.(null)} onClick={() => pick(null)}>
              <span className="color-swatch none" />
              {noneLabel}
            </button>
          )}
          <div className="color-grid">
            {PALETTE.flatMap((row, r) =>
              row.map((c) => (
                <button
                  key={`${r}${c}`}
                  type="button"
                  className={`color-swatch${norm === c ? ' on' : ''}`}
                  style={{ background: c }}
                  title={c}
                  aria-label={c}
                  aria-pressed={norm === c}
                  onMouseEnter={() => onPreview?.(c)}
                  onFocus={() => onPreview?.(c)}
                  onClick={() => pick(c)}
                />
              )),
            )}
          </div>
          <div className="color-pop-title">{msg('Recent colors')}</div>
          <div className="color-grid saved" role="group" aria-label={msg('Recent colors')}>
            {Array.from({ length: RECENT_COLORS }, (_, i) => {
              const c = recent[i];
              return c ? (
                <button
                  key={`r${i}`}
                  type="button"
                  className={`color-swatch recent${norm === c ? ' on' : ''}`}
                  style={{ background: c }}
                  draggable
                  title={msg('{colour}: recent. Drag it into a saved slot to keep it.', { colour: c })}
                  aria-label={msg('Recent {colour}', { colour: c })}
                  aria-pressed={norm === c}
                  onDragStart={(e) => dragStart(e, c)}
                  onMouseEnter={() => onPreview?.(c)}
                  onFocus={() => onPreview?.(c)}
                  onClick={() => pick(c)}
                />
              ) : (
                <span key={`r${i}`} className="color-swatch empty" aria-hidden="true" />
              );
            })}
          </div>
          <div className="color-pop-title">{msg('Saved colors')}</div>
          <div className="color-grid saved" role="group" aria-label={msg('Saved colors')}>
            {saved.map((c, i) =>
              c ? (
                <button
                  key={`s${i}`}
                  type="button"
                  className={`color-swatch saved${norm === c ? ' on' : ''}${dragOver === i ? ' drop' : ''}`}
                  style={{ background: c }}
                  draggable
                  title={msg('{colour} (drag to move, right-click or press Delete to remove)', { colour: c })}
                  aria-label={msg('Saved {colour}', { colour: c })}
                  aria-pressed={norm === c}
                  onDragStart={(e) => dragStart(e, c, i)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(i);
                  }}
                  onDragLeave={() => setDragOver((o) => (o === i ? null : o))}
                  onDrop={(e) => dropped(e, i)}
                  onMouseEnter={() => onPreview?.(c)}
                  onFocus={() => onPreview?.(c)}
                  onClick={() => pick(c)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    forget(i);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Delete' || e.key === 'Backspace') {
                      e.preventDefault();
                      forget(i);
                    }
                  }}
                />
              ) : (
                <span
                  key={`s${i}`}
                  className={`color-swatch empty slot${dragOver === i ? ' drop' : ''}`}
                  title={msg('Empty: drag a recent color here to save it')}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(i);
                  }}
                  onDragLeave={() => setDragOver((o) => (o === i ? null : o))}
                  onDrop={(e) => dropped(e, i)}
                />
              ),
            )}
          </div>
          <label
            className="color-more"
            onClick={(e) => {
              // A label's own click on the input opens the native picker only some of the time (not when the last one was dismissed without a pick), so open it directly.
              if (e.target === native.current) return;
              e.preventDefault();
              before.current = null;
              const el = native.current;
              if (!el) return;
              try {
                el.blur();
                el.showPicker();
              } catch {
                el.click();
              }
            }}
          >
            <input ref={native} type="color" onClick={() => (before.current = null)} aria-label={msg('{label}: more colors', { label })} value={dragged ?? value ?? fallback ?? '#ffffff'} onChange={(e) => drag(e.target.value)}
            />
            {msg('More colors…')}
          </label>
          <form
            className="color-hex"
            onSubmit={(e) => {
              e.preventDefault();
              if (!typed) return;
              setHex('');
              pick(typed);
            }}
          >
            <input
              type="text"
              aria-label={msg('{label}: hex', { label })}
              placeholder="#rrggbb"
              spellCheck={false}
              value={hex}
              aria-invalid={hex.trim() !== '' && !typed}
              onChange={(e) => setHex(e.target.value)}
            />
            <button type="submit" className="btn" disabled={!typed}>
              {msg('Add')}
            </button>
          </form>
        </div>,
        // The button's own window: it can be a second window for the document.
        root.current?.ownerDocument.body ?? document.body,
      )}
    </div>
  );
}

/**
 * A colour as a small swatch that opens the colour menu (palette, recent and saved colours, more colors, hex):
 * the one colour control for dialogs and panels, in place of the browser's own picker.
 */
export function ColorField({ value, onChange, disabled, id, title, autoFocus, 'aria-label': label }: { value: string; onChange: (color: string) => void; disabled?: boolean; id?: string; title?: string; autoFocus?: boolean; 'aria-label'?: string }) {
  return <ColorMenu swatch id={id} label={label ?? title ?? msg('Colour')} title={title} short="" icon={null} value={value} onChange={(c) => c && onChange(c)} disabled={disabled} autoFocus={autoFocus} />;
}

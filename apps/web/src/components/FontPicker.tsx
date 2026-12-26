import { msg } from '@nb/i18n';
import { lazy } from '../i18n/lazy';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { FONT_FAMILIES, cssFontFamily } from '@nb/markup';
import { desktop } from '../desktop/host';
import { buildFontList, buildFontPickerLayout, loadRecentFonts, loadStarredFonts, rememberFont, scrollOffsetForOption, toggleStarredFont, visibleFontRows, type FontEntry } from '../fonts/fontList';

type Sys = typeof import('../fonts/systemFonts');
let sysPromise: Promise<Sys> | null = null;
/** The fonts module (and its font reader) is only loaded once a picker needs it. */
const loadSys = () => (sysPromise ??= import('../fonts/systemFonts'));

/** Installed family names, once listed in this window (shared by every picker). */
let installedNames: string[] | null = null;

const GROUP_LABEL = lazy((): Record<FontEntry['group'], string> => ({ starred: msg('Starred'), standard: msg('Standard'), recent: msg('Recent'), installed: msg('Installed') }));

/**
 * The font choice for text: starred fonts, standard fonts, recently used fonts, then the fonts
 * installed on the computer, each name shown in its own face, with type-to-filter. In the desktop
 * app installed fonts are listed straight away; in a browser they come after "Show installed
 * fonts…", which asks permission. `mixed` shows that a selection holds several fonts.
 */
export function FontPicker({ value, onChange, onPreview, mixed = false, disabled = false, className = '', title = 'Font', label }: { value: string | undefined; onChange: (family: string) => void; onPreview?: (family: string | null) => void; mixed?: boolean; disabled?: boolean; className?: string; title?: string; label?: string }) {
  const [openList, setOpenList] = useState(false);
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState(0);
  const [starred, setStarred] = useState<string[]>(() => loadStarredFonts());
  const [recent, setRecent] = useState<string[]>(() => loadRecentFonts());
  const [installed, setInstalled] = useState<string[] | null>(installedNames);
  const [asking, setAsking] = useState(false);
  const [sys, setSys] = useState<Sys | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef(onPreview);
  previewRef.current = onPreview;
  const id = useId();
  const current = value || 'sans';

  const show = useCallback(async () => {
    setAsking(true);
    try {
      const mod = await loadSys();
      setSys(mod);
      const families = await mod.listSystemFonts();
      if (families.length) {
        installedNames = families.map((f) => f.family);
        setInstalled(installedNames);
        input.current?.focus();
      }
    } finally {
      setAsking(false);
    }
  }, []);

  // Opening: place the list under the button, refresh starred/recent lists, and load installed fonts where that needs no permission prompt.
  useEffect(() => {
    if (!openList) return;
    setStarred(loadStarredFonts());
    setRecent(loadRecentFonts());
    const r = button.current?.getBoundingClientRect();
    if (r) {
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const up = below < 200 && above > below;
      const maxHeight = Math.max(160, Math.min(360, up ? above : below));
      setPlace({ left: Math.max(4, Math.min(r.left, window.innerWidth - 260)), top: up ? Math.max(4, r.top - maxHeight - 2) : r.bottom + 2, width: Math.max(r.width, 240), maxHeight });
    }
    input.current?.focus();
    // Ensure bundled standard fonts (e.g. Arial Narrow) load into document.fonts so they preview in their own face.
    void loadSys().then((mod) => {
      setSys(mod);
      void mod.ensureBundledFonts();
    });
    if (installedNames) return;
    if (desktop()?.fonts) {
      void show();
      return;
    }
    // A browser that was allowed before lists without asking again.
    void (async () => {
      try {
        const status = await navigator.permissions?.query({ name: 'local-fonts' as PermissionName });
        if (status?.state === 'granted') void show();
      } catch {
        // No permissions API or no such permission: the button asks.
      }
    })();
  }, [openList, show]);

  useEffect(() => {
    if (!openList) {
      previewRef.current?.(null);
      return;
    }
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpenList(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [openList]);
  useEffect(() => () => previewRef.current?.(null), []);

  // A value that is not a standard font gets its own face loaded, so the button shows it too.
  useEffect(() => {
    if (current !== 'sans' && current !== 'serif' && current !== 'mono') {
      void loadSys().then((mod) => {
        if (!sys) setSys(mod);
        if (mod.isBundledFont(current)) void mod.ensureBundledFonts();
      });
    }
  }, [current, sys]);

  const entries = useMemo(() => buildFontList({ starred, installed: installed ?? [], recent, current: mixed ? null : current, filter, missing: (f) => sys?.isFontMissing(f) ?? false }), [starred, installed, recent, current, mixed, filter, sys]);
  const layout = useMemo(() => buildFontPickerLayout(entries), [entries]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const viewportHeight = listRef.current?.clientHeight || place?.maxHeight || 320;
  const windowed = useMemo(() => visibleFontRows(layout, scrollTop, viewportHeight), [layout, scrollTop, viewportHeight]);
  useEffect(() => {
    setActive(0);
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [filter, openList]);
  useEffect(() => {
    if (!openList) return;
    const el = listRef.current;
    if (!el) return;
    const next = scrollOffsetForOption(layoutRef.current, active, el.scrollTop, el.clientHeight || place?.maxHeight || 320);
    if (next !== el.scrollTop) {
      el.scrollTop = next;
      setScrollTop(next);
    }
  }, [active, openList, place?.maxHeight]);

  const highlight = (i: number) => {
    const next = Math.max(0, Math.min(entries.length - 1, i));
    setActive(next);
    const entry = entries[next];
    if (entry) onPreview?.(entry.value);
  };

  const choose = (entry: FontEntry) => {
    onPreview?.(null);
    setRecent(rememberFont(entry.value));
    setOpenList(false);
    setFilter('');
    onChange(entry.value);
    button.current?.focus();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') highlight(active + 1);
    else if (e.key === 'ArrowUp') highlight(active - 1);
    else if (e.key === 'Home') highlight(0);
    else if (e.key === 'End') highlight(entries.length - 1);
    else if (e.key === 'Enter') {
      const entry = entries[active];
      if (entry) choose(entry);
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      setOpenList(false);
      if (e.key === 'Escape') button.current?.focus();
    } else return;
    if (e.key !== 'Tab') e.preventDefault();
    e.stopPropagation();
  };

  const std = FONT_FAMILIES.find((f) => f.value === current);
  const shownName = mixed ? 'Mixed' : (std?.label ?? current);
  const canAsk = !installed && !desktop()?.fonts && typeof window !== 'undefined' && typeof window.queryLocalFonts === 'function';
  const unavailable = !installed && !desktop()?.fonts && !canAsk;

  return (
    <span className={`font-picker ${className}`} ref={root}>
      <button
        ref={button}
        type="button"
        className="font-picker-button"
        disabled={disabled}
        title={title}
        aria-label={label ?? title}
        aria-haspopup="listbox"
        aria-expanded={openList}
        style={mixed ? undefined : { fontFamily: cssFontFamily(current) }}
        onClick={() => !disabled && setOpenList((o) => !o)}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            setOpenList(true);
          }
        }}
      >
        <span className="font-picker-name">{shownName}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {openList && place && (
        <div className="font-picker-pop" style={{ left: place.left, top: place.top, width: place.width, maxHeight: place.maxHeight }} onKeyDown={onKey}>
          <input
            ref={input}
            className="font-picker-filter"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={entries[active] ? `${id}-${active}` : undefined}
            aria-label={msg('Filter fonts')}
            placeholder={msg('Type to filter')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div
            ref={listRef}
            className="font-picker-list"
            role="listbox"
            id={`${id}-list`}
            aria-label={title}
            onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
            onMouseLeave={() => onPreview?.(null)}
          >
            {windowed.topPad > 0 && <div style={{ height: windowed.topPad }} role="presentation" aria-hidden="true" />}
            {layout.rows.slice(windowed.start, windowed.end).map((row) => {
              if (row.kind === 'group') {
                return (
                  <div key={`g-${row.group}`} className="font-picker-group" role="presentation">
                    {GROUP_LABEL()[row.group]}
                  </div>
                );
              }
              const { entry: f, index: i } = row;
              return (
                <div
                  key={`o-${f.value}`}
                  id={`${id}-${i}`}
                  role="option"
                  aria-selected={!mixed && f.value === current}
                  aria-setsize={entries.length}
                  aria-posinset={i + 1}
                  className={`font-picker-option${i === active ? ' active' : ''}${!mixed && f.value === current ? ' selected' : ''}`}
                  style={{ fontFamily: f.css }}
                  onMouseEnter={() => highlight(i)}
                  onMouseMove={() => i !== active && highlight(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(f)}
                >
                  <span className="font-picker-option-label">
                    {f.label}
                    {f.missing && <span className="font-picker-missing"> {msg('(not installed)')}</span>}
                  </span>
                  <button
                    type="button"
                    tabIndex={-1}
                    className={`font-picker-star${f.starred ? ' starred' : ''}`}
                    title={f.starred ? msg('Unstar font') : msg('Star font')}
                    aria-label={f.starred ? msg('Unstar {label}', { label: f.label }) : msg('Star {label}', { label: f.label })}
                    aria-pressed={!!f.starred}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setStarred(toggleStarredFont(f.value));
                    }}
                  >
                    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                      <path
                        d="M8 1.5l1.95 4.05 4.45.65-3.2 3.15.75 4.45L8 11.7l-3.95 2.1.75-4.45-3.2-3.15 4.45-.65L8 1.5z"
                        fill={f.starred ? 'currentColor' : 'none'}
                        stroke="currentColor"
                        strokeWidth="1.3"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </div>
              );
            })}
            {windowed.bottomPad > 0 && <div style={{ height: windowed.bottomPad }} role="presentation" aria-hidden="true" />}
            {!entries.length && <div className="font-picker-empty">{msg('No font matches.')}</div>}
          </div>
          {canAsk && (
            <button type="button" className="font-picker-show" disabled={asking} onClick={() => void show()}>
              {asking ? msg('Loading fonts…') : msg('Show installed fonts…')}
            </button>
          )}
          {unavailable && <div className="font-picker-hint">{msg('This browser can’t list installed fonts. Chrome or Edge can, or use the desktop app.')}</div>}
        </div>
      )}
    </span>
  );
}

import { msg, msgParts } from '@nb/i18n';
import { markupName } from '../i18n/names';
import { keyed } from '../i18n/keyed';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { isAiDraft, isMeasureKind, measureKindOf, isTextType, labelPatch, markupLabel, MARKUP_LABELS, measureProps, threadReplies, withoutReply, type Assembly, type ColumnSet, type CustomColumn, type Markup, type MarkupDocument, type Reply } from '@nb/markup';
import { DEFAULT_SCALE, formatMeasure, measureValue, type MeasureKind, type Scale } from '@nb/measure';
import type { SheetInfo } from '@nb/sheets';
import {
  buildRows,
  commentListMarkups,
  formatNumber,
  groupRows,
  listColumns,
  missingRequired,
  replyCells,
  resolveLayout,
  type CellCache,
  type CellContext,
  type ColumnLayout,
  type ListColumn,
  type ListRowData,
} from '../columns/listColumns';
import { updateWorkspace, useWorkspace, type MarkupListSettings } from '../workspace/profiles';
import { askText } from './AskText';
import { averageText, combine, isAdditive, listColumnTotal, subtotalsOf } from '../columns/subtotals';
import { settings as settingsStore, useSettings } from '../settings/settings';
import { ContextMenu, type MenuEntry } from './ContextMenu';
import { FilterBuilderDialog } from './FilterBuilderDialog';
import { MENU_ICONS } from './menuIcons';
import { markupTypeIcon } from './ToolBar';
import { hasReplyFacet } from '../review/facets';
import { releaseHoldMessage } from '../review/releaseHold';
import { editedBy, isTicked, mayChooseStatus, mayTick, statusDisabledReason, temporaryId, tickDisabledReason } from '../review/statusUi';
import { foldsAround } from './markupListReveal';
import { selectedRowScroll } from './markupListScroll';
import { takeoffRows, type TakeoffRow } from '../assemblies/takeoffRows';

interface Props {
  markups: Markup[];
  store: MarkupDocument | null;
  /** The scale each markup is measured at. */
  scaleOf: (m: Markup) => Scale;
  sheets: Readonly<Record<number, SheetInfo>>;
  columnSet: ColumnSet;
  /** The document's assemblies, for the Assembly column. */
  assemblies: readonly Assembly[];
  readOnly: boolean;
  selected: ReadonlySet<string>;
  /** Replace the selection with these markups. `zoom` focuses the one that was clicked on its own. */
  /** `exact`: select just these, even part of a group (a member of a group row, to edit it alone). */
  onSelect: (ids: readonly string[], focus: Markup, zoom: boolean, exact?: boolean) => void;
  /** Write a reply to this markup, or to one of its replies when `parentReplyId` is set. */
  onReply: (m: Markup, parentReplyId?: string) => void;
  /** Right-click on a markup row (the App adds tool library and other actions). */
  onRowMenu: (m: Markup, x: number, y: number) => void;
  /** Unset when the document's columns cannot be changed. */
  onManageColumns?: () => void;
  onExport: (rows: ListRowData[], columns: ListColumn[]) => void;
  /** Opens the dialog that keeps this list in an Excel workbook. */
  onSync?: () => void;
  /** Whether it is already syncing, shown on the button. */
  syncing?: boolean;
  /** Why the last write to the workbook failed, shown on the button until one succeeds. */
  syncError?: string | null;
  /** The markups the filter keeps (null when not filtering), so the page can dim or hide the rest. */
  onFiltered?: (kept: ReadonlySet<string> | null) => void;
  /** Whether every markup is hidden on the page (the list's Hide All button), and its toggle. */
  allHidden?: boolean;
  onToggleAllHidden?: () => void;
  /** Capture: shows a markup's photos large. */
  onOpenPhotos?: (id: string, photoId: string) => void;
}

/** The Photos column: the first photo small, and how many there are; clicking it opens them. */
function PhotoCell({ markup: m, onOpen }: { markup: Markup; onOpen?: (id: string, photoId: string) => void }) {
  const first = m.photos![0]!;
  return (
    <button
      type="button"
      className="photo-cell"
      title={msg('{count, plural, one {# photo} other {# photos}}', { count: m.photos!.length })}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={() => onOpen?.(m.id, first.id)}
    >
      <img className="capture-thumb" src={first.data} alt={first.name} />
      {m.photos!.length > 1 && <span>{m.photos!.length}</span>}
    </button>
  );
}

/** When a status was set, as Bluebeam words it: "28/01/2026 at 2:30:06 PM". */
const whenSet = (at: number) => `${new Date(at).toLocaleDateString()} at ${new Date(at).toLocaleTimeString()}`;

/** Everything a markup says, for the list's search box: its cells, text, replies and status history. */
function searchText(row: ListRowData): string {
  const m = row.markup;
  return [
    ...Object.values(row.cells).map((c) => c.text),
    m.subject,
    MARKUP_LABELS[m.type],
    m.text,
    m.comment,
    ...(m.replies ?? []).flatMap((r) => [r.author, r.text]),
    ...(m.statusHistory ?? []).flatMap((c) => [c.state, c.author]),
    ...Object.values(m.fields ?? {}),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

const MIN_WIDTH = 40;
/** Lists longer than this render only the rows in view (plus OVERSCAN either side). */
const WINDOW_FROM = 300;
const OVERSCAN = 20;
/** The window moves in steps of this many rows, so scrolling re-renders the list only now and then. */
const WINDOW_STEP = 10;
/** Row height until the first row is measured. */
const ROW_GUESS = 30;

/** A row of the list body: a group header, a markup, or a reply under its markup. */
type Line =
  | { kind: 'group'; label: string; count: number; subtotals: Record<string, string> }
  | { kind: 'markup'; row: ListRowData; nested?: boolean }
  /** A group of markups (Group in the ribbon): its members follow, nested under it, as in Bluebeam. */
  | { kind: 'cluster'; groupId: string; rows: ListRowData[] }
  | { kind: 'reply'; m: Markup; reply: Reply; depth: number; children: boolean }
  /** An item of a measurement's assembly, in the takeoff view. */
  | { kind: 'item'; m: Markup; item: TakeoffRow };

/**
 * A comment cell. Wrapped, it shows the whole comment and the row grows to fit; unwrapped it is one
 * line high like every row, and grows with its text over the rows below while being edited. Enter
 * adds a line; Ctrl+Enter or leaving the cell saves.
 */
function CommentCell({ value, disabled, wrap, onSave }: { value: string; disabled: boolean; wrap: boolean; onSave: (text: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const el = ref.current;
    if (!el) return;
    // Wrapped, a hidden copy of the text behind the textarea sizes the cell (see the CSS).
    if (wrap) {
      el.parentElement!.dataset.text = `${el.value} `;
      return;
    }
    if (el.ownerDocument.activeElement !== el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  };
  useLayoutEffect(fit, [value, wrap]);
  const textarea = (
    <textarea
      ref={ref}
      className="cell-comment"
      rows={1}
      defaultValue={value}
      disabled={disabled}
      placeholder={msg('Add comment')}
      onClick={(e) => e.stopPropagation()}
      onFocus={fit}
      onInput={fit}
      onBlur={(e) => {
        if (!wrap) e.target.style.height = '';
        if (e.target.value !== value) onSave(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.currentTarget.blur();
        else if (e.key === 'Escape') {
          e.currentTarget.value = value;
          fit();
          e.currentTarget.blur();
        }
      }}
    />
  );
  return wrap ? (
    <div className="comment-wrap" data-text={`${value} `}>
      {textarea}
    </div>
  ) : (
    textarea
  );
}

/** A list line's React key, also used to keep its measured height. */
const lineKey = (l: Line) => (l.kind === 'group' ? `group:${l.label}` : l.kind === 'cluster' ? `cluster:${l.groupId}` : l.kind === 'reply' ? `${l.m.id}:${l.reply.id}` : l.kind === 'item' ? `${l.m.id}:item:${l.item.id}` : l.row.markup.id);

/**
 * What the list is showing beyond the profile's settings. There is one list, and it is remounted when the
 * Markups panel moves between full width and beside the side panels, so this keeps its place across that.
 */
const kept = { query: '', folded: new Set<string>() as ReadonlySet<string>, closed: new Set<string>() as ReadonlySet<string>, scrollTop: 0, revealed: null as ReadonlySet<string> | null };

const editList = (fn: (l: MarkupListSettings) => MarkupListSettings) => updateWorkspace((s) => ({ ...s, list: fn(s.list) }));

/**
 * The Markups list: every markup with its columns, including the document's custom
 * columns. Columns can be resized (drag a header edge), sorted (click a header), reordered (drag a
 * header), shown or hidden (right-click a header), and filtered (the filter row); filters can be
 * saved by name and are kept in the profile.
 */
export const MarkupList = memo(function MarkupList(props: Props) {
  const { markups: allMarkups, store, scaleOf, sheets, columnSet, assemblies, readOnly, selected, onSelect, onReply, onRowMenu, onManageColumns, onExport, onSync, syncing, syncError, allHidden, onToggleAllHidden, onOpenPhotos } = props;
  // Re-render when the store's live access/status rules change even if `allMarkups` did not.
  useSyncExternalStore(
    useCallback((l: () => void) => (store ? store.subscribe(l) : () => {}), [store]),
    () => store?.editCount ?? 0,
  );
  const prefs = useSettings();
  const ws = useWorkspace();
  const settings = ws.list;
  // Spaces are regions markups belong to, listed on the Spaces panel rather than here.
  const markups = useMemo(() => commentListMarkups(allMarkups.filter((m) => m.type !== 'space')), [allMarkups]);
  // Kept the same array while the Spaces are, so an edit to another markup leaves the cells' context (and their cache) as it was.
  const spacesRef = useRef<Markup[]>([]);
  const spaces = useMemo(() => {
    const next = allMarkups.filter((m) => m.type === 'space');
    const prev = spacesRef.current;
    if (next.length === prev.length && next.every((m, i) => m === prev[i])) return prev;
    spacesRef.current = next;
    return next;
  }, [allMarkups]);
  const [menu, setMenu] = useState<{ x: number; y: number; items: () => MenuEntry[] } | null>(null);
  /** The search box: markups whose content contains this text. */
  const [query, setQuery] = useState(() => kept.query);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<{ key: string; after: boolean } | null>(null);
  const resizing = useRef(false);
  const body = useRef<HTMLTableSectionElement>(null);
  const [builderOpen, setBuilderOpen] = useState(false);
  /** Groups folded shut, by label. */
  const [folded, setFolded] = useState(() => kept.folded);
  /** Comment threads folded shut: `m:<markup id>` or `r:<reply id>`. */
  const [closed, setClosed] = useState(() => kept.closed);
  /** The reply row the list is acting on (reply, delete). */
  const [activeReply, setActiveReply] = useState<{ markupId: string; replyId: string } | null>(null);
  /** The row a Shift+click extends from. */
  const anchorId = useRef<string | null>(null);
  const toggleFold = (label: string) =>
    setFolded((f) => {
      const next = new Set(f);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });

  const closeMenu = useCallback(() => setMenu(null), []);

  const all = useMemo(() => listColumns(columnSet.columns), [columnSet.columns]);
  const layout = useMemo(() => resolveLayout(settings.columns, all), [settings.columns, all]);
  const visible = useMemo(() => layout.filter((c) => !c.hidden), [layout]);
  const ctx: CellContext = useMemo(
    () => ({ scaleOf, sheets, statuses: columnSet.statuses, columns: columnSet.columns, spaces, assemblies, idLabel: (m) => temporaryId(store, m.id) }),
    [scaleOf, sheets, columnSet, spaces, assemblies, store],
  );
  // Filters on columns this document does not have (another document's custom columns) are ignored.
  const filters = useMemo(() => {
    const keys = new Set(all.map((c) => c.key));
    return Object.fromEntries(Object.entries(settings.filters).filter(([k, v]) => keys.has(k) && v.trim()));
  }, [settings.filters, all]);
  const sort = settings.sort && all.some((c) => c.key === settings.sort!.key) ? settings.sort : null;
  const advanced = settings.advanced;
  const takeoff = !!settings.takeoff;
  // Each markup's cells, kept until the context or the settings change.
  const cellCache: CellCache = useMemo(() => new WeakMap(), [ctx, prefs]);
  const filteredRows = useMemo(() => buildRows(markups, ctx, filters, sort, advanced, cellCache), [markups, ctx, filters, sort, advanced, cellCache]);
  const q = query.trim().toLowerCase();
  const rows = useMemo(() => (q ? filteredRows.filter((r) => searchText(r).includes(q)) : filteredRows), [filteredRows, q]);
  const groupBy = settings.groupBy && all.some((c) => c.key === settings.groupBy) ? settings.groupBy : null;
  const groups = useMemo(() => (groupBy ? groupRows(rows, groupBy) : [{ label: '', rows }]), [rows, groupBy]);
  const missingCount = useMemo(() => markups.filter((m) => missingRequired(m, columnSet.columns).length).length, [markups, columnSet.columns]);
  const advancedOn = !!advanced?.rules.length;
  const filtering = Object.keys(filters).length > 0 || advancedOn || !!q;
  const onFiltered = props.onFiltered;
  useEffect(() => {
    onFiltered?.(filtering ? new Set(rows.map((r) => r.markup.id)) : null);
  }, [rows, filtering, onFiltered]);
  const activeSaved = settings.savedFilters.find((f) => JSON.stringify(f.filters) === JSON.stringify(settings.filters)) ?? null;

  const lines = useMemo(() => {
    const out: Line[] = [];
    for (const { label, rows: list } of groups) {
      if (groupBy) out.push({ kind: 'group', label, count: list.length, subtotals: subtotalsOf(list, visible, formatNumber) });
      if (groupBy && folded.has(label)) continue;
      const push = (row: ListRowData, nested: boolean) => {
        const threaded = threadReplies(row.markup.replies ?? []);
        const childOf = new Set(threaded.flatMap(({ reply }) => (reply.parentId ? [reply.parentId] : [])));
        out.push({ kind: 'markup', row, ...(nested ? { nested } : {}) });
        if (takeoff) for (const item of takeoffRows(row.markup, assemblies, ctx)) out.push({ kind: 'item', m: row.markup, item });
        if (!threaded.length || closed.has(`m:${row.markup.id}`)) return;
        let skipBelow = 0;
        for (const { reply, depth } of threaded) {
          if (skipBelow && depth > skipBelow) continue;
          skipBelow = 0;
          out.push({ kind: 'reply', m: row.markup, reply, depth, children: childOf.has(reply.id) });
          if (closed.has(`r:${reply.id}`)) skipBelow = depth;
        }
      };
      // Members of one group gather under a row for the group, where its first member sits.
      const members = new Map<string, ListRowData[]>();
      for (const row of list) {
        const id = row.markup.groupId;
        if (id) members.set(id, [...(members.get(id) ?? []), row]);
      }
      const done = new Set<string>();
      for (const row of list) {
        const id = row.markup.groupId;
        const together = id ? members.get(id)! : [];
        if (!id || together.length < 2) {
          push(row, false);
          continue;
        }
        if (done.has(id)) continue;
        done.add(id);
        out.push({ kind: 'cluster', groupId: id, rows: together });
        if (!closed.has(`g:${id}`)) for (const r of together) push(r, true);
      }
    }
    return out;
  }, [groups, groupBy, folded, closed, takeoff, assemblies, ctx, visible]);

  // Unwrapped, every row is one fixed height (see the list's CSS), measured from the first markup
  // row. Wrapped, rows grow with their comments: each rendered row's height is measured and kept,
  // and rows not yet seen count as one line. Either way a long list renders just the rows in view,
  // with spacers standing in for the rest.
  const statusLines = settings.statusHistory !== 'latest' || settings.statusDetails !== false;
  const wrap = (settings.wrapComments !== false && visible.some((c) => c.key === 'comment')) || (statusLines && visible.some((c) => c.key === 'status'));
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    kept.query = query;
    kept.folded = folded;
    kept.closed = closed;
  }, [query, folded, closed]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = kept.scrollTop;
    return () => {
      if (el) kept.scrollTop = el.scrollTop;
    };
  }, []);
  const [rowH, setRowH] = useState(0);
  const h = rowH || ROW_GUESS;
  /** Measured heights of wrapped rows, by line key. */
  const heights = useRef(new Map<string, number>());
  const [measured, setMeasured] = useState(0);
  useLayoutEffect(() => {
    const rendered = [...(body.current?.querySelectorAll<HTMLElement>('tr[data-key]') ?? [])];
    if (!rowH) {
      // One line high: the shortest markup row (a wrapped first row may be several lines).
      const one = Math.min(...rendered.filter((tr) => tr.dataset.id && tr.offsetHeight).map((tr) => tr.offsetHeight));
      if (Number.isFinite(one)) setRowH(one);
    }
    if (!wrap) return;
    let changed = false;
    for (const tr of rendered) {
      const k = tr.dataset.key!;
      if (tr.offsetHeight && heights.current.get(k) !== tr.offsetHeight) {
        heights.current.set(k, tr.offsetHeight);
        changed = true;
      }
    }
    if (changed) setMeasured((n) => n + 1);
  });
  const keys = useMemo(() => lines.map(lineKey), [lines]);
  /** Top of each line (and the bottom of the last), from the top of the body. */
  const offsets = useMemo(() => {
    const out = new Array<number>(keys.length + 1);
    out[0] = 0;
    for (let i = 0; i < keys.length; i++) out[i + 1] = out[i]! + (wrap ? (heights.current.get(keys[i]!) ?? h) : h);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, wrap, h, measured]);
  /** The line at a distance from the top of the body. */
  const lineAt = (y: number) => {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid + 1]! <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const headHeight = () => body.current?.parentElement?.querySelector('thead')?.offsetHeight ?? 0;
  const footHeight = () => body.current?.parentElement?.querySelector('tfoot')?.offsetHeight ?? 0;
  /** Single-selection key picked by clicking inside this list, so clicking a visible row does not jump it. */
  const pickedInListKey = useRef<string | null>(null);
  const [view, setView] = useState({ first: 0, count: 40 });
  const track = useRef(() => {});
  track.current = () => {
    const el = scroller.current;
    if (!el) return;
    const first = Math.floor(lineAt(el.scrollTop) / WINDOW_STEP) * WINDOW_STEP;
    const count = Math.ceil(el.clientHeight / h);
    setView((v) => (v.first === first && v.count === count ? v : { first, count }));
  };
  const hasList = markups.length > 0;
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    track.current();
    const ro = new ResizeObserver(() => track.current());
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasList]);
  const windowed = lines.length > WINDOW_FROM;
  useEffect(() => {
    if (windowed) track.current();
  }, [windowed, rowH, offsets]);
  const start = windowed ? Math.min(lines.length, Math.max(0, view.first - OVERSCAN)) : 0;
  const end = windowed ? Math.min(lines.length, view.first + view.count + WINDOW_STEP + OVERSCAN) : lines.length;

  // A single markup selected on the page is scrolled to the top of the list (unless a cell of it is being
  // edited). A new selection first unfolds what hides its row; folding it again after that is respected.
  /** Counts unfoldings, to scroll once the unfolded row is listed. */
  const [unfolded, setUnfolded] = useState(0);
  const selectedKey = [...selected].join(',');
  useEffect(() => {
    const fromList = pickedInListKey.current === selectedKey;
    pickedInListKey.current = null;
    const fresh = kept.revealed !== selected;
    kept.revealed = selected;
    const el = scroller.current;
    if (selected.size !== 1 || !el) return;
    if ([...(body.current?.querySelectorAll('tr.selected') ?? [])].some((r) => r.contains(el.ownerDocument.activeElement))) return;
    const index = lines.findIndex((l) => l.kind === 'markup' && selected.has(l.row.markup.id));
    if (index < 0) {
      const hiding = fresh && !fromList ? foldsAround(groups, [...selected][0]!) : null;
      if (!hiding) return;
      const without = (key: string) => (s: ReadonlySet<string>) => new Set([...s].filter((x) => x !== key));
      if (groupBy) setFolded(without(hiding.label));
      if (hiding.cluster) setClosed(without(hiding.cluster));
      setUnfolded((n) => n + 1);
      return;
    }
    const head = headHeight();
    const foot = footHeight();
    const id = (lines[index] as Extract<Line, { kind: 'markup' }>).row.markup.id;
    const tr = body.current?.querySelector<HTMLTableRowElement>(`tr[data-id="${CSS.escape(id)}"]`);
    let top = offsets[index]!;
    let bottom = offsets[index + 1]!;
    if (tr) {
      const origin = el.getBoundingClientRect().top + el.clientTop - el.scrollTop + head;
      const rect = tr.getBoundingClientRect();
      top = rect.top - origin;
      bottom = rect.bottom - origin;
    }
    el.scrollTop = selectedRowScroll(el.scrollTop, el.clientHeight, head, foot, top, bottom, fromList);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, unfolded]);

  const saveLayout = (next: (ListColumn & ColumnLayout)[]) => editList((l) => ({ ...l, columns: next.map(({ key, width, hidden }) => ({ key, width, hidden })) }));
  const setHidden = (key: string, hidden: boolean) => saveLayout(layout.map((c) => (c.key === key ? { ...c, hidden } : c)));
  const setFilter = (key: string, value: string) => editList((l) => ({ ...l, filters: { ...l.filters, [key]: value } }));

  /** Turning the takeoff view on shows the Measurement column, where the item quantities are. */
  const toggleTakeoff = () =>
    editList((l) => {
      if (l.takeoff) return { ...l, takeoff: false };
      const columns = layout.map(({ key, width, hidden }) => ({ key, width, hidden: key === 'measurement' ? false : hidden }));
      return { ...l, takeoff: true, columns };
    });

  const sortBy = (key: string, dir?: 'asc' | 'desc' | null) =>
    editList((l) => {
      if (dir !== undefined) return { ...l, sort: dir ? { key, dir } : null };
      const cur = l.sort?.key === key ? l.sort.dir : null;
      return { ...l, sort: cur === null ? { key, dir: 'asc' } : cur === 'asc' ? { key, dir: 'desc' } : null };
    });

  const startResize = (e: ReactPointerEvent, col: ListColumn & ColumnLayout) => {
    e.preventDefault();
    e.stopPropagation();
    resizing.current = true;
    const startX = e.clientX;
    const startW = col.width;
    const th = (e.currentTarget as HTMLElement).parentElement!;
    // The list can be in a pop-out window, which has its own pointer events.
    const win = th.ownerDocument.defaultView ?? window;
    let width = startW;
    const table = th.closest('table');
    const startTableW = table?.getBoundingClientRect().width ?? 0;
    const move = (ev: PointerEvent) => {
      width = Math.max(MIN_WIDTH, startW + ev.clientX - startX);
      // Resize live without re-rendering the whole list; saved on release. The table width must
      // grow with the column, otherwise the fixed layout rescales every column to fit the old width.
      const colEl = table?.querySelector<HTMLTableColElement>(`col[data-key="${CSS.escape(col.key)}"]`);
      if (colEl) colEl.style.width = `${width}px`;
      if (table) table.style.width = `${startTableW + width - startW}px`;
    };
    const up = () => {
      win.removeEventListener('pointermove', move);
      win.removeEventListener('pointerup', up);
      saveLayout(layout.map((c) => (c.key === col.key ? { ...c, width } : c)));
      setTimeout(() => (resizing.current = false));
    };
    win.addEventListener('pointermove', move);
    win.addEventListener('pointerup', up);
  };

  const columnsMenu = (): MenuEntry[] =>
    layout.map((c) => ({
      label: c.label + (c.custom ? ' ·' : ''),
      checked: !c.hidden,
      keepOpen: true,
      disabled: !c.hidden && visible.length <= 1,
      onClick: () => setHidden(c.key, !c.hidden),
    }));

  /** The Status column's options: all changes or the latest, with or without who and when. */
  const statusMenu = (): MenuEntry[] => [
    { label: msg('Show Status History'), checked: settings.statusHistory !== 'latest', keepOpen: true, onClick: () => editList((l) => ({ ...l, statusHistory: 'all' })) },
    { label: msg('Show Latest Status Only'), checked: settings.statusHistory === 'latest', keepOpen: true, onClick: () => editList((l) => ({ ...l, statusHistory: 'latest' })) },
    { sep: true },
    { label: msg('Show Who Changed It and When'), checked: settings.statusDetails !== false, keepOpen: true, onClick: () => editList((l) => ({ ...l, statusDetails: l.statusDetails === false })) },
  ];

  const headerItems = (col: ListColumn): MenuEntry[] => [
    { label: msg('Sort Ascending'), checked: settings.sort?.key === col.key && settings.sort.dir === 'asc', onClick: () => sortBy(col.key, 'asc') },
    { label: msg('Sort Descending'), checked: settings.sort?.key === col.key && settings.sort.dir === 'desc', onClick: () => sortBy(col.key, 'desc') },
    { label: msg('Clear Sort'), disabled: !settings.sort, onClick: () => sortBy(col.key, null) },
    { sep: true },
    { label: msg('Hide "{label}"', { label: col.label }), disabled: visible.length <= 1, onClick: () => setHidden(col.key, true) },
    { label: msg('Columns'), items: columnsMenu() },
    { label: msg('Reset Column Layout'), onClick: () => editList((l) => ({ ...l, columns: [] })) },
    { label: msg('Wrap Comments'), checked: settings.wrapComments !== false, onClick: () => editList((l) => ({ ...l, wrapComments: l.wrapComments === false })) },
    ...(col.key === 'status' ? [{ sep: true } as MenuEntry, ...statusMenu()] : []),
    ...(onManageColumns ? [{ sep: true } as MenuEntry, { label: msg('Manage Custom Columns…'), onClick: onManageColumns }] : []),
  ];
  // An open menu is rebuilt from this render's state, so its ticks follow clicks while it stays open.
  const menus = useRef({ headerItems, columnsMenu, statusMenu });
  menus.current = { headerItems, columnsMenu, statusMenu };
  const headerMenu = (e: ReactMouseEvent, col: ListColumn) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items: () => menus.current.headerItems(col) });
  };

  const saveFilter = async () => {
    const name = await askText(msg('Save Filter'), activeSaved?.name ?? '', { label: msg('Saved filters are kept in your profile and listed in the filter menu.'), confirm: msg('Save') });
    if (!name?.trim()) return;
    editList((l) => {
      const existing = l.savedFilters.find((f) => f.name.toLowerCase() === name.trim().toLowerCase());
      const filters = Object.fromEntries(Object.entries(l.filters).filter(([, v]) => v.trim()));
      return {
        ...l,
        savedFilters: existing
          ? l.savedFilters.map((f) => (f === existing ? { ...f, filters } : f))
          : [...l.savedFilters, { id: crypto.randomUUID(), name: name.trim(), filters }],
      };
    });
  };

  // Takeoff totals per measurement kind, summed in SI units so pages at different scales add up.
  const totals = useMemo(() => {
    const out = new Map<MeasureKind, { value: number; scale: Scale; n: number }>();
    for (const r of rows) {
      const m = r.markup;
      // AI drafts wait for review: left out of totals, as in reports.
      if (!isMeasureKind(m.type) || m.type === 'angle' || isAiDraft(m)) continue;
      const scale = scaleOf(m);
      const kind = measureKindOf(m);
      const t = out.get(kind) ?? { value: 0, scale, n: 0 };
      t.value += measureValue(m.type, m.points, scale.metersPerPoint, measureProps(m), scale.yMetersPerPoint);
      t.n++;
      out.set(kind, t);
    }
    return out;
  }, [rows, scaleOf]);
  // Each number column as its Total setting says: summed, averaged, or left out (a rate such as Unit Cost).
  const sums = visible.filter((c) => c.custom && (c.custom.type === 'number' || c.custom.type === 'formula') && isAdditive(c));
  const sumOf = (c: (typeof visible)[number]) => {
    const total = listColumnTotal(c);
    const value = combine(rows.map((r) => r.cells[c.key]?.num), total);
    if (value === null) return '';
    const text = formatNumber(value, c.custom?.decimals);
    return total === 'average' ? averageText(text) : text;
  };

  /** Markups a list edit applies to: the whole selection when this row is part of one. */
  const idsFor = (m: Markup) => {
    if (!store || !selected.has(m.id) || selected.size < 2) return [m.id];
    return [...selected].filter((id) => store.get(id));
  };
  const patchAll = (m: Markup, patch: Partial<Markup>) => {
    const ids = idsFor(m);
    store?.checkpoint();
    store?.batch(() => ids.forEach((id) => store.update(id, patch)));
  };
  const toggleClosed = (key: string) =>
    setClosed((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  /** Ctrl toggles a row. Shift selects from the anchor through this row. A plain click selects one. */
  const selectMarkup = (id: string, shift: boolean, toggle: boolean, nested = false) => {
    const order = lines.flatMap((l) => (l.kind === 'markup' ? [l.row.markup.id] : []));
    const focus = markups.find((m) => m.id === id);
    if (!focus || !order.includes(id)) return;
    const anchor = anchorId.current && order.includes(anchorId.current) ? anchorId.current : (order.find((x) => selected.has(x)) ?? null);
    let ids: string[];
    if (shift && anchor) {
      const a = order.indexOf(anchor);
      const b = order.indexOf(id);
      const range = order.slice(Math.min(a, b), Math.max(a, b) + 1);
      if (toggle) {
        const next = new Set(selected);
        for (const x of range) next.add(x);
        ids = [...next];
      } else ids = range;
    } else if (toggle) {
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      ids = [...next];
      anchorId.current = id;
    } else {
      ids = [id];
      anchorId.current = id;
    }
    pickedInListKey.current = ids.length === 1 && (selected.size !== 1 || !selected.has(ids[0]!)) ? ids[0]! : null;
    // A member nested under its group is picked alone: the group row picks the group.
    onSelect(ids, focus, !shift && !toggle, nested && !shift && !toggle);
  };
  const onRowPointer = (id: string, e: ReactMouseEvent, nested = false) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('input, textarea, select, button, a, label')) return;
    e.preventDefault();
    setActiveReply(null);
    selectMarkup(id, e.shiftKey, e.ctrlKey || e.metaKey, nested);
  };
  const replyRef = useRef(activeReply);
  replyRef.current = activeReply;
  useEffect(() => {
    const cur = replyRef.current;
    if (cur && !selected.has(cur.markupId)) setActiveReply(null);
    // Only when the canvas selection changes, not when the reply row itself is chosen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey]);
  useEffect(() => {
    if (!activeReply || readOnly) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.getAttribute('role') === 'combobox' || t.isContentEditable)) return;
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const m = markups.find((x) => x.id === activeReply.markupId);
      if (!m) return;
      const replies = m.replies ?? [];
      // On a server only this reply is deleted, and the ones under it stay.
      const hasKids = !hasReplyFacet(store) && replies.some((r) => r.parentId === activeReply.replyId);
      e.preventDefault();
      e.stopPropagation();
      if (prefs.confirmDelete && !confirm(hasKids ? msg('Delete this reply and the replies under it?') : msg('Delete this reply?'))) return;
      if (hasReplyFacet(store)) {
        // A server keeps replies as records of their own, and changes only what this person may.
        if (store.releaseHold(activeReply.replyId) || store.mayChangeReply(m.id, activeReply.replyId)) store.deleteReply(m.id, activeReply.replyId);
      } else store?.update(m.id, { replies: withoutReply(replies, activeReply.replyId) });
      setActiveReply(null);
    };
    // Listens in whichever window shows the list (the main one, or a pop-out).
    const win = body.current?.ownerDocument.defaultView ?? window;
    win.addEventListener('keydown', onKey, true);
    return () => win.removeEventListener('keydown', onKey, true);
  }, [activeReply, readOnly, markups, store, prefs.confirmDelete]);

  const editor = (m: Markup, col: ListColumn, missing: boolean) => {
    const stop = (e: { stopPropagation(): void }) => e.stopPropagation();
    // Someone else's markup without the right to edit anyone's: only its status can change.
    const fixed = readOnly || (!!store && !store.mayEdit(m));
    const c = col.custom;
    if (col.key === 'status') {
      const def = columnSet.statuses.find((s) => s.id === m.status);
      const disabledReason = columnSet.statuses.map((s) => statusDisabledReason(store, [m.id], s.id)).find((r): r is string => !!r);
      return (
        <span className="status-cell">
          <span className="status-dot" style={{ background: m.status === 'none' ? 'transparent' : (def?.color ?? '#9aa1a9') }} />
          <select value={m.status} disabled={readOnly} title={disabledReason} onClick={stop} onChange={(e) => patchAll(m, { status: e.target.value })}>
            {columnSet.statuses.map((s) => (
              <option key={s.id} value={s.id} disabled={!mayChooseStatus(store, [m.id], s.id)} title={statusDisabledReason(store, [m.id], s.id) ?? undefined}>
                {s.id === 'none' ? '—' : s.name}
              </option>
            ))}
            {!def && m.status !== 'none' && <option value={m.status}>{m.status}</option>}
          </select>
          {statusLines && <StatusHistory markup={m} all={settings.statusHistory !== 'latest'} details={settings.statusDetails !== false} />}
        </span>
      );
    }
    if (col.key === 'label') {
      return (
        <input
          key={markupLabel(m)}
          className="bare"
          defaultValue={markupLabel(m)}
          disabled={fixed}
          title={msg('Label')}
          onClick={stop}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v !== markupLabel(m)) patchAll(m, labelPatch(m, v));
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
        />
      );
    }
    if (col.key === 'checked') {
      // Like the status, a review mark anyone who can markup may set.
      return <input type="checkbox" checked={isTicked(store, m)} disabled={readOnly || !mayTick(store, [m.id])} onClick={stop} title={tickDisabledReason(store, [m.id]) ?? msg('Checkmark')} onChange={(e) => patchAll(m, { checked: e.target.checked || undefined })} />;
    }
    if (col.key === 'comment') {
      const ed = editedBy(store, m.id);
      return (
        <>
          <CommentCell
            // Keyed by value so remote/undo changes replace the draft.
            key={`${m.comment ?? ''}|${m.text ?? ''}`}
            value={(isTextType(m.type) ? m.text : m.comment) ?? ''}
            disabled={isTextType(m.type) || fixed}
            wrap={wrap}
            onSave={(comment) => store?.update(m.id, { comment })}
          />
          {ed && (
            <span className="connect-muted" title={new Date(ed.at).toLocaleString()}>
              {' '}
              {msg('Edited by {name} · {time}', {
                name: ed.name,
                time: new Date(ed.at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }),
              })}
            </span>
          )}
        </>
      );
    }
    if (col.key === 'subject') {
      const threadKey = `m:${m.id}`;
      const hasReplies = (m.replies?.length ?? 0) > 0;
      return (
        <span className="subject-cell">
          {hasReplies && (
            <button type="button" className="thread-fold" title={closed.has(threadKey) ? msg('Show replies') : msg('Hide replies')} onMouseDown={stop} onClick={() => toggleClosed(threadKey)}>
              {closed.has(threadKey) ? '▸' : '▾'}
            </button>
          )}
          {settings.typeIcons !== false ? (
            <span className="type-icon" style={{ color: m.style.stroke }} title={markupName(m.type)} aria-hidden="true">
              {markupTypeIcon(m.type)}
            </span>
          ) : (
            <span className="swatch" style={{ background: m.style.stroke }} />
          )}
          <input
            key={m.subject ?? ''}
            className="bare"
            defaultValue={m.subject || MARKUP_LABELS[m.type]}
            disabled={fixed}
            title={msg('Subject')}
            onClick={stop}
            onBlur={(e) => {
              const v = e.target.value.trim();
              const next = v === MARKUP_LABELS[m.type] ? '' : v;
              if (next !== (m.subject ?? '')) patchAll(m, { subject: next || undefined });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
        </span>
      );
    }
    if (!c) return null;
    const raw = m.fields?.[c.id] ?? '';
    // A field linked to other markups is worked out from them (Properties › Custom Columns).
    const link = m.fieldLinks?.[c.id];
    if (link) {
      const broken = !!link.broken || link.sources.some((s) => !store?.get(s.id));
      return (
        <span className={`linked-cell${broken ? ' broken' : ''}`} title={broken ? msg('Link broken: open Properties to restore it or keep this value') : msg('Linked to other markups: edit the link in Properties')}>
          {broken ? '⚠' : '🔗'} {raw}
        </span>
      );
    }
    const commit = (v: string) => {
      if (v !== raw) store?.setField(idsFor(m), c.id, v);
    };
    const cls = missing ? 'missing' : '';
    switch (c.type) {
      case 'formula':
        return null;
      case 'choice':
        return (
          <select className={cls} value={raw} disabled={fixed} onClick={stop} onChange={(e) => commit(e.target.value)}>
            <option value="">{c.required ? msg('— required —') : '—'}</option>
            {(c.options ?? []).map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
            {raw && !(c.options ?? []).includes(raw) && <option value={raw}>{raw}</option>}
          </select>
        );
      case 'checkmark':
        return <input type="checkbox" className={cls} checked={raw === 'true'} disabled={fixed} onClick={stop} onChange={(e) => commit(e.target.checked ? 'true' : '')} />;
      case 'multiline':
        return (
          <textarea
            key={raw}
            className={`cell-multiline ${cls}`}
            rows={1}
            defaultValue={raw}
            disabled={fixed}
            placeholder={c.required ? msg('Required') : ''}
            onClick={stop}
            onBlur={(e) => commit(e.target.value)}
          />
        );
      default:
        return (
          <input
            key={raw}
            className={cls}
            type={c.type === 'number' ? 'number' : c.type === 'date' ? 'date' : 'text'}
            step="any"
            defaultValue={raw}
            disabled={fixed}
            placeholder={c.required ? msg('Required') : ''}
            onClick={stop}
            onBlur={(e) => commit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
        );
    }
  };

  const filterInput = (col: ListColumn) => {
    const value = settings.filters[col.key] ?? '';
    const choices: string[] | null =
      col.key === 'status'
        ? columnSet.statuses.filter((s) => s.id !== 'none').map((s) => s.name)
        : col.key === 'type'
          ? [...new Set(markups.map((m) => MARKUP_LABELS[m.type]))]
          : col.key === 'author'
            ? [...new Set(markups.map((m) => m.author))]
            : col.custom?.type === 'choice'
              ? (col.custom.options ?? [])
              : null;
    if (choices) {
      return (
        <select value={value} onChange={(e) => setFilter(col.key, e.target.value)} className={value ? 'on' : ''}>
          <option value="">{msg('All')}</option>
          {choices.map((o) => (
            <option key={o} value={`=${o}`}>
              {o}
            </option>
          ))}
          <option value="(blank)">{msg('(blank)')}</option>
          <option value="(not blank)">{msg('(not blank)')}</option>
          {value && !['(blank)', '(not blank)'].includes(value) && !choices.some((o) => `=${o}` === value) && <option value={value}>{value}</option>}
        </select>
      );
    }
    return (
      <input
        className={value ? 'on' : ''}
        value={value}
        placeholder={col.align === 'right' ? '>10, <5, =3' : msg('Filter')}
        title={msg('Type text to match. !text excludes, =text is exact, >10 or <=5 compare numbers, (blank) finds empty cells.')}
        onChange={(e) => setFilter(col.key, e.target.value)}
      />
    );
  };

  return (
    <div className="markups">
      <div className="markups-bar">
        <span className="markups-title">
          {keyed(msgParts('Markups {span}', { span: <span className="count">{filtering ? msg('{shown} of {total}', { shown: rows.length, total: markups.length }) : markups.length}</span> }))}
        </span>
        <input
          type="search"
          className="markups-search"
          placeholder={msg('Search markups')}
          aria-label={msg('Search markups')}
          title={msg('Finds markups by any of their content: subject, comments, text, replies, statuses, authors and column values')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('');
          }}
        />
        {onToggleAllHidden && (
          <button className={`btn small flat hide-all${allHidden ? ' active' : ''}`} onClick={onToggleAllHidden} title={allHidden ? msg('Show the markups on the page again') : msg('Hide every markup on the page (they stay in this list)')}>
            {MENU_ICONS.hide} {allHidden ? msg('Show All') : msg('Hide All')}
          </button>
        )}
        {missingCount > 0 && (
          <button
            className="badge-warn"
            title={msg('Markups missing a value in a required column. Click to show them.')}
            onClick={() => {
              const req = columnSet.columns.find((c) => c.required && c.type !== 'formula');
              if (req) editList((l) => ({ ...l, showFilterRow: true, filters: { [`custom:${req.id}`]: '(blank)' } }));
            }}
          >
            {msg('⚠ {missingCount} missing required', { missingCount })}
          </button>
        )}
        <span className="grow" />
        <button className={`btn small flat${settings.showFilterRow ? ' active' : ''}`} onClick={() => editList((l) => ({ ...l, showFilterRow: !l.showFilterRow }))} title={msg('Show the filter row')}>
          {filtering ? msg('⏷ Filter •') : msg('⏷ Filter')}
        </button>
        <select
          className="saved-filters"
          value={activeSaved?.id ?? (filtering ? 'custom' : '')}
          title={msg('Saved filters')}
          onChange={(e) => {
            const f = settings.savedFilters.find((x) => x.id === e.target.value);
            editList((l) => ({ ...l, filters: f ? { ...f.filters } : {}, showFilterRow: f ? true : l.showFilterRow }));
          }}
        >
          <option value="">{msg('All markups')}</option>
          {filtering && !activeSaved && (
            <option value="custom" disabled>
              {msg('Custom filter')}
            </option>
          )}
          {settings.savedFilters.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        <button className="btn small flat" disabled={!filtering} onClick={() => void saveFilter()} title={msg('Save the current filter by name')}>
          {msg('Save filter')}
        </button>
        {activeSaved && (
          <button
            className="btn small flat"
            title={msg('Delete the saved filter "{name}"', { name: activeSaved.name })}
            onClick={() => editList((l) => ({ ...l, savedFilters: l.savedFilters.filter((f) => f.id !== activeSaved.id) }))}
          >
            {msg('Delete filter')}
          </button>
        )}
        <button className={`btn small flat${advancedOn ? ' active' : ''}`} onClick={() => setBuilderOpen(true)} title={msg('Conditions on any columns, matching all or any of them')}>
          {advancedOn ? msg('Filter Builder ({count})…', { count: advanced!.rules.length }) : msg('Filter Builder…')}
        </button>
        <button className="btn small flat" disabled={!filtering} onClick={() => editList((l) => ({ ...l, filters: {}, advanced: null }))} title={msg('Show all markups')}>
          {msg('Clear')}
        </button>
        <label className="group-by" title={msg('How the page shows markups the filter leaves out')}>
          {keyed(msgParts('On page{select}', { select: <select value={prefs.filteredMarkups} onChange={(e) => settingsStore.set({ filteredMarkups: e.target.value as 'show' | 'dim' | 'hide' })}> <option value="show">{msg('Show all')}</option> <option value="dim">{msg('Dim filtered out')}</option> <option value="hide">{msg('Hide filtered out')}</option> </select> }))}
        </label>
        <label className="group-by" title={msg('Group the list by a column')}>
          {keyed(msgParts('Group{select}', { select: <select value={groupBy ?? ''} onChange={(e) => editList((l) => ({ ...l, groupBy: e.target.value || null }))}> <option value="">{msg('None')}</option> {all.map((c) => ( <option key={c.key} value={c.key}> {c.label} </option> ))} </select> }))}
        </label>
        <span className="sep" />
        <button className="btn small flat" onClick={(e) => setMenu({ x: e.clientX, y: e.clientY, items: () => [...menus.current.columnsMenu(), { sep: true }, { label: msg('Reset Column Layout'), onClick: () => editList((l) => ({ ...l, columns: [] })) }] })} title={msg('Show or hide columns')}>
          {msg('Columns ▾')}
        </button>
        <button className="btn small flat" onClick={(e) => setMenu({ x: e.clientX, y: e.clientY, items: () => menus.current.statusMenu() })} title={msg('Show every status change or only the latest, and who made it when')}>
          {msg('Status ▾')}
        </button>
        {onManageColumns && (
          <button className="btn small flat" onClick={onManageColumns} title={msg('Add custom columns and statuses')}>
            {msg('Manage Columns…')}
          </button>
        )}
        <button className={`btn small flat${takeoff ? ' active' : ''}`} aria-pressed={takeoff} onClick={toggleTakeoff} title={msg('Takeoff view: show the items of each measurement’s assembly, with their quantities, under it')}>
          {msg('Takeoff')}
        </button>
        <button className="btn small" onClick={() => onExport(rows, visible)} title={msg('Markup Summary…')}>
          {msg('Export…')}
        </button>
        {onSync && (
          <button
            className={`btn small${syncing && syncError ? ' sync-failed' : ''}`}
            disabled={!markups.length && !syncing}
            onClick={onSync}
            title={syncing && syncError ? msg('Excel sync stopped: {syncError} Click to see why.', { syncError }) : msg('Keep this list in an Excel workbook, updated as markups change')}
          >
            {!syncing ? msg('Sync to Excel…') : syncError ? msg('Sync to Excel ⚠') : msg('Sync to Excel ✓')}
          </button>
        )}
      </div>
      {markups.length === 0 ? (
        <div className="empty">
          <p>{msg('Markups and measurements you draw appear here.')}</p>
          <p className="empty-hint">{msg('Pick a markup or measurement tool, then draw on the page.')}</p>
        </div>
      ) : (
        <div className="markups-scroll" ref={scroller} onScroll={windowed ? () => track.current() : undefined}>
          <table className={wrap ? 'wrapped' : undefined} style={{ width: visible.reduce((s, c) => s + c.width, 0), ...(rowH && !wrap ? { '--list-row-h': `${rowH}px` } : {}) }}>
            <colgroup>
              {visible.map((c) => (
                <col key={c.key} data-key={c.key} style={{ width: c.width }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                {visible.map((c) => {
                  const sorted = settings.sort?.key === c.key ? settings.sort.dir : null;
                  const drop = dropKey?.key === c.key ? (dropKey.after ? ' drop-after' : ' drop-before') : '';
                  return (
                    <th
                      key={c.key}
                      className={`${c.align === 'right' ? 'num' : ''}${dragKey === c.key ? ' dragging' : ''}${drop}`}
                      draggable
                      aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none'}
                      title={c.custom?.required ? msg('{label} (required) — click to sort, drag to reorder, right-click for options', { label: c.label }) : msg('{label} — click to sort, drag to reorder, right-click for options', { label: c.label })}
                      onClick={() => {
                        if (!resizing.current) sortBy(c.key);
                      }}
                      onContextMenu={(e) => headerMenu(e, c)}
                      onDragStart={(e) => {
                        setDragKey(c.key);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', c.key);
                      }}
                      onDragEnd={() => {
                        setDragKey(null);
                        setDropKey(null);
                      }}
                      onDragOver={(e) => {
                        if (!dragKey || dragKey === c.key) return;
                        e.preventDefault();
                        const r = e.currentTarget.getBoundingClientRect();
                        setDropKey({ key: c.key, after: e.clientX > r.left + r.width / 2 });
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (!dragKey || !dropKey) return;
                        const moving = layout.find((x) => x.key === dragKey)!;
                        const rest = layout.filter((x) => x.key !== dragKey);
                        const at = rest.findIndex((x) => x.key === dropKey.key) + (dropKey.after ? 1 : 0);
                        saveLayout([...rest.slice(0, at), moving, ...rest.slice(at)]);
                        setDragKey(null);
                        setDropKey(null);
                      }}
                    >
                      <span className="th-label">
                        {c.label}
                        {c.custom?.required && <span className="req">*</span>}
                        {c.custom?.type === 'formula' && <span className="fx">ƒx</span>}
                      </span>
                      {sorted && <span className="sort">{sorted === 'asc' ? '▲' : '▼'}</span>}
                      <span className="col-resize" onPointerDown={(e) => startResize(e, c)} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => {
                        e.stopPropagation();
                        saveLayout(layout.map((x) => (x.key === c.key ? { ...x, width: x.defaultWidth } : x)));
                      }} />
                    </th>
                  );
                })}
              </tr>
              {settings.showFilterRow && (
                <tr className="filter-row">
                  {visible.map((c) => (
                    <th key={c.key}>{filterInput(c)}</th>
                  ))}
                </tr>
              )}
            </thead>
            <tbody ref={body}>
              {start > 0 && (
                <tr className="spacer" style={{ height: offsets[start] }}>
                  <td colSpan={visible.length} />
                </tr>
              )}
              {lines.slice(start, end).map((line) => {
                const treeKey = visible.some((c) => c.key === 'subject') ? 'subject' : visible[0]?.key;
                if (line.kind === 'group') {
                  const { label, subtotals } = line;
                  // The heading spans the columns up to the first one with a subtotal; each subtotal sits under its column.
                  const first = visible.findIndex((c) => subtotals[c.key]);
                  const span = first < 0 ? visible.length : Math.max(1, first);
                  return (
                    <tr key={`group:${label}`} data-key={`group:${label}`} className="group-row" onClick={() => toggleFold(label)}>
                      <td colSpan={span}>
                        <span className="fold">{folded.has(label) ? '▸' : '▾'}</span> {label} <span className="count">{line.count}</span>
                      </td>
                      {first >= 0 &&
                        visible.slice(span).map((c) => (
                          <td key={c.key} className={`subtotal${c.align === 'right' ? ' num' : ''}`}>
                            {subtotals[c.key] ?? ''}
                          </td>
                        ))}
                    </tr>
                  );
                }
                if (line.kind === 'cluster') {
                  const first = line.rows[0]!.markup;
                  const ids = line.rows.map((r) => r.markup.id);
                  const foldKey = `g:${line.groupId}`;
                  const cells = line.rows[0]!.cells;
                  const types = new Set(line.rows.map((r) => r.markup.type));
                  const name = types.size === 1 ? first.subject || MARKUP_LABELS[first.type] : msg('Group');
                  return (
                    <tr
                      key={`cluster:${line.groupId}`}
                      data-key={`cluster:${line.groupId}`}
                      className={`cluster-row${ids.every((id) => selected.has(id)) ? ' selected' : ''}`}
                      title={msg('Group: click to select it whole; click a member to edit just that one')}
                      onMouseDown={(e) => {
                        if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
                        e.preventDefault();
                        setActiveReply(null);
                        onSelect(ids, first, !e.shiftKey && !(e.ctrlKey || e.metaKey), true);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        onSelect(ids, first, false, true);
                        onRowMenu(first, e.clientX, e.clientY);
                      }}
                    >
                      {visible.map((c) => {
                        if (c.key === treeKey) {
                          return (
                            <td key={c.key}>
                              <span className="subject-cell">
                                <button type="button" className="thread-fold" title={closed.has(foldKey) ? msg('Show group members') : msg('Hide group members')} onMouseDown={(e) => e.stopPropagation()} onClick={() => toggleClosed(foldKey)}>
                                  {closed.has(foldKey) ? '▸' : '▾'}
                                </button>
                                <span className="type-icon" title={msg('Group')} aria-hidden="true">
                                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.2">
                                    <rect x="1.5" y="1.5" width="13" height="13" strokeDasharray="2 1.6" />
                                    <rect x="4" y="4" width="5" height="5" />
                                    <rect x="7.5" y="7.5" width="5" height="5" />
                                  </svg>
                                </span>
                                <span className="group-name">{name}</span>
                              </span>
                            </td>
                          );
                        }
                        const shared = c.key === 'page' || c.key === 'sheet' ? cells[c.key]?.text : '';
                        return <td key={c.key} className={c.align === 'right' ? 'num' : ''}>{shared}</td>;
                      })}
                    </tr>
                  );
                }
                if (line.kind === 'item') {
                  const { m, item } = line;
                  const text = item.error ? `⚠ ${item.error}` : item.quantity;
                  return (
                    <tr
                      key={`${m.id}:item:${item.id}`}
                      data-key={`${m.id}:item:${item.id}`}
                      className={`item-row${selected.has(m.id) ? ' selected' : ''}`}
                      title={item.set ? msg('{name}: {text} (set by hand)', { name: item.name, text }) : `${item.name}: ${text}`}
                      onMouseDown={(e) => onRowPointer(m.id, e, false)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        onRowMenu(m, e.clientX, e.clientY);
                      }}
                    >
                      {visible.map((c) => (
                        <td key={c.key} className={c.align === 'right' ? 'num' : ''}>
                          {c.key === treeKey ? <span className="item-name">{item.name}</span> : c.key === 'measurement' ? text : ''}
                        </td>
                      ))}
                    </tr>
                  );
                }
                if (line.kind === 'reply') {
                  const { m, reply: r, depth, children } = line;
                  const cells = replyCells(m, r, ctx);
                  const current = activeReply?.markupId === m.id && activeReply.replyId === r.id;
                  const threadKey = `r:${r.id}`;
                  // On a server a reply is changed on its own, and only by whoever may change it.
                  const mayChange = !readOnly && (!hasReplyFacet(store) || store.mayChangeReply(m.id, r.id));
                  const hold = hasReplyFacet(store) ? store.releaseHold(r.id) : null;
                  const mayDelete = mayChange && !hold;
                  const saveText = (text: string) =>
                    hasReplyFacet(store)
                      ? store.editReply(m.id, r.id, text)
                      : store?.update(m.id, { replies: (m.replies ?? []).map((x) => (x.id === r.id ? { ...x, text } : x)) });
                  return (
                    <tr
                      key={`${m.id}:${r.id}`}
                      data-key={`${m.id}:${r.id}`}
                      className={`reply-row${current ? ' selected' : ''}`}
                      title={msg('Reply by {author}', { author: r.author })}
                      onMouseDown={(e) => {
                        if (e.button !== 0) return;
                        if ((e.target as HTMLElement).closest('input, textarea, select, button, a, label')) return;
                        e.preventDefault();
                        selectMarkup(m.id, e.shiftKey, e.ctrlKey || e.metaKey);
                        setActiveReply({ markupId: m.id, replyId: r.id });
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setActiveReply({ markupId: m.id, replyId: r.id });
                        setMenu({
                          x: e.clientX,
                          y: e.clientY,
                          items: () => [
                            { label: msg('Reply'), icon: MENU_ICONS.reply, disabled: readOnly || (hasReplyFacet(store) && !store.mayReply()), onClick: () => onReply(m, r.id) },
                            {
                              label: msg('Delete'),
                              icon: MENU_ICONS.delete,
                              disabled: !mayDelete,
                              title: hold ? releaseHoldMessage(hold) : undefined,
                              onClick: () => {
                                if (hasReplyFacet(store)) store.deleteReply(m.id, r.id);
                                else store?.update(m.id, { replies: withoutReply(m.replies ?? [], r.id) });
                                setActiveReply(null);
                              },
                            },
                          ],
                        });
                      }}
                    >
                      {visible.map((c) => {
                        const cell = cells[c.key];
                        const lead =
                          c.key === treeKey ? (
                            <span className="thread-lead" style={{ width: depth * 14 }}>
                              {children ? (
                                <button type="button" className="thread-fold" title={closed.has(threadKey) ? msg('Show replies') : msg('Hide replies')} onMouseDown={(e) => e.stopPropagation()} onClick={() => toggleClosed(threadKey)}>
                                  {closed.has(threadKey) ? '▸' : '▾'}
                                </button>
                              ) : null}
                            </span>
                          ) : null;
                        if (c.key === 'comment') {
                          return (
                            <td key={c.key} className="edit">
                              {lead}
                              <CommentCell key={`${r.id}:${r.text}`} value={r.text} disabled={!mayChange} wrap={wrap} onSave={saveText} />
                            </td>
                          );
                        }
                        if (c.key === 'subject') {
                          return (
                            <td key={c.key}>
                              <span className="subject-cell">
                                {keyed(msgParts('{lead}{span}Reply', { lead, span: <span className="type-icon" title={msg('Reply')} aria-hidden="true"> {MENU_ICONS.reply} </span> }))}
                              </span>
                            </td>
                          );
                        }
                        return (
                          <td key={c.key} className={c.align === 'right' ? 'num' : ''} title={cell?.text}>
                            {lead}
                            {c.key === 'color' && cell?.text ? <span className="swatch" style={{ background: cell.text }} /> : cell?.text}
                          </td>
                        );
                      })}
                    </tr>
                  );
                }
                const { markup: m, cells } = line.row;
                const missing = new Set(missingRequired(m, columnSet.columns).map((c) => c.id));
                return (
                  <tr
                    key={m.id}
                    data-id={m.id}
                    data-key={m.id}
                    className={`${selected.has(m.id) ? 'selected' : ''}${line.nested ? ' nested-row' : ''}${missing.size ? ' has-missing' : ''}${m.hidden ? ' hidden-markup' : ''}${m.ai?.status === 'pending' ? ' ai-draft' : ''}`}
                    title={m.hidden ? msg('Hidden on the page (right-click › Show)') : m.ai?.status === 'pending' ? msg('AI draft from {source}: left out of quantities until approved (Takeoff › Review AI Takeoff)', { source: m.ai.source }) : undefined}
                    onMouseDown={(e) => onRowPointer(m.id, e, !!line.nested)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      onRowMenu(m, e.clientX, e.clientY);
                    }}
                  >
                    {visible.map((c) => {
                      const cell = cells[c.key];
                      const isMissing = !!c.custom && missing.has(c.custom.id);
                      const edit = editor(m, c, isMissing);
                      return (
                        <td key={c.key} className={`${c.align === 'right' ? 'num' : ''}${isMissing ? ' missing' : ''}${edit ? ' edit' : ''}`} title={cell?.error ?? (edit ? undefined : cell?.text)}>
                          {edit ?? (cell?.error ? <span className="cell-error">⚠ {cell.error}</span> : c.key === 'color' ? <span className="swatch" style={{ background: cell?.text }} /> : c.key === 'capture' && m.capture ? <img className="capture-thumb" src={m.capture} alt={msg('Capture')} /> : c.key === 'photos' && m.photos?.length ? <PhotoCell markup={m} onOpen={onOpenPhotos} /> : cell?.text)}
                          {c.key === 'subject' && m.photos?.length ? (
                            <span className="photo-badge" title={msg('{count, plural, one {# photo} other {# photos}}', { count: m.photos.length })} aria-label={msg('{count, plural, one {# photo} other {# photos}}', { count: m.photos.length })}>
                              📷{m.photos.length}
                            </span>
                          ) : null}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {end < lines.length && (
                <tr className="spacer" style={{ height: offsets[lines.length]! - offsets[end]! }}>
                  <td colSpan={visible.length} />
                </tr>
              )}
              {rows.length === 0 && (
                <tr className="no-match">
                  <td colSpan={visible.length}>{q && filteredRows.length ? msg('No markups contain “{query}”.', { query: query.trim() }) : msg('No markups match the filter.')}</td>
                </tr>
              )}
            </tbody>
            {sums.length > 0 && rows.length > 0 && (
              <tfoot>
                <tr>
                  {visible.map((c, i) => (
                    <td key={c.key} className={c.align === 'right' ? 'num' : ''}>
                      {sums.includes(c) ? sumOf(c) : i === 0 ? msg('Total') : ''}
                    </td>
                  ))}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      {totals.size > 0 && (
        <div className="markups-totals">
          {[...totals].map(([kind, t]) => (
            <span key={kind}>
              {keyed(msgParts('{kind} ×{count}: {measure}', { kind: markupName(kind), count: t.n, measure: <b>{formatMeasure(kind, t.value, t.scale)}</b> }))}
            </span>
          ))}
        </div>
      )}
      {menu && <ContextMenu menu={{ x: menu.x, y: menu.y, items: menu.items() }} onClose={closeMenu} />}
      {builderOpen && (
        <FilterBuilderDialog
          columns={all}
          initial={advanced}
          onCancel={() => setBuilderOpen(false)}
          onApply={(f) => {
            editList((l) => ({ ...l, advanced: f }));
            setBuilderOpen(false);
          }}
        />
      )}
    </div>
  );
});

/**
 * Under a markup's status, its history as Bluebeam shows it: every change ("Completed set by Julie
 * Smit on 28/01/2026 at 2:30:06 PM") or the latest only, with or without who and when.
 */
function StatusHistory({ markup: m, all, details }: { markup: Markup; all: boolean; details: boolean }) {
  const history = m.statusHistory ?? [];
  const shown = all ? history : history.slice(-1);
  if (!shown.length || (!all && !details)) return null;
  return (
    <span className="status-history">
      {shown.map((c, i) => (
        <span key={`${c.at}:${i}`} className="status-change">
          {details ? (
            <>
              {all || shown.length > 1 ? <b>{c.state}</b> : null}
              {all || shown.length > 1 ? ' ' : ''}
              {msg('set by {author} on {date}', { author: c.author || msg('unknown'), date: whenSet(c.at) })}
            </>
          ) : (
            c.state
          )}
        </span>
      ))}
    </span>
  );
}

import { isTextType, markupLabel } from '@nb/markup';
import type { ToolChestItem } from '../workspace/profiles';

/**
 * The Comment and Label columns of the Tool Chest's detail view, as Revu shows them. A tool keeps
 * them on itself (a Revu tool, or one with Label set on it) or on the markup it was saved from.
 */

const own = (item: ToolChestItem) => item.markups?.find((m) => m.type === item.type) ?? item.markups?.[0];

/** What the tool's markups carry as a comment: a text tool's words, or its Comment. */
export function toolComment(item: ToolChestItem): string {
  if (item.comment) return item.comment;
  const m = own(item);
  return ((m && (isTextType(m.type) ? m.text : m.comment)) ?? '').trim();
}

/** The Label the tool's markups take. */
export function toolMarkupLabel(item: ToolChestItem): string {
  if (item.markupLabel) return item.markupLabel;
  const m = own(item);
  return m ? markupLabel(m) : '';
}

export type ToolDetailColumn = 'subject' | 'comment' | 'label';
export type OptionalToolColumn = 'comment' | 'label';

/** Saved layout of the Tool Library's detail view columns (kept on the active profile). */
export interface ToolDetailColumns {
  /** Optional columns hidden by the user (Subject is always shown). */
  hidden?: OptionalToolColumn[];
  /** Column widths in pixels, as dragged at the header edges; missing ones share the remaining width. */
  widths?: Partial<Record<ToolDetailColumn, number>>;
}

export const TOOL_DETAIL_COLUMNS: readonly ToolDetailColumn[] = ['subject', 'comment', 'label'];

const DEFAULT_FR: Record<ToolDetailColumn, number> = {
  subject: 1.3,
  comment: 1,
  label: 1,
};

export const MIN_TOOL_COL_WIDTH: Record<ToolDetailColumn, number> = {
  subject: 60,
  comment: 40,
  label: 40,
};

export const MAX_TOOL_COL_WIDTH = 600;

/** Gap between detail columns (px), matching `.tool-head` and `.tool-text` in features.css. */
const COL_GAP = 6;
/** Row horizontal chrome outside the grid tracks (px): 42px start indent + 6px end padding + 2px borders. */
const ROW_CHROME = 50;

export function clampToolColumnWidth(col: ToolDetailColumn, width: number): number {
  return Math.min(MAX_TOOL_COL_WIDTH, Math.max(MIN_TOOL_COL_WIDTH[col], Math.round(width)));
}

/** Sanitizes a saved or imported `ToolDetailColumns` object. */
export function cleanToolDetailColumns(raw: unknown): ToolDetailColumns | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as { hidden?: unknown; widths?: unknown };
  const hidden: OptionalToolColumn[] = [];
  if (Array.isArray(src.hidden)) {
    for (const c of src.hidden) {
      if ((c === 'comment' || c === 'label') && !hidden.includes(c)) hidden.push(c);
    }
  }
  const widths: Partial<Record<ToolDetailColumn, number>> = {};
  if (src.widths && typeof src.widths === 'object') {
    for (const col of TOOL_DETAIL_COLUMNS) {
      const v = (src.widths as Record<string, unknown>)[col];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        widths[col] = clampToolColumnWidth(col, v);
      }
    }
  }
  const hasWidths = Object.keys(widths).length > 0;
  if (!hidden.length && !hasWidths) return undefined;
  return {
    ...(hidden.length ? { hidden } : {}),
    ...(hasWidths ? { widths } : {}),
  };
}

export function isToolColumnVisible(layout: ToolDetailColumns | undefined, col: OptionalToolColumn): boolean {
  return !layout?.hidden?.includes(col);
}

export function visibleToolColumns(layout?: ToolDetailColumns): ToolDetailColumn[] {
  return TOOL_DETAIL_COLUMNS.filter((c) => c === 'subject' || isToolColumnVisible(layout, c));
}

export function toggleToolColumn(layout: ToolDetailColumns | undefined, col: OptionalToolColumn): ToolDetailColumns | undefined {
  const prev = layout?.hidden ?? [];
  const hidden = prev.includes(col) ? prev.filter((c) => c !== col) : [...prev, col];
  return cleanToolDetailColumns({ ...layout, hidden });
}

export function setToolColumnWidth(layout: ToolDetailColumns | undefined, col: ToolDetailColumn, width: number): ToolDetailColumns {
  const widths = { ...layout?.widths, [col]: clampToolColumnWidth(col, width) };
  return { ...(layout?.hidden?.length ? { hidden: layout.hidden } : {}), widths };
}

export function resetToolColumnWidth(layout: ToolDetailColumns | undefined, col: ToolDetailColumn): ToolDetailColumns | undefined {
  if (!layout?.widths || !(col in layout.widths)) return cleanToolDetailColumns(layout);
  const { [col]: _, ...rest } = layout.widths;
  return cleanToolDetailColumns({ ...layout, widths: rest });
}

export function isDefaultToolColumns(layout?: ToolDetailColumns): boolean {
  return !cleanToolDetailColumns(layout);
}

/**
 * CSS grid template and minimum row width for the detail view's header and rows.
 * When no visible column has a custom width, columns share the panel proportionally with no
 * minimum width; once any visible column is dragged, custom widths stay in pixels while unresized
 * columns stay flexible down to their minimum width and the list scrolls horizontally if needed.
 */
export function toolDetailGridStyle(layout?: ToolDetailColumns): { columns: string; minWidth: number | null } {
  const visible = visibleToolColumns(layout);
  const widths = layout?.widths;
  const widthOf = (col: ToolDetailColumn): number | null => {
    const v = widths?.[col];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? clampToolColumnWidth(col, v) : null;
  };
  const anyCustom = visible.some((c) => widthOf(c) !== null);
  if (!anyCustom) {
    const columns = visible.length === 1 ? '1fr' : visible.map((c) => `${DEFAULT_FR[c]}fr`).join(' ');
    return { columns, minWidth: null };
  }
  const tracks = visible.map((c) => {
    const w = widthOf(c);
    return w !== null ? `${w}px` : `minmax(${MIN_TOOL_COL_WIDTH[c]}px, ${DEFAULT_FR[c]}fr)`;
  });
  const gridMin = visible.reduce((sum, c) => sum + (widthOf(c) ?? MIN_TOOL_COL_WIDTH[c]), 0) + (visible.length - 1) * COL_GAP;
  return { columns: tracks.join(' '), minWidth: gridMin + ROW_CHROME };
}

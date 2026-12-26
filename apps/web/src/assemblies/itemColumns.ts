/** The Items table's columns: where they start and how narrow each may be dragged. */
export const ITEM_COLUMNS = [
  { key: 'drag', width: 28, min: 28 },
  { key: 'itemNo', width: 80, min: 50 },
  { key: 'name', width: 170, min: 80 },
  { key: 'category', width: 110, min: 80 },
  { key: 'unit', width: 80, min: 50 },
  { key: 'unitCost', width: 90, min: 60 },
  { key: 'unitPrice', width: 90, min: 60 },
  { key: 'waste', width: 70, min: 50 },
  { key: 'roundUp', width: 130, min: 70 },
  { key: 'sku', width: 100, min: 60 },
  { key: 'description', width: 240, min: 100 },
  { key: 'productList', width: 220, min: 120 },
  { key: 'remove', width: 32, min: 32 },
] as const;

export type ItemColumnKey = (typeof ITEM_COLUMNS)[number]['key'];
export type ItemColumnWidths = Readonly<Record<ItemColumnKey, number>>;

export const DEFAULT_COLUMN_WIDTHS = Object.fromEntries(ITEM_COLUMNS.map((c) => [c.key, c.width])) as ItemColumnWidths;

/** The widest any column may be dragged. */
export const MAX_COLUMN_WIDTH = 800;

/** The widths with one column moved by `delta` pixels, never narrower than its minimum or wider than the maximum. */
export function resizeColumn(widths: ItemColumnWidths, key: ItemColumnKey, delta: number): ItemColumnWidths {
  const col = ITEM_COLUMNS.find((c) => c.key === key)!;
  const next = Math.min(MAX_COLUMN_WIDTH, Math.max(col.min, Math.round(widths[key] + delta)));
  return next === widths[key] ? widths : { ...widths, [key]: next };
}

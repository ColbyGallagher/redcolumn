import { ITEM_CATEGORIES, listCost, type Item, type ProductList } from '@nb/markup';
import { csvField } from '../takeoff/reportFiles';
import type { TableCell } from '../sheetsync/table';

/** Header labels, in column order. The caller passes translated ones; Item No leads so the code is never left out. */
export interface ItemsCsvLabels {
  itemNo: string;
  name: string;
  sku: string;
  description: string;
  category: string;
  unit: string;
  unitCost: string;
  unitPrice: string;
  waste: string;
}

/** The item list as CSV (the caller adds a BOM for Excel): one row per item, item number first. Cost and price are those the item prices from, a product list record included. */
export function itemsCsv(items: readonly Item[], lists: readonly ProductList[], labels: ItemsCsvLabels): string {
  const num = (n: number | undefined): TableCell => (n === undefined || !Number.isFinite(n) ? '' : Math.round(n * 1e6) / 1e6);
  const rows: TableCell[][] = [[labels.itemNo, labels.name, labels.sku, labels.description, labels.category, labels.unit, labels.unitCost, labels.unitPrice, labels.waste]];
  for (const i of items) {
    const priced = listCost(i, lists);
    rows.push([
      i.itemNo ?? '',
      i.name,
      i.sku ?? '',
      i.description ?? '',
      ITEM_CATEGORIES.find((c) => c.value === i.category)?.label ?? i.category,
      i.unit,
      num(priced.unitCost),
      num(priced.unitPrice),
      num(i.waste),
    ]);
  }
  return rows.map((r) => r.map(csvField).join(',')).join('\r\n');
}

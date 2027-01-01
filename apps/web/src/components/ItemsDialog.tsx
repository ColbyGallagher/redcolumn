import { msg } from '@nb/i18n';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ITEM_CATEGORIES, listCost, recordLabel, type Item, type ItemCategory, type ProductList } from '@nb/markup';
import { formatNumber } from '../columns/listColumns';
import { addToLibrary, loadEstimatingLibrary } from '../assemblies/estimatingLibrary';
import { DEFAULT_COLUMN_WIDTHS, ITEM_COLUMNS, MAX_COLUMN_WIDTH, resizeColumn, type ItemColumnKey, type ItemColumnWidths } from '../assemblies/itemColumns';
import { activeFilterCount, matchesFilter, NO_FILTER, unitsInUse, type ItemFilter } from '../assemblies/itemFilter';
import { editedLists, linkProductList, withoutUnusedBlankRecords } from '../assemblies/itemLists';
import { DEFAULT_UNITS } from '../assemblies/itemUnits';
import { itemsCsv } from '../assemblies/itemsExport';
import { nextItemNoDirection, reorderById, sortAlphabetically, sortByItemNo } from '../assemblies/ordering';
import { DragHandle, SortButton, useDragReorder } from './ReorderControls';

interface Props {
  initial: readonly Item[];
  productLists: readonly ProductList[];
  readOnly: boolean;
  /** Assembly items linked to each catalog item, so deleting one in use says so. */
  usage: Readonly<Record<string, number>>;
  /** Saves the items; `lists` are the product lists added or changed with them (from the library, or given a record to link to). */
  onSave: (items: Item[], lists: ProductList[]) => void;
  onManageLists: () => void;
  /** Saves the items as a CSV file; the text has no byte order mark yet. */
  onExportCsv: (csv: string) => void;
  onClose: () => void;
}

/** A new item, named "New item" (or "New item 2"... when that is taken). */
function newItem(category: ItemCategory, items: readonly Item[]): Item {
  const taken = new Set(items.map((i) => i.name.trim().toLowerCase()));
  let name = 'New item';
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `New item ${n}`;
  return { id: crypto.randomUUID(), name, category, unit: 'ea' };
}

function num(text: string): number | undefined | null {
  if (!text.trim()) return undefined;
  const n = Number(text.replace(/[,$\s%]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function NumberCell({ value, label, onChange, width = '100%', placeholder }: { value: number | undefined; label: string; onChange: (n: number | undefined) => void; width?: number | string; placeholder?: string }) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  const [bad, setBad] = useState(false);
  return (
    <input
      aria-label={label}
      value={text}
      placeholder={placeholder}
      style={{ width, boxSizing: 'border-box' }}
      aria-invalid={bad}
      onChange={(e) => {
        setText(e.target.value);
        const n = num(e.target.value);
        setBad(n === null);
        if (n !== null) onChange(n);
      }}
    />
  );
}

/** A description box that wraps its text and grows with it, so a long description shows in full. */
function GrowTextarea({ value, label, disabled, width, onChange }: { value: string; label: string; disabled: boolean; width: number; onChange: (v: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value, width]);
  return <textarea ref={ref} className="est-desc" rows={1} aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />;
}

/** The drag handle on a column heading's edge; the arrow keys resize it too. */
function ResizeHandle({ label, width, min, onResize }: { label: string; width: number; min: number; onResize: (delta: number) => void }) {
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={MAX_COLUMN_WIDTH}
      tabIndex={0}
      className="est-resize"
      onPointerDown={(e) => {
        e.preventDefault();
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        let last = e.clientX;
        const move = (m: PointerEvent) => {
          onResize(m.clientX - last);
          last = m.clientX;
        };
        const up = () => {
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
          el.removeEventListener('pointercancel', up);
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          onResize(e.key === 'ArrowRight' ? 10 : -10);
        }
      }}
    />
  );
}

/**
 * Takeoff › Items: the document's catalog of cost lines (materials, labour, equipment,
 * subcontracts and the rest), which assembly items link to for their name, unit, cost, waste and
 * rounding. An item can take its cost and price from a product list record.
 */
export function ItemsDialog({ initial, productLists, readOnly, usage, onSave, onManageLists, onExportCsv, onClose }: Props) {
  const [items, setItems] = useState<Item[]>(() => structuredClone([...initial]));
  const [lists, setLists] = useState<ProductList[]>(() => [...productLists]);
  const [filter, setFilterState] = useState<ItemFilter>(NO_FILTER);
  /** Rows edited or added since the filter last changed stay listed, so a row does not vanish while it is typed in. */
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
  const setFilter = (f: ItemFilter | ((f: ItemFilter) => ItemFilter)) => {
    setPinned(new Set());
    setFilterState(f);
  };
  const pin = (id: string) => setPinned((p) => (p.has(id) ? p : new Set(p).add(id)));
  const [filterOpen, setFilterOpen] = useState(false);
  const [widths, setWidths] = useState<ItemColumnWidths>(DEFAULT_COLUMN_WIDTHS);
  const [message, setMessage] = useState('');
  const [library, setLibrary] = useState(loadEstimatingLibrary);
  const shown = items.filter((i) => pinned.has(i.id) || matchesFilter(i, filter));
  const filters = activeFilterCount(filter);
  const unitOptions = useMemo(() => unitsInUse(items), [items]);
  const sized = (key: ItemColumnKey) => (delta: number) => setWidths((w) => resizeColumn(w, key, delta));
  const heading = (key: ItemColumnKey, label: string, title?: string) => (
    <th title={title}>
      {label}
      {key !== 'drag' && key !== 'remove' && <ResizeHandle label={msg('Resize the {column} column', { column: label })} width={widths[key]} min={ITEM_COLUMNS.find((c) => c.key === key)!.min} onResize={sized(key)} />}
    </th>
  );
  const itemDrag = useDragReorder(
    shown.map((i) => i.id),
    readOnly,
    (from, to, pos) => setItems((l) => reorderById(l, from, to, pos)),
  );
  const patch = (id: string, p: Partial<Item>) => {
    pin(id);
    setItems((l) => l.map((i) => (i.id === id ? { ...i, ...p } : i)));
  };
  const names = useMemo(() => {
    const seen = new Map<string, number>();
    for (const i of items) seen.set(i.name.trim().toLowerCase(), (seen.get(i.name.trim().toLowerCase()) ?? 0) + 1);
    return seen;
  }, [items]);
  const problem = (i: Item) => (!i.name.trim() ? msg('Name the item') : (names.get(i.name.trim().toLowerCase()) ?? 0) > 1 ? msg('Two items have this name') : undefined);
  const valid = items.every((i) => !problem(i));
  const fromLibrary = library.items.filter((i) => !items.some((x) => x.id === i.id));

  const remove = (i: Item) => {
    const used = usage[i.id] ?? 0;
    if (used && !confirm(msg('{used} assembly {used2, plural, one {item uses} other {items use}} “{name}”. Delete it anyway? They keep their own fields but lose the item’s defaults.', { used, used2: used, name: i.name }))) return;
    setItems((l) => l.filter((x) => x.id !== i.id));
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal columns-dialog estimating-dialog" role="dialog" aria-label={msg('Items')} onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <div className="columns-head">
          <h3>{msg('Items')}</h3>
        </div>
        <p className="hint-text asm-intro">
          {msg('The cost lines assemblies price from: materials, labour, equipment, subcontracts and other costs. Link an assembly item to one (Assemblies › Catalog) and it takes the item’s name, unit, cost, waste and rounding unless it sets its own. Link an item to a product list record and its cost and price follow the list.')}
        </p>
        {readOnly && <p className="columns-readonly">{msg('This document is read-only; items can be viewed but not changed.')}</p>}
        <div className="row est-toolbar">
          <button type="button" className={filters ? 'btn small active' : 'btn small'} aria-expanded={filterOpen} aria-controls="items-filter" title={msg('Choose which items are listed')} onClick={() => setFilterOpen((o) => !o)}>
            {filters ? msg('Filter ({count})', { count: filters }) : msg('Filter')}
          </button>
          {filters > 0 && !filterOpen && (
            <button type="button" className="btn small" onClick={() => setFilter(NO_FILTER)}>
              {msg('Clear filters')}
            </button>
          )}
          <span className="grow" />
          <SortButton items={items} getName={(i) => i.name} disabled={readOnly} noun={msg('items')} onSort={(dir) => setItems((l) => sortAlphabetically(l, (i) => i.name, dir))} />
          <button
            type="button"
            className="btn small"
            disabled={readOnly || items.length < 2}
            title={msg('Sort items by item number')}
            onClick={() => setItems((l) => sortByItemNo(l, (i) => i.itemNo, nextItemNoDirection(l, (i) => i.itemNo)))}
          >
            {msg('Sort by item no.')}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={!items.length}
            title={msg('Save these items, with their item numbers, as a CSV file')}
            onClick={() =>
              onExportCsv(
                itemsCsv(items, lists, {
                  itemNo: msg('Item No'),
                  name: msg('Name'),
                  sku: msg('SKU'),
                  description: msg('Description'),
                  category: msg('Category'),
                  unit: msg('Unit'),
                  unitCost: msg('Unit Cost'),
                  unitPrice: msg('Unit Price'),
                  waste: msg('Waste %'),
                }),
              )
            }
          >
            {msg('Export CSV…')}
          </button>
          <button type="button" className="btn small" disabled={readOnly} onClick={() => {
              const id = crypto.randomUUID();
              pin(id);
              setItems((l) => [...l, { ...newItem(filter.category || 'material', l), id }]);
            }}>
            {msg('+ Item')}
          </button>
          {fromLibrary.length > 0 && (
            <select
              aria-label={msg('Add from library')}
              value=""
              disabled={readOnly}
              onChange={(e) => {
                const item = fromLibrary.find((i) => i.id === e.target.value);
                if (!item) return;
                pin(item.id);
                setItems((l) => [...l, structuredClone(item)]);
                // The product list it prices from comes along.
                const list = item.listRef && library.productLists.find((x) => x.id === item.listRef!.listId);
                if (list && !lists.some((x) => x.id === list.id)) setLists((l) => [...l, list]);
                setMessage(msg('Added “{name}” from the library. Save to apply.', { name: item.name }));
              }}
            >
              <option value="">{msg('Add from library…')}</option>
              {fromLibrary.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
          )}
          <button type="button" className="btn small" onClick={onManageLists}>
            {msg('Product Lists…')}
          </button>
        </div>
        {filterOpen && (
          <div className="row est-toolbar est-filter" id="items-filter" role="group" aria-label={msg('Item filters')}>
            <label>
              {msg('Category')}{' '}
              <select aria-label={msg('Category filter')} value={filter.category} onChange={(e) => setFilter((f) => ({ ...f, category: e.target.value as ItemCategory | '' }))}>
                <option value="">{msg('All')}</option>
                {ITEM_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {msg('Unit')}{' '}
              <select aria-label={msg('Unit filter')} value={filter.unit} onChange={(e) => setFilter((f) => ({ ...f, unit: e.target.value }))}>
                <option value="">{msg('All')}</option>
                {unitOptions.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {msg('Item no.')}{' '}
              <select aria-label={msg('Item number filter')} value={filter.itemNo} onChange={(e) => setFilter((f) => ({ ...f, itemNo: e.target.value as ItemFilter['itemNo'] }))}>
                <option value="any">{msg('Any')}</option>
                <option value="has">{msg('Has a number')}</option>
                <option value="missing">{msg('Missing a number')}</option>
              </select>
            </label>
            <button type="button" className="btn small" disabled={!filters} onClick={() => setFilter(NO_FILTER)}>
              {msg('Clear filters')}
            </button>
          </div>
        )}
        <datalist id="items-units">
          {DEFAULT_UNITS.map((u) => (
            <option key={u} value={u} />
          ))}
        </datalist>
        <div className="est-grid">
          <table className="asm-table est-table est-resizable" style={{ width: ITEM_COLUMNS.reduce((n, c) => n + widths[c.key], 0) }}>
            <colgroup>
              {ITEM_COLUMNS.map((c) => (
                <col key={c.key} style={{ width: widths[c.key] }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th className="drag-col" />
                {heading('itemNo', msg('Item no.'))}
                {heading('name', msg('Name'))}
                {heading('category', msg('Category'))}
                {heading('unit', msg('Unit'))}
                {heading('unitCost', msg('Unit cost'))}
                {heading('unitPrice', msg('Unit price'))}
                {heading('waste', msg('Waste %'))}
                {heading('roundUp', msg('Round up'), msg('Round quantities up, to a whole number or a multiple you set'))}
                {heading('sku', msg('SKU'))}
                {heading('description', msg('Description'))}
                {heading('productList', msg('Product list'))}
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => {
                const list = i.listRef ? lists.find((l) => l.id === i.listRef!.listId) : undefined;
                const priced = listCost(i, lists);
                const err = problem(i);
                return (
                  <tr key={i.id} data-item={i.name} className={itemDrag.rowClass(i.id)} {...itemDrag.targetProps(i.id)}>
                    <td className="drag-handle-cell">
                      <DragHandle disabled={readOnly} label={msg('Drag to reorder {name}', { name: i.name || msg('item') })} onDragStart={(e) => itemDrag.start(i.id, e)} onDragEnd={itemDrag.end} />
                    </td>
                    <td>
                      <input aria-label={msg('Item number')} value={i.itemNo ?? ''} disabled={readOnly} style={{ width: '100%', boxSizing: 'border-box' }} onChange={(e) => patch(i.id, { itemNo: e.target.value || undefined })} />
                    </td>
                    <td>
                      <input aria-label={msg('Item name')} value={i.name} disabled={readOnly} aria-invalid={!!err} title={err} style={{ width: '100%', boxSizing: 'border-box' }} onChange={(e) => patch(i.id, { name: e.target.value })} />
                    </td>
                    <td>
                      <select aria-label={msg('Item category')} value={i.category} disabled={readOnly} style={{ width: '100%' }} onChange={(e) => patch(i.id, { category: e.target.value as ItemCategory })}>
                        {ITEM_CATEGORIES.map((c) => (
                          <option key={c.value} value={c.value}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input aria-label={msg('Item unit')} list="items-units" value={i.unit} disabled={readOnly} style={{ width: '100%', boxSizing: 'border-box' }} onChange={(e) => patch(i.id, { unit: e.target.value })} />
                    </td>
                    <td>
                      {i.listRef && priced.unitCost !== undefined && priced.unitCost !== i.unitCost ? (
                        <span className="num" title={msg('From {value}', { value: list?.name ?? msg('the product list') })}>
                          {formatNumber(priced.unitCost, 2)} <span className="muted">{msg('(list)')}</span>
                        </span>
                      ) : (
                        <NumberCell label={msg('Item unit cost')} value={i.unitCost} placeholder="—" onChange={(n) => patch(i.id, { unitCost: n })} />
                      )}
                    </td>
                    <td>
                      {i.listRef && priced.unitPrice !== undefined && priced.unitPrice !== i.unitPrice ? (
                        <span className="num" title={msg('From {value}', { value: list?.name ?? msg('the product list') })}>
                          {formatNumber(priced.unitPrice, 2)} <span className="muted">{msg('(list)')}</span>
                        </span>
                      ) : (
                        <NumberCell label={msg('Item unit price')} value={i.unitPrice} placeholder="—" onChange={(n) => patch(i.id, { unitPrice: n })} />
                      )}
                    </td>
                    <td>
                      <NumberCell label={msg('Item waste percent')} value={i.waste} placeholder="0" onChange={(n) => patch(i.id, { waste: n || undefined })} />
                    </td>
                    <td>
                      <div className="asm-round">
                        <input type="checkbox" aria-label={msg('Item round up')} checked={!!i.roundUp} disabled={readOnly} onChange={(e) => patch(i.id, { roundUp: e.target.checked || undefined, ...(e.target.checked ? {} : { roundTo: undefined, roundEach: undefined }) })} />
                        {i.roundUp && <NumberCell label={msg('Item round up to nearest')} value={i.roundTo} placeholder="1" width={44} onChange={(n) => patch(i.id, { roundTo: n !== undefined && n > 0 && n !== 1 ? n : undefined })} />}
                        {i.roundUp && (
                          <label className="asm-round-each" title={msg('Round each measurement up before adding them up, rather than the total once: four 14 ft runs of pipe sold in 8 ft lengths need 16 ft each, as offcuts cannot be joined.')}>
                            <input type="checkbox" aria-label={msg('Item round up each measurement')} checked={!!i.roundEach} disabled={readOnly} onChange={(e) => patch(i.id, { roundEach: e.target.checked || undefined })} />
                            {msg('each')}
                          </label>
                        )}
                      </div>
                    </td>
                    <td>
                      <input aria-label={msg('Item SKU')} value={i.sku ?? ''} disabled={readOnly} style={{ width: '100%', boxSizing: 'border-box' }} onChange={(e) => patch(i.id, { sku: e.target.value || undefined })} />
                    </td>
                    <td>
                      <GrowTextarea label={msg('Item description')} value={i.description ?? ''} disabled={readOnly} width={widths.description} onChange={(v) => patch(i.id, { description: v || undefined })} />
                    </td>
                    <td>
                      <select
                        aria-label={msg('Item product list')}
                        value={i.listRef?.listId ?? ''}
                        disabled={readOnly || !lists.length}
                        onChange={(e) => {
                          const linked = linkProductList(lists, e.target.value);
                          if (linked.lists !== lists) setLists([...linked.lists]);
                          patch(i.id, { listRef: linked.listRef });
                        }}
                      >
                        <option value="">{lists.length ? msg('None') : msg('No lists yet')}</option>
                        {lists.map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.name}
                          </option>
                        ))}
                      </select>
                      {list && (
                        <select aria-label={msg('Item product record')} value={i.listRef!.recordId} disabled={readOnly} style={{ maxWidth: '100%' }} onChange={(e) => patch(i.id, { listRef: { listId: list.id, recordId: e.target.value } })}>
                          {list.records.map((r) => (
                            <option key={r.id} value={r.id}>
                              {recordLabel(list, r)}
                            </option>
                          ))}
                          {!list.records.some((r) => r.id === i.listRef!.recordId) && <option value={i.listRef!.recordId}>{msg('(deleted record)')}</option>}
                        </select>
                      )}
                    </td>
                    <td>
                      <button type="button" className="ms-glyph" aria-label={msg('Remove {name}', { name: i.name })} title={msg('Remove')} disabled={readOnly} onClick={() => remove(i)}>
                        ×
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!shown.length && (
                <tr>
                  <td colSpan={13} className="empty">
                    {items.length ? msg('No items match the filter.') : msg('No items yet. Add one, or bring them in with Assemblies › Import.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {message && <p className="columns-message">{message}</p>}
        <div className="actions columns-actions">
          <button
            type="button"
            className="btn small"
            disabled={!items.length || !valid}
            title={msg('Keep a copy of these items (and the product lists they use) in this browser, for any document')}
            onClick={() => {
              const used = new Set(items.flatMap((i) => (i.listRef ? [i.listRef.listId] : [])));
              const ok = addToLibrary({ items, productLists: lists.filter((l) => used.has(l.id)) });
              setLibrary(loadEstimatingLibrary());
              setMessage(ok ? msg('Saved {count, plural, one {# item} other {# items}} to the library.', { count: items.length }) : msg('This browser would not keep the library (private window or storage full).'));
            }}
          >
            {msg('Save to Library')}
          </button>
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose}>
            {readOnly ? msg('Close') : msg('Cancel')}
          </button>
          {!readOnly && (
            <button type="button" className="btn primary" disabled={!valid} title={valid ? undefined : msg('Fix the problems shown in red first')} onClick={() => {
                const saved = items.map((i) => ({ ...i, name: i.name.trim(), unit: i.unit.trim() }));
                onSave(saved, editedLists(productLists, withoutUnusedBlankRecords(productLists, lists, saved)));
              }}>
              {msg('Save')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

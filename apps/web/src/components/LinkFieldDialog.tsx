import { useMemo, useState } from 'react';
import { msg } from '@nb/i18n';
import { MARKUP_LABELS, type CustomColumn, type FieldLinkSource, type Markup } from '@nb/markup';
import { cellsFor, type Cell, type CellContext } from '../columns/listColumns';
import { linkedValue, linkProblem, linkValueChoices, shownValue } from '../columns/fieldLinks';

interface Props {
  /** The markup whose field is linked. */
  markup: Markup;
  column: CustomColumn;
  markups: readonly Markup[];
  cellContext: CellContext;
  /** The markups ticked to start with (those picked on the drawing); the field's link when unset. */
  initial?: readonly FieldLinkSource[];
  onApply: (sources: FieldLinkSource[]) => void;
  onCancel: () => void;
}

/** Most markups listed at once; a search narrows the rest. */
const MAX_ROWS = 300;

/**
 * Link a custom column field to markups: tick the markups whose values it adds up, and choose
 * for each one which value (its measurement, length, area, or one of its columns).
 */
export function LinkFieldDialog({ markup, column, markups, cellContext, initial, onApply, onCancel }: Props) {
  const choices = linkValueChoices(cellContext.columns);
  const rows = useMemo(
    () =>
      markups
        .filter((m) => m.id !== markup.id && m.type !== 'space')
        .map((m) => {
          const cells = cellsFor(m, cellContext);
          const values = choices.filter((c) => cells[c.key]?.num != null && cells[c.key]!.text !== '');
          return { m, cells, values };
        })
        .filter((r) => r.values.length),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [markups, markup.id, cellContext],
  );
  const [picked, setPicked] = useState<Map<string, string>>(() => new Map((initial ?? markup.fieldLinks?.[column.id]?.sources ?? []).map((s) => [s.id, s.key])));
  // Ticked when the list opened: they stay at the top while ticks change, so rows do not jump.
  const [first] = useState(() => new Set(picked.keys()));
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  const q = search.trim().toLowerCase();
  const label = (r: (typeof rows)[number]) => `${r.cells.seq?.text ?? ''} ${r.m.subject || MARKUP_LABELS[r.m.type] || ''} ${r.cells.label?.text ?? ''} ${r.cells.measurement?.text ?? ''}`;
  // The markups already picked come first, so a list opened from the drawing shows them together.
  const shown = rows
    .filter((r) => picked.has(r.m.id) || !q || label(r).toLowerCase().includes(q))
    .sort((a, b) => Number(first.has(b.m.id)) - Number(first.has(a.m.id)))
    .slice(0, MAX_ROWS);
  const sources: FieldLinkSource[] = [...picked].map(([id, key]) => ({ id, key }));
  const valueOf = (cell: Cell | undefined) => cell?.num ?? 0;
  const total = rows.reduce((sum, r) => (picked.has(r.m.id) ? sum + shownValue(r.m, picked.get(r.m.id)!, valueOf(r.cells[picked.get(r.m.id)!]), cellContext) : sum), 0);

  const toggle = (id: string, on: boolean, firstKey: string) => {
    const next = new Map(picked);
    if (on) next.set(id, next.get(id) ?? firstKey);
    else next.delete(id);
    setPicked(next);
    setError(null);
  };
  const choose = (id: string, key: string) => setPicked(new Map(picked).set(id, key));

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <form
        className="modal link-field-dialog"
        aria-label={msg('Link to Markups')}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          const problem = linkProblem(markups, cellContext.columns, markup.id, column.id, sources);
          if (problem) setError(problem);
          else onApply(sources);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
        }}
      >
        <h3>{msg('Link “{column}” to markups', { column: column.name })}</h3>
        <p>{msg('The field shows the total of the values you tick, and follows them as they change. If a linked markup is deleted, its link is removed.')}</p>
        <input type="search" placeholder={msg('Search by ID, subject or measurement')} aria-label={msg('Search markups')} value={search} onChange={(e) => setSearch(e.target.value)} autoFocus />
        <div className="link-field-rows" role="list">
          {shown.length === 0 && <p className="pref-hint">{msg('No other markup has a measurement or number to link to.')}</p>}
          {shown.map((r) => {
            const key = picked.get(r.m.id);
            const first = r.values.find((v) => v.key === 'measurement')?.key ?? r.values[0]!.key;
            const name = r.m.subject || MARKUP_LABELS[r.m.type] || r.m.type;
            return (
              <div key={r.m.id} className="link-field-row" role="listitem">
                <label>
                  <input type="checkbox" checked={key !== undefined} onChange={(e) => toggle(r.m.id, e.target.checked, first)} />
                  <span>{msg('{id} {name} (page {page})', { id: r.cells.seq?.text ? `#${r.cells.seq.text}` : '', name, page: r.m.pageIndex + 1 })}</span>
                </label>
                <select aria-label={msg('Value of {name}', { name })} value={key ?? first} disabled={key === undefined} onChange={(e) => choose(r.m.id, e.target.value)}>
                  {r.values.map((v) => (
                    <option key={v.key} value={v.key}>
                      {msg('{label}: {value}', { label: v.label, value: r.cells[v.key]!.text })}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
        <p className="pref-hint">{msg('Total: {total}', { total: linkedValue(total, column) })}</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={!sources.length}>
            {msg('Link')}
          </button>
        </div>
      </form>
    </div>
  );
}

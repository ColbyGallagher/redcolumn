import { msg } from '@nb/i18n';
import { BUILT_IN_TOTALS, parsePages, parseTarget, quantityTotal, targetText, type QuantityFilter, type QuantityLinkDef, type QuantityRecord, type QuantityTotal } from '@nb/markup/quantityLink';
import { useMemo, useState } from 'react';
import { choices, totalChoiceNames } from '../quantitylink/records';
import { totalProblem, type LinkOutcome } from '../quantitylink/apply';
import type { QuantityLinkStatus, SavedQuantityLinks } from '../quantitylink/useQuantityLinks';

interface Props {
  saved: SavedQuantityLinks;
  status: QuantityLinkStatus;
  outcomes: ReadonlyMap<string, LinkOutcome>;
  records: readonly QuantityRecord[];
  /** Number and calculation columns, which can be totalled too. */
  numberColumns: readonly { key: `custom:${string}`; label: string }[];
  /** The workbook is written by itself as totals change (desktop app, or a browser that can write the file). */
  canWrite: boolean;
  /** A browser that cannot write files: updates are downloaded. */
  downloadOnly: boolean;
  /** The workbook's links were found only by this document's file name (its /ID and contents differ). */
  matchedByName?: boolean;
  onChooseWorkbook: () => void;
  onUnlinkWorkbook: () => void;
  onSetLinks: (links: QuantityLinkDef[]) => void;
  onUpdate: () => void;
  onClose: () => void;
}

const totalLabels = (): Record<Exclude<QuantityTotal, `custom:${string}`>, string> => ({
  length: msg('Length'),
  perimeter: msg('Perimeter'),
  area: msg('Area'),
  wallArea: msg('Wall Area'),
  volume: msg('Volume'),
  count: msg('Count'),
  markups: msg('Number of markups'),
  cost: msg('Cost'),
});

type FilterKey = Exclude<keyof QuantityFilter, 'pages'>;

/** The filter lists, with the field each matches and its label. */
const FILTERS = (): { key: FilterKey; label: string; pick: (r: QuantityRecord) => string | readonly string[] }[] => [
  { key: 'subjects', label: msg('Subject'), pick: (r) => r.subject },
  { key: 'labels', label: msg('Label'), pick: (r) => r.label },
  { key: 'layers', label: msg('Layer'), pick: (r) => r.layer },
  { key: 'colors', label: msg('Colour'), pick: (r) => r.color },
  { key: 'authors', label: msg('Author'), pick: (r) => r.author },
  { key: 'statuses', label: msg('Status'), pick: (r) => r.status },
  { key: 'spaces', label: msg('Space'), pick: (r) => r.spaces },
];

interface Draft {
  id: string;
  title: string;
  target: string;
  total: QuantityTotal;
  filter: QuantityFilter;
}

const newId = () => `ql-${Math.random().toString(36).slice(2, 10)}`;

function statusText(s: QuantityLinkStatus): string {
  if (s.kind === 'updating') return msg('Updating…');
  if (s.kind === 'updated') {
    const at = new Date(s.at).toLocaleTimeString();
    if (s.how === 'live') return msg('Written into the open workbook · {at}', { at });
    if (s.how === 'download') return msg('Updated workbook downloaded · {at}', { at });
    return msg('Workbook updated · {at}', { at });
  }
  if (s.kind === 'error') return s.message;
  return '';
}

/** Short words for a filter, as the links table shows it. */
function filterText(f: QuantityFilter, labels: ReturnType<typeof FILTERS>): string {
  const parts = labels.flatMap((x) => (f[x.key]?.length ? [`${x.label}: ${f[x.key]!.join(', ')}`] : []));
  if (f.pages) parts.push(msg('Pages {pages}', { pages: f.pages }));
  return parts.length ? parts.join(' · ') : msg('Every markup');
}

/** Quantity Link: cells of an Excel workbook that hold filtered takeoff totals, kept up to date as markups change. */
export function QuantityLinkDialog({ saved, status, outcomes, records, numberColumns, canWrite, downloadOnly, matchedByName, onChooseWorkbook, onUnlinkWorkbook, onSetLinks, onUpdate, onClose }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const filters = FILTERS();
  const labels = totalLabels();
  // A custom column named like a built-in total ("Cost") gets a suffix, so the Total list never shows one name twice.
  const names = totalChoiceNames(labels, numberColumns, (name) => msg('{name} (custom column)', { name }));
  const totalName = (t: QuantityTotal) => names[t] ?? t;
  const options = useMemo(() => Object.fromEntries(filters.map((f) => [f.key, choices(records, f.pick)])) as Record<FilterKey, string[]>, [records]);
  const busy = status.kind === 'updating';

  const target = draft ? parseTarget(draft.target) : null;
  const pagesOk = !draft?.filter.pages || !!parsePages(draft.filter.pages);
  const preview = draft && pagesOk ? quantityTotal(records, draft.filter, draft.total) : null;

  const save = () => {
    if (!draft || !target || !pagesOk) return;
    const filter: QuantityFilter = Object.fromEntries(Object.entries(draft.filter).filter(([, v]) => (Array.isArray(v) ? v.length : typeof v === 'string' && v.trim()))) as QuantityFilter;
    const link: QuantityLinkDef = { id: draft.id, title: draft.title.trim(), target, filter, total: draft.total };
    const at = saved.links.findIndex((l) => l.id === draft.id);
    onSetLinks(at >= 0 ? saved.links.map((l, i) => (i === at ? link : l)) : [...saved.links, link]);
    setDraft(null);
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal quantity-link-dialog" role="dialog" aria-label={msg('Quantity Link')} onMouseDown={(e) => e.stopPropagation()}>
        <h3>{msg('Quantity Link')}</h3>
        <p className="hint-text">{msg('Each link puts the total of the markups that match its filter (the area of one subject on some pages, say) into one cell of an Excel workbook, and keeps it up to date as the markups change. The rest of the workbook is left as it is.')}</p>
        <div className="ql-workbook">
          <span>{msg('Workbook:')}</span> {saved.workbook ? <b data-testid="ql-workbook-name">{saved.workbook.name}</b> : <i>{msg('none chosen')}</i>}{' '}
          <button className="btn" onClick={onChooseWorkbook} disabled={busy}>
            {saved.workbook ? msg('Change Workbook…') : msg('Choose Workbook…')}
          </button>
          {saved.workbook && (
            <button className="btn" onClick={onUnlinkWorkbook} disabled={busy}>
              {msg('Unlink')}
            </button>
          )}
        </div>
        {saved.workbook && downloadOnly && <p className="hint-text">{msg('This browser cannot write to files: Download Updated Workbook saves a copy with the cells filled in. Replace your workbook with it.')}</p>}
        {saved.workbook && matchedByName && (
          <p className="hint-text" role="status" data-testid="ql-matched-by-name">
            {msg('These links were found in the workbook by this document’s file name only: its PDF ID and contents differ from the PDF they were made for (a new revision, or another drawing with the same name). Check they belong to this drawing.')}
          </p>
        )}
        {statusText(status) && (
          <p className={status.kind === 'error' ? 'form-error' : 'hint-text'} role={status.kind === 'error' ? 'alert' : 'status'}>
            {statusText(status)}
          </p>
        )}

        {saved.links.length > 0 ? (
          <table className="ql-links">
            <thead>
              <tr>
                <th>{msg('Cell')}</th>
                <th>{msg('Total')}</th>
                <th>{msg('Markups')}</th>
                <th>{msg('Value')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {saved.links.map((l) => {
                const now = quantityTotal(records, l.filter, l.total);
                const out = outcomes.get(l.id);
                return (
                  <tr key={l.id} data-testid="ql-link">
                    <td>
                      {targetText(l.target)}
                      {l.title && <div className="hint-text">{l.title}</div>}
                    </td>
                    <td>{totalName(l.total)}</td>
                    <td>{filterText(l.filter, filters)}</td>
                    <td data-testid="ql-value">
                      {now.ok ? `${now.value}${now.unit ? ` ${now.unit}` : ''}` : <span className="form-error">{totalProblem(now.error, now.units)}</span>}
                      {out && !out.ok && <div className="form-error">{out.problem}</div>}
                    </td>
                    <td className="ql-actions">
                      <button className="btn" aria-label={msg('Edit link {cell}', { cell: targetText(l.target) })} onClick={() => setDraft({ id: l.id, title: l.title, target: targetText(l.target), total: l.total, filter: { ...l.filter } })}>
                        {msg('Edit')}
                      </button>
                      <button className="btn" aria-label={msg('Remove link {cell}', { cell: targetText(l.target) })} onClick={() => onSetLinks(saved.links.filter((x) => x.id !== l.id))}>
                        {msg('Remove')}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          !draft && <p>{msg('No links yet. Add one for each cell that should hold a total.')}</p>
        )}

        {draft ? (
          <fieldset className="ql-form">
            <legend>{saved.links.some((l) => l.id === draft.id) ? msg('Edit link') : msg('New link')}</legend>
            <label className="col-field">
              <span>{msg('Cell or name')}</span>
              <input value={draft.target} placeholder={msg('Takeoff!B4, or a name defined in the workbook')} aria-invalid={draft.target.trim() !== '' && !target} onChange={(e) => setDraft({ ...draft, target: e.target.value })} />
            </label>
            <label className="col-field">
              <span>{msg('Total')}</span>
              <select value={draft.total} onChange={(e) => setDraft({ ...draft, total: e.target.value as QuantityTotal })}>
                {BUILT_IN_TOTALS.map((t) => (
                  <option key={t} value={t}>
                    {labels[t]}
                  </option>
                ))}
                {numberColumns.map((c) => (
                  <option key={c.key} value={c.key}>
                    {totalName(c.key)}
                  </option>
                ))}
              </select>
            </label>
            {filters.map((f) => {
              const values = [...new Set([...options[f.key], ...(draft.filter[f.key] ?? [])])];
              if (!values.length) return null;
              return (
                <label className="col-field" key={f.key}>
                  <span>{f.label}</span>
                  <select multiple size={Math.min(4, values.length)} value={draft.filter[f.key] ?? []} onChange={(e) => setDraft({ ...draft, filter: { ...draft.filter, [f.key]: [...e.target.selectedOptions].map((o) => o.value) } })}>
                    {values.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
            <label className="col-field">
              <span>{msg('Pages')}</span>
              <input value={draft.filter.pages ?? ''} placeholder={msg('All pages, or 1-3, 5')} aria-invalid={!pagesOk} onChange={(e) => setDraft({ ...draft, filter: { ...draft.filter, pages: e.target.value } })} />
            </label>
            <label className="col-field">
              <span>{msg('Description')}</span>
              <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </label>
            <p className="hint-text" role="status" data-testid="ql-preview">
              {!pagesOk
                ? totalProblem('badPages')
                : preview?.ok
                  ? msg('{value} from {count, plural, one {# markup} other {# markups}}', { value: `${preview.value}${preview.unit ? ` ${preview.unit}` : ''}`, count: preview.matched })
                  : preview
                    ? totalProblem(preview.error, preview.units)
                    : ''}
              {' '}
              {msg('Hold Ctrl (⌘ on a Mac) to pick several values in a list; a list with nothing picked matches every markup.')}
            </p>
            <div className="actions">
              <button className="btn" onClick={() => setDraft(null)}>
                {msg('Cancel')}
              </button>
              <button className="btn primary" disabled={!target || !pagesOk} onClick={save}>
                {msg('Save Link')}
              </button>
            </div>
          </fieldset>
        ) : (
          <div className="actions">
            <button className="btn" onClick={() => setDraft({ id: newId(), title: '', target: '', total: 'area', filter: {} })}>
              {msg('Add Link…')}
            </button>
            <span className="spacer" />
            {saved.workbook && saved.links.length > 0 && (
              <button className="btn" disabled={busy} onClick={onUpdate} title={canWrite ? msg('The cells also update by themselves as markups change') : undefined}>
                {downloadOnly ? msg('Download Updated Workbook') : msg('Update Now')}
              </button>
            )}
            <button className="btn primary" onClick={onClose}>
              {msg('Close')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

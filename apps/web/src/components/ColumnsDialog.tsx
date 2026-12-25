import { msg, msgParts } from '@nb/i18n';
import { ColorField } from './ColorMenu';
import { lazy } from '../i18n/lazy';
import { keyed } from '../i18n/keyed';
import { useMemo, useRef, useState } from 'react';
import { COLUMN_TYPES, importColumnsXml, MARKUP_LABELS, columnsToXml, type ColumnSet, type ColumnTotal, type ColumnType, type CustomColumn, type Markup, type MarkupStatusDef } from '@nb/markup';
import { FUNCTION_NAMES, parseFormula } from '../columns/formula';
import { BUILT_IN_COLUMNS, cellsFor, FORMULA_ALIASES, customKey, listColumns, newColumnName, resolveLayout, type CellContext } from '../columns/listColumns';
import type { MarkupListSettings } from '../workspace/profiles';
import { columnTotal, defaultTotal, totalForType } from '../columns/subtotals';

interface Props {
  initial: ColumnSet;
  readOnly: boolean;
  /** A markup to preview calculations with (the selected one, else the first). */
  sample: Markup | null;
  cellContext: Omit<CellContext, 'columns' | 'statuses'>;
  profileTemplate: ColumnSet | null;
  onSave: (set: ColumnSet) => void;
  onSaveTemplate: (set: ColumnSet) => void;
  onExportXml: (xml: string) => void;
  onClose: () => void;
  /** The Markups list's own settings (the profile's), where built-in columns' options live. */
  list: MarkupListSettings;
  onListChange: (fn: (l: MarkupListSettings) => MarkupListSettings) => void;
}

/** What each built-in column is, shown when it is selected. */
const BUILT_IN_HINTS = lazy((): Partial<Record<string, string>> => ({
  seq: msg('Each markup’s ID: numbered 1, 2, 3… in the order markups are made, never reused.'),
  subject: msg('The markup’s subject; its type’s name until one is typed.'),
  page: msg('The page number the markup is on.'),
  sheet: msg('The page’s label or sheet number.'),
  space: msg('The Spaces the markup lies in.'),
  measurement: msg('The measurement’s value at its page or viewport scale.'),
  assembly: msg('The assembly a measurement is taken off as (Tools › Takeoff › Assemblies).'),
  author: msg('Who made the markup.'),
  date: msg('When the markup was last changed.'),
  status: msg('The markup’s status. Define the statuses on the Statuses tab.'),
  checked: msg('Bluebeam’s checkmark: ticked off, separate from the status.'),
  comment: msg('The markup’s comment, or the text of a text box.'),
  type: msg('The kind of markup.'),
  color: msg('The markup’s line colour.'),
  capture: msg('A picture of the markup taken with right-click › Capture.'),
  photos: msg('The photos attached to the markup (Tools › Capture).'),
}));

const builtInId = (key: string) => `builtin:${key}`;

const TYPE_ICONS: Record<ColumnType, string> = { text: 'Aa', multiline: '¶', choice: '▾', number: '#', date: '📅', checkmark: '☑', formula: 'ƒx' };

function formulaError(c: CustomColumn, all: readonly CustomColumn[]): string | null {
  if (c.type !== 'formula') return null;
  if (!c.formula?.trim()) return msg('Enter a formula');
  try {
    parseFormula(c.formula);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const names = new Set([...BUILT_IN_COLUMNS.map((b) => b.label.toLowerCase()), 'comment', 'color', ...Object.keys(FORMULA_ALIASES), ...all.map((x) => x.name.trim().toLowerCase())]);
  const missing = [...c.formula.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]!.trim()).find((n) => !names.has(n.toLowerCase()));
  return missing !== undefined ? msg('No column named [{missing}]', { missing }) : null;
}

/**
 * Custom columns and statuses for the document's markup list →
 * Manage Columns: add text, multiline, dropdown, number, date and calculation columns, mark them
 * required, and define the statuses markups can be given. Shared as XML.
 */
export function ColumnsDialog({ initial, readOnly, sample, cellContext, profileTemplate, onSave, onSaveTemplate, onExportXml, onClose, list, onListChange }: Props) {
  const [tab, setTab] = useState<'columns' | 'statuses'>('columns');
  const [columns, setColumns] = useState<CustomColumn[]>(initial.columns);
  const [statuses, setStatuses] = useState<MarkupStatusDef[]>(initial.statuses);
  const [selectedId, setSelectedId] = useState<string | null>(initial.columns[0]?.id ?? builtInId(BUILT_IN_COLUMNS[0]!.key));
  const [newOption, setNewOption] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const formulaRef = useRef<HTMLTextAreaElement>(null);

  const selected = columns.find((c) => c.id === selectedId) ?? null;
  const builtIn = BUILT_IN_COLUMNS.find((b) => builtInId(b.key) === selectedId) ?? null;
  // Whether each built-in column shows in the Markups list (the profile's column layout).
  const layout = resolveLayout(list.columns, listColumns(columns));
  const shownInList = (key: string) => !layout.find((c) => c.key === key)?.hidden;
  const setShownInList = (key: string, shown: boolean) =>
    onListChange((l) => ({ ...l, columns: layout.map((c) => ({ key: c.key, width: c.width, hidden: c.key === key ? !shown : c.hidden })) }));
  const patch = (p: Partial<CustomColumn>) => setColumns((cs) => cs.map((c) => (c.id === selectedId ? { ...c, ...p } : c)));

  const nameProblem = (c: CustomColumn) => {
    const n = c.name.trim().toLowerCase();
    if (!n) return msg('Name is required');
    if (BUILT_IN_COLUMNS.some((b) => b.label.toLowerCase() === n)) return msg('A built-in column has this name');
    if (columns.some((o) => o.id !== c.id && o.name.trim().toLowerCase() === n)) return msg('Another column has this name');
    return null;
  };
  const problems = columns.map((c) => nameProblem(c) ?? formulaError(c, columns) ?? (c.type === 'choice' && !c.options?.length ? msg('Add at least one choice') : null));
  const statusProblem = statuses.some((s) => !s.name.trim()) ? msg('Every status needs a name') : null;
  const valid = problems.every((p) => !p) && !statusProblem;

  const preview = useMemo(() => {
    if (!selected || selected.type !== 'formula' || !sample) return null;
    const cells = cellsFor(sample, { ...cellContext, columns, statuses });
    return cells[customKey(selected.id)] ?? null;
  }, [selected, sample, cellContext, columns, statuses]);

  const addColumn = (type: ColumnType) => {
    const base = COLUMN_TYPES.find((t) => t.value === type)!.label.replace('Multiline text', 'Notes');
    const c: CustomColumn = {
      id: crypto.randomUUID(),
      name: newColumnName(base, columns.map((x) => x.name)),
      type,
      ...(type === 'choice' ? { options: ['Option 1', 'Option 2'] } : {}),
      ...(type === 'formula' ? { formula: '', decimals: 2 } : {}),
      ...(defaultTotal(type) ? { total: defaultTotal(type) } : {}),
    };
    setColumns((cs) => [...cs, c]);
    setSelectedId(c.id);
  };

  /** A punch list: where, which trade, when and who, and a checkmark when done, with punch statuses. */
  const addPunchList = () => {
    const have = new Set(columns.map((c) => c.name.toLowerCase()));
    const add: CustomColumn[] = [
      { id: crypto.randomUUID(), name: 'Location', type: 'text' },
      { id: crypto.randomUUID(), name: 'Trade', type: 'choice', options: ['General', 'Electrical', 'Mechanical', 'Plumbing', 'Fire', 'Finishes', 'Structural'] },
      { id: crypto.randomUUID(), name: 'Assigned To', type: 'text' },
      { id: crypto.randomUUID(), name: 'Due', type: 'date' },
      { id: crypto.randomUUID(), name: 'Done', type: 'checkmark' },
    ].filter((c) => !have.has(c.name.toLowerCase())) as CustomColumn[];
    setColumns((cs) => [...cs, ...add]);
    setStatuses((ss) => {
      const names = new Set(ss.map((x) => x.name.toLowerCase()));
      const punch = [
        { id: 'open', name: 'Open', color: '#dc2626' },
        { id: 'ready', name: 'Ready for Inspection', color: '#d97706' },
        { id: 'closed', name: 'Closed', color: '#16a34a' },
      ].filter((x) => !names.has(x.name.toLowerCase()) && !ss.some((y) => y.id === x.id));
      return [...ss, ...punch];
    });
    setMessage(msg('Added {count} punch list column(s) and statuses. Save to apply.', { count: add.length }));
  };

  const move = (id: string, by: -1 | 1) =>
    setColumns((cs) => {
      const i = cs.findIndex((c) => c.id === id);
      const j = i + by;
      if (j < 0 || j >= cs.length) return cs;
      const next = [...cs];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  const insertRef = (text: string) => {
    if (!selected) return;
    const el = formulaRef.current;
    const cur = selected.formula ?? '';
    const at = el ? el.selectionStart : cur.length;
    const end = el ? el.selectionEnd : cur.length;
    patch({ formula: cur.slice(0, at) + text + cur.slice(end) });
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + text.length, at + text.length);
    });
  };

  const load = (set: { columns: CustomColumn[]; statuses?: MarkupStatusDef[] }, how: string) => {
    setColumns(set.columns);
    if (set.statuses) setStatuses(set.statuses);
    setSelectedId(set.columns[0]?.id ?? null);
    setMessage(msg('{how}: {count} column(s), {count2} status(es). Save to apply.', { how, count: set.columns.length, count2: (set.statuses ?? statuses).length - 1 }));
  };

  const refsFor = selected ? [...BUILT_IN_COLUMNS.filter((b) => b.key !== 'color').map((b) => b.label), ...columns.filter((c) => c.id !== selected.id).map((c) => c.name)] : [];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal columns-dialog" role="dialog" aria-label={msg('Custom columns')} onMouseDown={(e) => e.stopPropagation()}>
        <div className="columns-head">
          <h3>{msg('Markup Columns & Statuses')}</h3>
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'columns'} className={tab === 'columns' ? 'active' : ''} onClick={() => setTab('columns')}>
              {msg('Columns ({count})', { count: BUILT_IN_COLUMNS.length + columns.length })}
            </button>
            <button role="tab" aria-selected={tab === 'statuses'} className={tab === 'statuses' ? 'active' : ''} onClick={() => setTab('statuses')}>
              {msg('Statuses ({count})', { count: statuses.length - 1 })}
            </button>
          </div>
        </div>
        {readOnly && <p className="columns-readonly">{msg('This document is read-only; columns can be viewed and exported but not changed.')}</p>}

        {tab === 'columns' ? (
          <div className="columns-body">
            <div className="columns-list">
              <ul>
                <li className="col-section">{msg('Built-in')}</li>
                {BUILT_IN_COLUMNS.map((b) => (
                  <li key={b.key}>
                    <button className={`col-row builtin${builtInId(b.key) === selectedId ? ' active' : ''}`} onClick={() => setSelectedId(builtInId(b.key))} title={msg('Built-in: always there, cannot be deleted')}>
                      <span className="col-type-icon" aria-hidden="true">
                        🔒
                      </span>
                      <span className="col-name">{b.label}</span>
                      {!shownInList(b.key) && <span className="col-hidden">{msg('hidden')}</span>}
                    </button>
                  </li>
                ))}
                <li className="col-section">{msg('Custom')}</li>
                {columns.map((c, i) => (
                  <li key={c.id}>
                    <button className={`col-row${c.id === selectedId ? ' active' : ''}${problems[i] ? ' invalid' : ''}`} onClick={() => setSelectedId(c.id)}>
                      <span className="col-type-icon">{TYPE_ICONS[c.type]}</span>
                      <span className="col-name">{c.name || msg('Untitled')}</span>
                      {c.required && (
                        <span className="req" title={msg('Required')}>
                          *
                        </span>
                      )}
                    </button>
                  </li>
                ))}
                {!columns.length && <li className="empty">{msg('No custom columns yet. Add one below.')}</li>}
              </ul>
              <div className="col-add">
                <span>{msg('Add column')}</span>
                <div className="col-add-grid">
                  {COLUMN_TYPES.map((t) => (
                    <button key={t.value} className="btn small" disabled={readOnly} title={t.hint} onClick={() => addColumn(t.value)}>
                      <span className="col-type-icon">{TYPE_ICONS[t.value]}</span> {t.label}
                    </button>
                  ))}
                </div>
                <button className="btn small" disabled={readOnly} title={msg('Location, Trade, Due date, Assigned to and a Done checkmark, plus Open / Ready for inspection / Closed statuses: a punch list')} onClick={addPunchList}>
                  {msg('+ Punch list columns')}
                </button>
              </div>
            </div>

            <div className="columns-editor">
              {builtIn ? (
                <div className="builtin-editor">
                  <h4>{builtIn.label}</h4>
                  <p className="hint-text">{BUILT_IN_HINTS()[builtIn.key]}</p>
                  <p className="hint-text">{msg('Built-in columns are always there: they cannot be renamed or deleted. Their options apply straight away, to your profile.')}</p>
                  <label className="col-toggle">
                    <input type="checkbox" checked={shownInList(builtIn.key)} onChange={(e) => setShownInList(builtIn.key, e.target.checked)} />
                    <span>
                      <b>{msg('Show in the Markups list')}</b>
                    </span>
                  </label>
                  {builtIn.key === 'status' && (
                    <>
                      <div className="col-field">
                        <span>{msg('Status history')}</span>
                        <label className="col-toggle">
                          <input type="radio" name="status-history" checked={list.statusHistory !== 'latest'} onChange={() => onListChange((l) => ({ ...l, statusHistory: 'all' }))} />
                          <span>
                            {keyed(msgParts('{b} — the whole history, as Bluebeam lists it', { b: <b>{msg('Every status change')}</b> }))}
                          </span>
                        </label>
                        <label className="col-toggle">
                          <input type="radio" name="status-history" checked={list.statusHistory === 'latest'} onChange={() => onListChange((l) => ({ ...l, statusHistory: 'latest' }))} />
                          <span>
                            <b>{msg('Latest status only')}</b>
                          </span>
                        </label>
                      </div>
                      <label className="col-toggle">
                        <input type="checkbox" checked={list.statusDetails !== false} onChange={(e) => onListChange((l) => ({ ...l, statusDetails: e.target.checked }))} />
                        <span>
                          {keyed(msgParts('{b} — “Completed set by Julie Smit on 28/01/2026 at 2:30 PM”', { b: <b>{msg('Show who changed it and when')}</b> }))}
                        </span>
                      </label>
                      <p className="hint-text">{msg('Every status change is recorded with who made it and when, and saved in the PDF so Bluebeam shows the same history.')}</p>
                    </>
                  )}
                  {builtIn.key === 'comment' && (
                    <label className="col-toggle">
                      <input type="checkbox" checked={list.wrapComments !== false} onChange={(e) => onListChange((l) => ({ ...l, wrapComments: e.target.checked }))} />
                      <span>
                        {keyed(msgParts('{b} — show all of a comment; rows grow to fit', { b: <b>{msg('Wrap comments')}</b> }))}
                      </span>
                    </label>
                  )}
                  {builtIn.key === 'subject' && (
                    <label className="col-toggle">
                      <input type="checkbox" checked={list.typeIcons !== false} onChange={(e) => onListChange((l) => ({ ...l, typeIcons: e.target.checked }))} />
                      <span>
                        {keyed(msgParts('{b} — a cloud, arrow… beside each subject, in the markup’s colour', { b: <b>{msg('Show type icons')}</b> }))}
                      </span>
                    </label>
                  )}
                </div>
              ) : !selected ? (
                <p className="empty">{msg('Select a column to edit it, or add one.')}</p>
              ) : (
                <fieldset disabled={readOnly}>
                  <label className="col-field">
                    <span>{msg('Name')}</span>
                    <input value={selected.name} aria-invalid={!!nameProblem(selected)} onChange={(e) => patch({ name: e.target.value })} />
                    {nameProblem(selected) && <em className="col-error">{nameProblem(selected)}</em>}
                  </label>
                  <div className="col-field">
                    <span>{msg('Type')}</span>
                    <div className="col-types">
                      {COLUMN_TYPES.map((t) => (
                        <button
                          key={t.value}
                          className={`col-type${selected.type === t.value ? ' active' : ''}`}
                          title={t.hint}
                          onClick={() =>
                            patch({
                              type: t.value,
                              ...(t.value === 'choice' && !selected.options?.length ? { options: ['Option 1', 'Option 2'] } : {}),
                              ...(t.value === 'formula' && selected.formula === undefined ? { formula: '' } : {}),
                              total: totalForType(t.value, selected.total),
                            })
                          }
                        >
                          <span className="col-type-icon">{TYPE_ICONS[t.value]}</span>
                          {t.label}
                        </button>
                      ))}
                    </div>
                    <small className="hint-text">{COLUMN_TYPES.find((t) => t.value === selected.type)?.hint}</small>
                  </div>

                  {selected.type !== 'formula' && (
                    <label className="col-toggle">
                      <input type="checkbox" checked={!!selected.required} onChange={(e) => patch({ required: e.target.checked })} />
                      <span>
                        {keyed(msgParts('{b} — markups without a value are flagged in the list', { b: <b>{msg('Required')}</b> }))}
                      </span>
                    </label>
                  )}

                  {selected.type === 'choice' && (
                    <div className="col-field">
                      <span>{msg('Choices')}</span>
                      <ul className="col-options">
                        {(selected.options ?? []).map((o, i) => (
                          <li key={i}>
                            <input
                              value={o}
                              onChange={(e) => patch({ options: selected.options!.map((x, j) => (j === i ? e.target.value : x)) })}
                            />
                            <button className="btn flat" title={msg('Move up')} disabled={i === 0} onClick={() => {
                              const next = [...selected.options!];
                              [next[i - 1], next[i]] = [next[i]!, next[i - 1]!];
                              patch({ options: next });
                            }}>
                              ↑
                            </button>
                            <button className="btn flat" title={msg('Remove')} onClick={() => patch({ options: selected.options!.filter((_, j) => j !== i) })}>
                              ×
                            </button>
                          </li>
                        ))}
                      </ul>
                      <div className="row">
                        <input
                          value={newOption}
                          placeholder={msg('New choice')}
                          onChange={(e) => setNewOption(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newOption.trim()) {
                              patch({ options: [...(selected.options ?? []), newOption.trim()] });
                              setNewOption('');
                            }
                          }}
                        />
                        <button
                          className="btn"
                          disabled={!newOption.trim()}
                          onClick={() => {
                            patch({ options: [...(selected.options ?? []), newOption.trim()] });
                            setNewOption('');
                          }}
                        >
                          {msg('Add')}
                        </button>
                      </div>
                    </div>
                  )}

                  {selected.type === 'formula' && (
                    <div className="col-field">
                      <span>{msg('Formula')}</span>
                      <textarea
                        ref={formulaRef}
                        className="col-formula"
                        rows={3}
                        spellCheck={false}
                        value={selected.formula ?? ''}
                        placeholder={msg('[Quantity] * [Unit Cost]')}
                        aria-invalid={!!formulaError(selected, columns)}
                        onChange={(e) => patch({ formula: e.target.value })}
                      />
                      <div className="col-insert">
                        <span>{msg('Columns')}</span>
                        {refsFor.map((n) => (
                          <button key={n} className="chip" onClick={() => insertRef(`[${n}]`)}>
                            {n}
                          </button>
                        ))}
                      </div>
                      <div className="col-insert">
                        <span>{msg('Functions')}</span>
                        {FUNCTION_NAMES.map((f) => (
                          <button key={f} className="chip fn" onClick={() => insertRef(`${f}(`)}>
                            {f}
                          </button>
                        ))}
                        {['+', '-', '*', '/', '&', '=', '>', '<'].map((o) => (
                          <button key={o} className="chip op" onClick={() => insertRef(` ${o} `)}>
                            {o}
                          </button>
                        ))}
                      </div>
                      <div className={`col-preview${formulaError(selected, columns) || preview?.error ? ' bad' : ''}`}>
                        {formulaError(selected, columns) ? (
                          <>⚠ {formulaError(selected, columns)}</>
                        ) : !sample ? (
                          <>{msg('✓ Formula is valid. Draw a markup to preview its result.')}</>
                        ) : preview?.error ? (
                          <>⚠ {preview.error}</>
                        ) : (
                          <>
                            {keyed(msgParts('✓ For {value} on page {page}: {b}', { value: sample.subject || MARKUP_LABELS[sample.type], page: sample.pageIndex + 1, b: <b>{preview?.text || msg('(empty)')}</b> }))}
                          </>
                        )}
                      </div>
                    </div>
                  )}

                  {(selected.type === 'number' || selected.type === 'formula') && (
                    <label className="col-field inline">
                      <span>{msg('Decimal places')}</span>
                      <select value={selected.decimals ?? ''} onChange={(e) => patch({ decimals: e.target.value === '' ? undefined : Number(e.target.value) })}>
                        <option value="">{msg('Auto')}</option>
                        {[0, 1, 2, 3, 4].map((d) => (
                          <option key={d} value={d}>
                            {d}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {(selected.type === 'number' || selected.type === 'formula') && (
                    <label className="col-field inline">
                      <span>{msg('Total')}</span>
                      <select data-testid="column-total" value={columnTotal(selected).total} onChange={(e) => patch({ total: e.target.value as ColumnTotal })}>
                        <option value="sum">{msg('Sum')}</option>
                        <option value="average">{msg('Average')}</option>
                        <option value="none">{msg('None (a rate, such as Unit Cost)')}</option>
                      </select>
                      {columnTotal(selected).fromName && <small className="hint-text">{msg('Chosen from the column’s name; pick one to set it.')}</small>}
                    </label>
                  )}

                  {selected.type !== 'formula' && (
                    <label className="col-field">
                      <span>{msg('Default value for new markups')}</span>
                      {selected.type === 'checkmark' ? (
                        <input type="checkbox" checked={selected.defaultValue === 'true'} onChange={(e) => patch({ defaultValue: e.target.checked ? 'true' : undefined })} />
                      ) : selected.type === 'choice' ? (
                        <select value={selected.defaultValue ?? ''} onChange={(e) => patch({ defaultValue: e.target.value || undefined })}>
                          <option value="">{msg('(none)')}</option>
                          {(selected.options ?? []).map((o) => (
                            <option key={o} value={o}>
                              {o}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type={selected.type === 'number' ? 'number' : selected.type === 'date' ? 'date' : 'text'}
                          value={selected.defaultValue ?? ''}
                          onChange={(e) => patch({ defaultValue: e.target.value || undefined })}
                        />
                      )}
                    </label>
                  )}

                  <div className="col-editor-actions">
                    <button className="btn small" disabled={columns[0]?.id === selected.id} onClick={() => move(selected.id, -1)}>
                      {msg('Move up')}
                    </button>
                    <button className="btn small" disabled={columns.at(-1)?.id === selected.id} onClick={() => move(selected.id, 1)}>
                      {msg('Move down')}
                    </button>
                    <span className="grow" />
                    <button
                      className="btn small danger"
                      onClick={() => {
                        if (!confirm(msg('Delete the column "{name}"? Its values are removed from the list (they stay stored on markups until overwritten).', { name: selected.name }))) return;
                        const i = columns.findIndex((c) => c.id === selected.id);
                        const rest = columns.filter((c) => c.id !== selected.id);
                        setColumns(rest);
                        setSelectedId(rest[Math.min(i, rest.length - 1)]?.id ?? null);
                      }}
                    >
                      {msg('Delete column')}
                    </button>
                  </div>
                </fieldset>
              )}
            </div>
          </div>
        ) : (
          <div className="statuses-body">
            <p className="hint-text">{msg('Statuses markups can be given in the list and Properties. Reviewers see the colour next to each markup.')}</p>
            <ul className="status-rows">
              {statuses.map((s, i) => (
                <li key={s.id}>
                  <ColorField value={s.color} disabled={readOnly} onChange={(picked) => setStatuses((all) => all.map((x) => (x.id === s.id ? { ...x, color: picked } : x)))} />
                  <input
                    value={s.name}
                    disabled={readOnly || s.id === 'none'}
                    aria-invalid={!s.name.trim()}
                    onChange={(e) => setStatuses((all) => all.map((x) => (x.id === s.id ? { ...x, name: e.target.value } : x)))}
                  />
                  {s.id === 'none' ? (
                    <span className="hint-text">{msg('No status')}</span>
                  ) : (
                    <>
                      <button className="btn flat" title={msg('Move up')} disabled={readOnly || i <= 1} onClick={() => setStatuses((all) => {
                        const next = [...all];
                        [next[i - 1], next[i]] = [next[i]!, next[i - 1]!];
                        return next;
                      })}>
                        ↑
                      </button>
                      <button className="btn flat" title={msg('Remove')} disabled={readOnly} onClick={() => setStatuses((all) => all.filter((x) => x.id !== s.id))}>
                        ×
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
            <button
              className="btn small"
              disabled={readOnly}
              onClick={() => setStatuses((all) => [...all, { id: crypto.randomUUID(), name: `Status ${all.length}`, color: '#f59e0b' }])}
            >
              {msg('+ Add status')}
            </button>
            {statusProblem && <p className="col-error">{statusProblem}</p>}
          </div>
        )}

        {message && <p className="columns-message">{message}</p>}
        {!readOnly && !valid && (
          <p className="col-error" role="alert">
            {msg('Can’t save yet: {value}', { value: statusProblem ?? `${columns[problems.findIndex((p) => p)]?.name || msg('Untitled')}: ${problems.find((p) => p)}` })}
          </p>
        )}
        <div className="actions columns-actions">
          <button className="btn small" disabled={readOnly} onClick={() => importRef.current?.click()} title={msg('Load columns and statuses from an XML file')}>
            {msg('Import XML…')}
          </button>
          <button className="btn small" onClick={() => onExportXml(columnsToXml({ columns, statuses }))} title={msg('Save these columns and statuses as XML to share')}>
            {msg('Export XML')}
          </button>
          <button className="btn small" disabled={readOnly || !profileTemplate} onClick={() => profileTemplate && load(profileTemplate, msg('Loaded profile defaults'))} title={msg('Use the columns saved in your profile')}>
            {msg('Load profile defaults')}
          </button>
          <button
            className="btn small"
            disabled={!valid}
            onClick={() => {
              onSaveTemplate({ columns, statuses });
              setMessage(msg('Saved as your profile’s default columns: new documents start with them.'));
            }}
            title={msg('New documents will start with these columns and statuses')}
          >
            {msg('Set as profile default')}
          </button>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {readOnly ? msg('Close') : msg('Cancel')}
          </button>
          {!readOnly && (
            <button className="btn primary" disabled={!valid} onClick={() => onSave({ columns: columns.map((c) => ({ ...c, name: c.name.trim() })), statuses })}>
              {msg('Save')}
            </button>
          )}
        </div>
        <input
          ref={importRef}
          type="file"
          accept=".xml,application/xml,text/xml"
          hidden
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try {
              load(importColumnsXml(await f.text()), `Imported ${f.name}`);
            } catch (err) {
              setMessage(err instanceof Error ? err.message : String(err));
            }
          }}
        />
      </div>
    </div>
  );
}

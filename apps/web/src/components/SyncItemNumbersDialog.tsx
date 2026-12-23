import { msg } from '@nb/i18n';
import { useMemo, useState } from 'react';
import type { Item } from '@nb/markup';
import { planSync, resolveConflicts, type SyncFill, type SyncTarget } from '../assemblies/itemNumberSync';

export interface SyncDocument {
  id: string;
  label: string;
  items: readonly Item[];
  readOnly: boolean;
}

interface Props {
  library: readonly Item[];
  documents: readonly SyncDocument[];
  /** The id of the document to start with ticked. */
  activeId?: string;
  onApply: (changes: SyncFill[]) => void;
  onClose: () => void;
}

const LIBRARY = 'library';

/**
 * Takeoff › Sync Item Numbers: finds the same item in the shared library and in the ticked open
 * documents (by id, else by name, description, unit and category) and fills blank item numbers
 * from the number the others carry. Differing numbers are listed as conflicts and left alone unless
 * you pick one. Only item numbers change.
 */
export function SyncItemNumbersDialog({ library, documents, activeId, onApply, onClose }: Props) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(documents.filter((d) => d.id === activeId && !d.readOnly).map((d) => d.id)));
  const [chosen, setChosen] = useState<ReadonlyMap<string, string>>(new Map());
  /** Fills the user unticked, as `target:item`. */
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const fillKey = (f: { targetId: string; itemId: string }) => `${f.targetId}:${f.itemId}`;
  const targets = useMemo<SyncTarget[]>(
    () => [{ id: LIBRARY, label: msg('Library'), items: library }, ...documents.filter((d) => picked.has(d.id)).map((d) => ({ id: d.id, label: d.label, items: d.items }))],
    [library, documents, picked],
  );
  const plan = useMemo(() => planSync(targets), [targets]);
  const changes = useMemo(() => [...plan.fills.filter((f) => !skipped.has(fillKey(f))), ...resolveConflicts(plan, chosen)], [plan, chosen, skipped]);
  const toggle = (id: string) => {
    setChosen(new Map());
    setPicked((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  };
  const by = (b: 'id' | 'spec') => (b === 'id' ? msg('same item') : msg('same name, unit and category'));

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal columns-dialog estimating-dialog" role="dialog" aria-label={msg('Sync Item Numbers')} onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <div className="columns-head">
          <h3>{msg('Sync Item Numbers')}</h3>
        </div>
        <p className="hint-text asm-intro">
          {msg('Matches the same item in the library and the documents you tick, by item or by name, description, unit and category, and fills blank item numbers from the number the others carry. Rates, formulas and links are not touched. Items with different numbers are conflicts and stay as they are unless you choose a number.')}
        </p>
        <p className="hint-text">{msg('Changes to documents can be undone with Edit › Undo. Changes to the library cannot be undone.')}</p>
        <fieldset className="row">
          <legend>{msg('Documents to sync with the library')}</legend>
          {documents.length === 0 && <p className="empty">{msg('No documents are open.')}</p>}
          {documents.map((d) => (
            <label key={d.id}>
              <input type="checkbox" checked={picked.has(d.id)} disabled={d.readOnly} onChange={() => toggle(d.id)} /> {d.label}
              {d.readOnly ? ` ${msg('(read-only)')}` : ''}
            </label>
          ))}
        </fieldset>
        <div className="est-grid">
          <h4>{msg('Blank item numbers to fill')}</h4>
          {plan.fills.length === 0 ? (
            <p className="empty">{msg('Nothing to fill.')}</p>
          ) : (
            <table className="asm-table est-table" aria-label={msg('Item numbers to fill')}>
              <thead>
                <tr>
                  <th>{msg('Apply')}</th>
                  <th>{msg('Item')}</th>
                  <th>{msg('In')}</th>
                  <th>{msg('Item no.')}</th>
                  <th>{msg('Matched by')}</th>
                </tr>
              </thead>
              <tbody>
                {plan.fills.map((f) => (
                  <tr key={fillKey(f)}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={msg('Fill {name} in {place}', { name: f.name, place: targets.find((t) => t.id === f.targetId)?.label ?? '' })}
                        checked={!skipped.has(fillKey(f))}
                        onChange={() =>
                          setSkipped((s) => {
                            const n = new Set(s);
                            if (!n.delete(fillKey(f))) n.add(fillKey(f));
                            return n;
                          })
                        }
                      />
                    </td>
                    <td>{f.name}</td>
                    <td>{targets.find((t) => t.id === f.targetId)?.label}</td>
                    <td>{f.itemNo}</td>
                    <td>{by(f.by)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {plan.blocked.length > 0 && (
            <>
              <h4>{msg('Not filled')}</h4>
              <ul aria-label={msg('Item numbers not filled')}>
                {plan.blocked.map((b) => (
                  <li key={fillKey(b)}>{msg('{name} in {place} would take {itemNo}, but “{other}” already has it.', { name: b.name, place: targets.find((t) => t.id === b.targetId)?.label ?? '', itemNo: b.itemNo, other: b.otherName })}</li>
                ))}
              </ul>
            </>
          )}
          <h4>{msg('Conflicts')}</h4>
          {plan.conflicts.length === 0 ? (
            <p className="empty">{msg('No conflicts.')}</p>
          ) : (
            <table className="asm-table est-table" aria-label={msg('Item number conflicts')}>
              <thead>
                <tr>
                  <th>{msg('Item')}</th>
                  <th>{msg('Numbers in use')}</th>
                  <th>{msg('Use')}</th>
                </tr>
              </thead>
              <tbody>
                {plan.conflicts.map((c) => (
                  <tr key={c.key} data-conflict={c.name}>
                    <td>{c.name}</td>
                    <td>{c.numbers.map((n) => `${n.itemNo} (${n.targets.join(', ')})`).join('; ')}</td>
                    <td>
                      <select
                        aria-label={msg('Item number for {name}', { name: c.name })}
                        value={chosen.get(c.key) ?? ''}
                        onChange={(e) =>
                          setChosen((m) => {
                            const n = new Map(m);
                            if (e.target.value) n.set(c.key, e.target.value);
                            else n.delete(c.key);
                            return n;
                          })
                        }
                      >
                        <option value="">{msg('Leave as they are')}</option>
                        {c.numbers.map((n) => (
                          <option key={n.itemNo} value={n.itemNo}>
                            {n.itemNo}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="row">
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!changes.length} onClick={() => onApply(changes)}>
            {msg('{count, plural, one {Apply # change} other {Apply # changes}}', { count: changes.length })}
          </button>
        </div>
      </div>
    </div>
  );
}

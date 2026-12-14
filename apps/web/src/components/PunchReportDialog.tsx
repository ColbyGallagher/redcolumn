import { msg } from '@nb/i18n';
import type { PunchKind } from '@nb/markup';
import { useState } from 'react';

export interface PunchReportRequest {
  format: 'pdf' | 'csv';
  kinds: PunchKind[];
  openOnly: boolean;
  /** Empty for every trade. */
  trade: string;
  /** PDF: a picture of the drawing around each item. */
  snapshots: boolean;
  /** PDF: each item's photos, with their marks. */
  photos: boolean;
}

interface Props {
  trades: readonly string[];
  /** How many items there are of each kind, to say what the report will hold. */
  counts: Record<PunchKind, number>;
  busy: boolean;
  onRun: (req: PunchReportRequest) => void;
  onClose: () => void;
}

/** Tools › Punch › Punch Report: which items, and as a PDF of cards (snapshot and photos) or a CSV. */
export function PunchReportDialog({ trades, counts, busy, onRun, onClose }: Props) {
  const [req, setReq] = useState<PunchReportRequest>({ format: 'pdf', kinds: ['punch'], openOnly: false, trade: '', snapshots: true, photos: true });
  const set = (patch: Partial<PunchReportRequest>) => setReq((r) => ({ ...r, ...patch }));
  const kind = (k: PunchKind, on: boolean) => set({ kinds: on ? [...new Set([...req.kinds, k])] : req.kinds.filter((x) => x !== k) });
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <form
        className="modal punch-report-dialog"
        role="dialog"
        aria-label={msg('Punch Report')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (req.kinds.length) onRun(req);
        }}
      >
        <h3>{msg('Punch Report')}</h3>
        <fieldset>
          <legend>{msg('Items')}</legend>
          <label>
            <input type="checkbox" checked={req.kinds.includes('punch')} onChange={(e) => kind('punch', e.target.checked)} /> {msg('Punch items ({count})', { count: counts.punch })}
          </label>
          <label>
            <input type="checkbox" checked={req.kinds.includes('rfi')} onChange={(e) => kind('rfi', e.target.checked)} /> {msg('RFIs ({count})', { count: counts.rfi })}
          </label>
          <label>
            <input type="checkbox" checked={req.openOnly} onChange={(e) => set({ openOnly: e.target.checked })} /> {msg('Open items only (not Closed)')}
          </label>
          <label className="row">
            {msg('Trade')}
            <select value={req.trade} onChange={(e) => set({ trade: e.target.value })} aria-label={msg('Trade')}>
              <option value="">{msg('All trades')}</option>
              {trades.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
        </fieldset>
        <fieldset>
          <legend>{msg('Format')}</legend>
          <label>
            <input type="radio" name="punch-format" checked={req.format === 'pdf'} onChange={() => set({ format: 'pdf' })} /> {msg('PDF: a card per item')}
          </label>
          <label>
            <input type="radio" name="punch-format" checked={req.format === 'csv'} onChange={() => set({ format: 'csv' })} /> {msg('CSV: a row per item')}
          </label>
          <label>
            <input type="checkbox" disabled={req.format !== 'pdf'} checked={req.snapshots} onChange={(e) => set({ snapshots: e.target.checked })} /> {msg('Snapshot of the drawing around each item')}
          </label>
          <label>
            <input type="checkbox" disabled={req.format !== 'pdf'} checked={req.photos} onChange={(e) => set({ photos: e.target.checked })} /> {msg('Photos')}
          </label>
        </fieldset>
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={busy || !req.kinds.length}>
            {busy ? msg('Working…') : msg('Export')}
          </button>
        </div>
      </form>
    </div>
  );
}

import { msg } from '@nb/i18n';
import { useCallback, useMemo, useRef, useState } from 'react';
import { arrangements, DEFAULT_SETUP, defaultColumns, layoutSheets, PAPER_SIZES, PER_SHEET, type PrintSetup, type PrintSource, type Scaling, type Sheet } from '../documents/printLayout';
import { parsePageRange, printPdfBytes, sheetsPdf } from '../documents/printPdf';
import { PrintPreview } from './PrintPreview';

interface Props {
  /** Page sizes in points, as shown. */
  pages: readonly { width: number; height: number }[];
  currentPage: number;
  /** The file to print from: with the markups written in, or as it is for the document alone. */
  source: (content: PrintSetup['content'], dimFiltered: boolean) => Promise<Uint8Array | ArrayBuffer>;
  thinLines: boolean;
  /** The Markups list is filtered (so filtered-out markups can print dimmed). */
  filtering?: boolean;
  onClose: () => void;
}

type Which = 'all' | 'current' | 'range';

const ROTATIONS = ['auto', 0, 90, 180, 270] as const;

/**
 * File › Print: what goes on which paper, with a preview of each sheet. The browser's print dialog
 * opens next, for the printer and the number of copies.
 */
export function PrintDialog({ pages, currentPage, source, thinLines, filtering = false, onClose }: Props) {
  const [setup, setSetup] = useState<PrintSetup>(DEFAULT_SETUP);
  const [which, setWhich] = useState<Which>('all');
  const [range, setRange] = useState(`${currentPage + 1}`);
  const [dimFiltered, setDimFiltered] = useState(true);
  const [shown, setShown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<PrintSetup>) => setSetup((s) => ({ ...s, ...patch }));

  const pageCount = pages.length;
  const chosen = useMemo(
    () => (which === 'all' ? parsePageRange('', pageCount) : which === 'current' ? [currentPage] : parsePageRange(range, pageCount)),
    [which, range, currentPage, pageCount],
  );
  const sheets = useMemo(() => {
    const sources: PrintSource[] = (chosen ?? []).map((page) => ({ page, rect: { x: 0, y: 0, w: pages[page]!.width, h: pages[page]!.height } }));
    return layoutSheets(sources, setup);
  }, [chosen, pages, setup]);
  const index = Math.min(shown, Math.max(0, sheets.length - 1));

  // Writing the markups into the file is the slow part, so it happens once for each choice.
  const files = useRef(new Map<string, Promise<Uint8Array | ArrayBuffer>>());
  const dimOthers = filtering && dimFiltered && setup.content !== 'document';
  const file = useCallback(() => {
    const key = `${setup.content} ${dimOthers}`;
    let found = files.current.get(key);
    if (!found) files.current.set(key, (found = source(setup.content, dimOthers)));
    return found;
    // `source` is a new function on every render of the app; the file it gives is what is kept.
  }, [setup.content, dimOthers]);
  const render = useCallback(
    async (list: readonly Sheet[]) => sheetsPdf(await file(), setup.content, list, { thinLines, dim: setup.dim, greyscale: setup.greyscale }),
    [file, thinLines, setup.content, setup.dim, setup.greyscale],
  );

  // Only a change to this sheet draws the preview again.
  const sheetKey = JSON.stringify(sheets[index] ?? null);
  const preview = useMemo(() => {
    const sheet = JSON.parse(sheetKey) as Sheet | null;
    return sheet ? () => render([sheet]) : null;
  }, [sheetKey, render]);

  const radio = (value: Which, label: string) => (
    <label className="row">
      <input type="radio" name="which" checked={which === value} onChange={() => setWhich(value)} />
      {label}
    </label>
  );
  const check = (label: string, checked: boolean, onChange: (on: boolean) => void) => (
    <label className="row">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <form
        className="modal print-dialog"
        role="dialog"
        aria-label={msg('Print')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!sheets.length || !chosen || busy) return;
          setBusy(true);
          setError(null);
          render(sheets)
            .then((bytes) => {
              printPdfBytes(bytes);
              onClose();
            })
            .catch((err) => {
              setError(err instanceof Error ? err.message : String(err));
              setBusy(false);
            });
        }}
      >
        <h3>{msg('Print')}</h3>
        <div className="print-columns">
          <div className="print-preview">
            <PrintPreview sheet={preview} greyscale={setup.greyscale} />
            <div className="print-pager">
              <button type="button" className="btn small" disabled={index <= 0} onClick={() => setShown(index - 1)} aria-label={msg('Previous sheet')}>
                ‹
              </button>
              <span>{msg('Sheet {sheet} of {count}', { sheet: sheets.length ? index + 1 : 0, count: sheets.length })}</span>
              <button type="button" className="btn small" disabled={index >= sheets.length - 1} onClick={() => setShown(index + 1)} aria-label={msg('Next sheet')}>
                ›
              </button>
            </div>
          </div>

          <div className="print-settings">
            <fieldset>
              <legend>{msg('Pages')}</legend>
              {radio('all', msg('All {pageCount} pages', { pageCount }))}
              {radio('current', msg('Current page ({page})', { page: currentPage + 1 }))}
              <div className="row">
                {radio('range', msg('Pages'))}
                <input type="text" value={range} aria-label={msg('Page range')} placeholder="e.g. 1-3, 5" onFocus={() => setWhich('range')} onChange={(e) => setRange(e.target.value)} />
              </div>
              {which === 'range' && !chosen && <p className="print-error">{msg('Enter pages between 1 and {pageCount}, e.g. 1-3, 5.', { pageCount })}</p>}
              {check(msg('Reverse order'), setup.reverse, (reverse) => set({ reverse }))}
            </fieldset>

            <fieldset>
              <legend>{msg('Paper')}</legend>
              <label className="row">
                {msg('Paper size')}
                <select value={setup.paper} onChange={(e) => set({ paper: e.target.value })}>
                  {Object.keys(PAPER_SIZES).map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
              <div className="row" role="group" aria-label={msg('Orientation')}>
                {([false, true] as const).map((landscape) => (
                  <button key={String(landscape)} type="button" className={`btn small${setup.landscape === landscape ? ' primary' : ''}`} aria-pressed={setup.landscape === landscape} onClick={() => set({ landscape, columns: defaultColumns(setup.perSheet, landscape) })}>
                    {landscape ? msg('Landscape') : msg('Portrait')}
                  </button>
                ))}
              </div>
              <label className="row">
                {msg('Rotation')}
                <select value={setup.rotation} onChange={(e) => set({ rotation: ROTATIONS.find((r) => String(r) === e.target.value) ?? 'auto' })}>
                  {ROTATIONS.map((r) => (
                    <option key={r} value={r}>
                      {r === 'auto' ? msg('Automatic') : msg('{degrees}°', { degrees: r })}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>

            <fieldset>
              <legend>{msg('Page scaling')}</legend>
              <label className="row">
                {msg('Scaling')}
                <select value={setup.scaling} onChange={(e) => set({ scaling: e.target.value as Scaling })}>
                  <option value="fit">{msg('Fit to paper')}</option>
                  <option value="custom">{msg('Custom scale')}</option>
                  <option value="multiple">{msg('Multiple pages per sheet')}</option>
                  <option value="tile">{msg('Tile large pages')}</option>
                </select>
              </label>
              {setup.scaling === 'custom' && (
                <label className="row">
                  {msg('Scale (%)')}
                  <input type="number" min={1} max={1000} step="any" required value={setup.scale || ''} onChange={(e) => set({ scale: Number(e.target.value) })} />
                </label>
              )}
              {setup.scaling === 'multiple' && (
                <>
                  <label className="row">
                    {msg('Pages per sheet')}
                    <select value={setup.perSheet} onChange={(e) => set({ perSheet: Number(e.target.value), columns: defaultColumns(Number(e.target.value), setup.landscape) })}>
                      {PER_SHEET.map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                  </label>
                  <label className="row">
                    {msg('Arrangement')}
                    <select value={arrangements(setup.perSheet).includes(setup.columns) ? setup.columns : arrangements(setup.perSheet)[0]} onChange={(e) => set({ columns: Number(e.target.value) })}>
                      {arrangements(setup.perSheet).map((c) => (
                        <option key={c} value={c}>
                          {msg('{columns} across × {rows} down', { columns: c, rows: setup.perSheet / c })}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="row">
                    {msg('Order')}
                    <select value={setup.order} onChange={(e) => set({ order: e.target.value as PrintSetup['order'] })}>
                      <option value="across">{msg('Across, then down')}</option>
                      <option value="down">{msg('Down, then across')}</option>
                    </select>
                  </label>
                </>
              )}
            </fieldset>

            <fieldset>
              <legend>{msg('Content')}</legend>
              <label className="row">
                {msg('Print')}
                <select value={setup.content} onChange={(e) => set({ content: e.target.value as PrintSetup['content'] })}>
                  <option value="all">{msg('Document and markups')}</option>
                  <option value="document">{msg('Document only')}</option>
                  <option value="markups">{msg('Markups only')}</option>
                </select>
              </label>
              {setup.content !== 'markups' && check(msg('Dim page content'), setup.dim, (dim) => set({ dim }))}
              {check(msg('Print in greyscale'), setup.greyscale, (greyscale) => set({ greyscale }))}
              {filtering && setup.content !== 'document' && check(msg("Dim markups the Markups list's filter leaves out"), dimFiltered, setDimFiltered)}
            </fieldset>
          </div>
        </div>
        <p className="print-hint">{msg('Choose the printer and number of copies in the print dialog that opens next.')}</p>
        {error && <p className="print-error">{error}</p>}
        <div className="actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={!sheets.length || !chosen || busy}>
            {busy ? msg('Preparing…') : msg('Print…')}
          </button>
        </div>
      </form>
    </div>
  );
}

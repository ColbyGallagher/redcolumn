import { msg } from '@nb/i18n';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { arrangements, DEFAULT_SETUP, defaultColumns, layoutSheets, PAPER_SIZES, PER_SHEET, type PrintSetup, type PrintSource, type Rect, type Scaling, type Sheet } from '../documents/printLayout';
import { parsePageRange, printPdfBytes, sheetsPdf } from '../documents/printPdf';
import { desktop, type PrinterList } from '../desktop/host';
import { printPdfAsImages } from '../desktop/printImages';
import { settings, useSettings } from '../settings/settings';
import { PrintPreview } from './PrintPreview';

interface Props {
  /** Page sizes in points, as shown. */
  pages: readonly { width: number; height: number }[];
  currentPage: number;
  /** The part of the current page on screen. */
  view: Rect | null;
  /** The box dragged out with Select window. */
  selection: { pageIndex: number; rect: Rect } | null;
  onSelectWindow: () => void;
  /** Out of the way while the box is dragged. */
  hidden?: boolean;
  /** The file to print from: with the markups written in, or as it is for the document alone. */
  source: (content: PrintSetup['content'], dimFiltered: boolean) => Promise<Uint8Array | ArrayBuffer>;
  thinLines: boolean;
  /** The Markups list is filtered (so filtered-out markups can print dimmed). */
  filtering?: boolean;
  onClose: () => void;
}

type Which = 'all' | 'current' | 'view' | 'window' | 'range';

const ROTATIONS = ['auto', 0, 90, 180, 270] as const;

/**
 * File › Print: what goes on which paper, with a preview of each sheet. On the desktop the printer
 * is chosen here; in a browser its print dialog opens next, for the printer and copies.
 */
export function PrintDialog({ pages, currentPage, view, selection, onSelectWindow, hidden = false, source, thinLines, filtering = false, onClose }: Props) {
  const [setup, setSetup] = useState<PrintSetup>(DEFAULT_SETUP);
  const [which, setWhich] = useState<Which>('all');
  const [range, setRange] = useState(`${currentPage + 1}`);
  const [dimFiltered, setDimFiltered] = useState(true);
  const [shown, setShown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preset, setPreset] = useState('');
  /** The name being typed for a new preset, or null. */
  const [naming, setNaming] = useState<string | null>(null);
  const { printPresets: presets } = useSettings();
  const set = (patch: Partial<PrintSetup>) => {
    setPreset('');
    setSetup((s) => ({ ...s, ...patch }));
  };
  const applyPreset = (name: string) => {
    const found = presets.find((p) => p.name === name);
    setPreset(found ? name : '');
    if (found) setSetup({ ...DEFAULT_SETUP, ...found.setup });
  };
  const savePreset = () => {
    const name = naming?.trim();
    if (!name) return;
    settings.set({ printPresets: [...presets.filter((p) => p.name !== name), { name, setup }] });
    setPreset(name);
    setNaming(null);
  };
  useEffect(() => {
    if (selection) setWhich('window');
  }, [selection]);

  // Hiding for Select window must not leave the keys with the button just pressed (Esc would close
  // Print instead of ending the pick); back again, the focus returns to it.
  const form = useRef<HTMLFormElement>(null);
  const hiddenFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (hidden && focused instanceof HTMLElement && form.current?.contains(focused)) {
      hiddenFocus.current = focused;
      focused.blur();
    } else if (!hidden && hiddenFocus.current) {
      if (hiddenFocus.current.isConnected) hiddenFocus.current.focus();
      hiddenFocus.current = null;
    }
  }, [hidden]);

  // A browser cannot list printers; the desktop app can.
  const host = desktop();
  const direct = host?.printMode === 'images';
  const [printers, setPrinters] = useState<PrinterList | null>(null);
  useEffect(() => {
    if (!direct) return;
    desktop()
      ?.listPrinters()
      .then(setPrinters)
      // Without a list the system's print dialog does the choosing, as in a browser.
      .catch(() => setPrinters(null));
  }, [direct]);
  const names = printers?.printers.map((p) => p.name) ?? [];
  // A preset's printer may be gone.
  const printer = [setup.printer, printers?.defaultName ?? ''].find((n) => names.includes(n)) ?? names[0];

  const pageCount = pages.length;
  const chosen = useMemo(
    () => (which === 'all' ? parsePageRange('', pageCount) : which === 'range' ? parsePageRange(range, pageCount) : [currentPage]),
    [which, range, currentPage, pageCount],
  );
  // The part of a page to print, for the choices that take one.
  const part = which === 'view' ? view && { page: currentPage, rect: view } : which === 'window' ? selection && { page: selection.pageIndex, rect: selection.rect } : undefined;
  const partKey = JSON.stringify(part ?? null);
  const sheets = useMemo(() => {
    const cut = JSON.parse(partKey) as PrintSource | null;
    const whole = (page: number): PrintSource => ({ page, rect: { x: 0, y: 0, w: pages[page]!.width, h: pages[page]!.height } });
    const sources = which === 'view' || which === 'window' ? (cut ? [cut] : []) : (chosen ?? []).map(whole);
    return layoutSheets(sources, setup);
  }, [which, partKey, chosen, pages, setup]);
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
    <div className="modal-backdrop" style={hidden ? { display: 'none' } : undefined} onMouseDown={onClose}>
      <form
        ref={form}
        className="modal print-dialog"
        role="dialog"
        aria-label={msg('Print')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // Hidden, its keys are the page's: Esc ends Select window and brings it back.
          if (hidden) return;
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!sheets.length || !chosen || busy) return;
          setBusy(true);
          setError(null);
          render(sheets)
            .then(async (bytes) => {
              // Print the vector PDF directly to the chosen printer; fall back to rasterized pages if native vector printing fails.
              if (host && printer) {
                const job = { deviceName: printer, copies: setup.copies, greyscale: setup.greyscale, ...(setup.duplex ? { duplex: setup.duplex } : {}) };
                const first = sheets[0];
                if (first) {
                  try {
                    await host.printPdf(bytes, { ...job, width: first.width, height: first.height });
                  } catch {
                    await printPdfAsImages(bytes, host, job);
                  }
                } else {
                  await printPdfAsImages(bytes, host, job);
                }
              } else {
                printPdfBytes(bytes);
              }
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
              <legend>{msg('Preset')}</legend>
              <div className="row">
                <select value={preset} aria-label={msg('Preset')} onChange={(e) => applyPreset(e.target.value)}>
                  <option value="">{msg('Custom')}</option>
                  {presets.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {preset && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      settings.set({ printPresets: presets.filter((p) => p.name !== preset) });
                      setPreset('');
                    }}
                  >
                    {msg('Delete preset')}
                  </button>
                )}
              </div>
              {naming === null ? (
                <div className="row">
                  <button type="button" className="btn small" onClick={() => setNaming(preset)}>
                    {msg('Save as preset…')}
                  </button>
                </div>
              ) : (
                <div className="row">
                  <input
                    type="text"
                    autoFocus
                    value={naming}
                    aria-label={msg('Preset name')}
                    placeholder={msg('Preset name')}
                    onChange={(e) => setNaming(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      // Enter names the preset; it must not print.
                      e.preventDefault();
                      savePreset();
                    }}
                  />
                  <button type="button" className="btn small" disabled={!naming.trim()} onClick={savePreset}>
                    {msg('Save')}
                  </button>
                </div>
              )}
            </fieldset>

            {printer && (
              <fieldset>
                <legend>{msg('Printer')}</legend>
                <div className="row">
                  <select value={printer} aria-label={msg('Printer')} onChange={(e) => set({ printer: e.target.value })}>
                    {printers!.printers.map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.displayName}
                      </option>
                    ))}
                  </select>
                  {printers!.properties && (
                    <button type="button" className="btn small" onClick={() => void host!.printerProperties(printer).catch((err) => setError(err instanceof Error ? err.message : String(err)))}>
                      {msg('Properties…')}
                    </button>
                  )}
                </div>
                <label className="row">
                  {msg('Copies')}
                  <input type="number" min={1} max={999} step={1} required value={setup.copies || ''} onChange={(e) => set({ copies: Number(e.target.value) })} />
                </label>
                <label className="row">
                  {msg('Two-sided')}
                  <select value={setup.duplex} onChange={(e) => set({ duplex: e.target.value as PrintSetup['duplex'] })}>
                    <option value="">{msg('Printer setting')}</option>
                    <option value="one-sided">{msg('Off')}</option>
                    <option value="long-edge">{msg('Flip on long edge')}</option>
                    <option value="short-edge">{msg('Flip on short edge')}</option>
                  </select>
                </label>
              </fieldset>
            )}

            <fieldset>
              <legend>{msg('Pages')}</legend>
              {radio('all', msg('All {pageCount} pages', { pageCount }))}
              {radio('current', msg('Current page ({page})', { page: currentPage + 1 }))}
              {radio('view', msg('Current view'))}
              <div className="row">
                {radio('window', msg('Selected window'))}
                <button type="button" className="btn small" onClick={onSelectWindow}>
                  {msg('Select window')}
                </button>
              </div>
              {which === 'window' && !selection && <p className="print-hint">{msg('Choose Select window, then drag a box on the page.')}</p>}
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
        {!printer && <p className="print-hint">{msg('Choose the printer and number of copies in the print dialog that opens next.')}</p>}
        {error && <p className="print-error">{error}</p>}
        <div className="actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={!sheets.length || !chosen || busy}>
            {busy ? msg('Preparing…') : printer ? msg('Print') : msg('Print…')}
          </button>
        </div>
      </form>
    </div>
  );
}

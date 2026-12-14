import { msg } from '@nb/i18n';
import { checkQuantityLinks, quantityTotal, type QuantityLinkDef, type QuantityRecord } from '@nb/markup/quantityLink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { recallHandle, rememberHandle } from '../storage/diskHandles';
import { localExcel } from '../sheetsync/targets';
<<<<<<< HEAD
import type { LinkOutcome, LinkPlan } from './apply';
import type { DocIdentity } from './workbookStore';
=======
import { findStoredLinksIn, planLinks, sha256Hex, type LinkOutcome } from './apply';
import type { DocIdentity, MatchedBy } from './workbookStore';
>>>>>>> outclass/guesses

/**
 * Quantity Link for one document: its links (cells of a workbook, each with a filter and a total)
 * and the workbook they write to. The links are kept in the workbook itself (workbookStore.ts), so
 * they travel with it, and read back from it when it is linked or the document is opened; this
 * browser's storage keeps a copy, and the workbook. The workbook is the desktop app's ID for it, or in a browser the file handle (kept
 * in IndexedDB where the File System Access API exists) or, without that API, a copy held for the
 * session that is downloaded with the cells updated.
 *
 * While a workbook can be written (the desktop app, or a browser handle), the cells are updated by
 * themselves when the totals change: one update at a time, and changes made during one are written
 * together by the next.
 */

export type LinkedWorkbook = { kind: 'desktop'; id: string; name: string } | { kind: 'browser'; name: string };

export interface SavedQuantityLinks {
  workbook: LinkedWorkbook | null;
  links: QuantityLinkDef[];
}

export type QuantityLinkStatus = { kind: 'idle' } | { kind: 'updating' } | { kind: 'updated'; at: number; how: 'file' | 'live' | 'download' } | { kind: 'error'; message: string };

const STORE = 'nb.quantitylink.v1';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function loadAll(): Record<string, unknown> {
  try {
    const all = JSON.parse(localStorage.getItem(STORE) ?? '{}') as unknown;
    return all && typeof all === 'object' ? (all as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A document's saved links and workbook, checked: storage is outside data. */
export function loadSaved(docKey: string): SavedQuantityLinks {
  const raw = loadAll()[docKey] as { workbook?: unknown; links?: unknown } | undefined;
  const w = (raw?.workbook ?? null) as { kind?: unknown; id?: unknown; name?: unknown } | null;
  const name = typeof w?.name === 'string' ? w.name.slice(0, 300) : '';
  const workbook: LinkedWorkbook | null = w?.kind === 'desktop' && typeof w.id === 'string' && name ? { kind: 'desktop', id: w.id, name } : w?.kind === 'browser' && name ? { kind: 'browser', name } : null;
  return { workbook, links: checkQuantityLinks(raw?.links) };
}

function store(docKey: string, saved: SavedQuantityLinks) {
  try {
    const all = loadAll();
    if (saved.links.length || saved.workbook) all[docKey] = saved;
    else delete all[docKey];
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch {
    // Not kept past a reload; the links can be made again.
  }
}

type Writable = { write(data: Blob): Promise<void>; close(): Promise<void> };
type Handle = FileSystemFileHandle & {
  createWritable(): Promise<Writable>;
  queryPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
};
type Picker = (o: { types: { description: string; accept: Record<string, string[]> }[]; multiple: false }) => Promise<FileSystemFileHandle[]>;

/** Reading and writing workbooks (apply.ts and the xlsx code under it), loaded when a workbook is first used. */
const apply = () => import('./apply');

/** A browser workbook for the session: its handle where the API exists, else the bytes last chosen or written. */
const session = new Map<string, { handle?: Handle; bytes?: Uint8Array }>();
const handleKey = (docKey: string) => `quantity-link:${docKey}`;

export interface QuantityLinkHost {
  /** Asks for a file (an `<input type=file>`); null when cancelled. */
  pickFile(accept: string): Promise<File | null>;
  /** Saves bytes as a download. */
  download(name: string, blob: Blob): void;
}

/** The saved links with those the workbook keeps for the document in their place, when it keeps some: the workbook is shared, this computer's copy is not. */
<<<<<<< HEAD
async function withStored(bytes: Uint8Array, base: SavedQuantityLinks, doc: DocIdentity): Promise<SavedQuantityLinks> {
  const stored = await (await apply()).storedLinksIn(bytes, doc).catch(() => null);
  return stored && JSON.stringify(stored) !== JSON.stringify(base.links) ? { ...base, links: stored } : base;
=======
async function withStored(bytes: Uint8Array, base: SavedQuantityLinks, doc: DocIdentity, found: (by: MatchedBy | null) => void): Promise<SavedQuantityLinks> {
  const stored = await findStoredLinksIn(bytes, doc).catch(() => null);
  found(stored?.by ?? null);
  return stored && JSON.stringify(stored.links) !== JSON.stringify(base.links) ? { ...base, links: stored.links } : base;
>>>>>>> outclass/guesses
}

/** A key of every link's total, so an unchanged set of totals is not written again. */
function totalsKey(links: readonly QuantityLinkDef[], records: readonly QuantityRecord[]): string {
  return JSON.stringify(links.map((l) => [l.id, l.target, quantityTotal(records, l.filter, l.total)]));
}

/**
 * `getRecords` gives the document's markups as records; it is called again when anything in
 * `version` changes, and only while it is needed (`open`, or links and a workbook to keep up to date).
 */
export function useQuantityLinks(docKey: string | null, docId: string | null, pdfId: string | null, open: boolean, getRecords: () => QuantityRecord[], version: readonly unknown[], host: QuantityLinkHost) {
  const [saved, setSaved] = useState<SavedQuantityLinks>(() => (docKey ? loadSaved(docKey) : { workbook: null, links: [] }));
  const needed = open || (saved.links.length > 0 && !!saved.workbook);
  // `version` holds what the records depend on; its length never changes.
  const records = useMemo(() => (needed ? getRecords() : []), [needed, ...version]);
  const [status, setStatus] = useState<QuantityLinkStatus>({ kind: 'idle' });
  const [outcomes, setOutcomes] = useState<Map<string, LinkOutcome>>(new Map());
  // A browser workbook this session can write (a handle), or only download (bytes).
  const [browserMode, setBrowserMode] = useState<'handle' | 'bytes' | null>(null);
  const written = useRef<string | null>(null);
  const running = useRef<Promise<void>>(Promise.resolve());
  // An update waiting behind the running one: further changes join it rather than queue more.
  const queued = useRef(false);
  const doc: DocIdentity | null = docKey && docId ? { id: docId, name: docKey, ...(pdfId ? { pdfId } : {}) } : null;
  // The workbook's links were found only by this document's file name: shown, so a wrong match is noticed.
  const [matchedByName, setMatchedByName] = useState(false);
  const found = useCallback((by: MatchedBy | null) => setMatchedByName(by === 'name'), []);
  const latest = useRef({ saved, records, doc });
  latest.current = { saved, records, doc };

  // Nothing is written until the links the workbook keeps have been read, so this computer's copy never writes over them.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const next = docKey ? loadSaved(docKey) : { workbook: null, links: [] };
    setSaved(next);
    setStatus({ kind: 'idle' });
    setOutcomes(new Map());
    written.current = null;
    setReady(false);
    setMatchedByName(false);
    const s = docKey ? session.get(docKey) : undefined;
    const take = async (bytes: Uint8Array) => {
      const d = docKey && docId ? { id: docId, name: docKey, ...(pdfId ? { pdfId } : {}) } : null;
      const got = d ? await withStored(bytes, next, d, found) : next;
      if (got !== next && docKey) {
        store(docKey, got);
        setSaved(got);
      }
    };
    setBrowserMode(s?.handle ? 'handle' : s?.bytes ? 'bytes' : null);
    if (docKey && next.workbook?.kind === 'browser' && !s) {
      // A handle kept from an earlier visit: written to again once the browser allows it.
      let live = true;
      void recallHandle(handleKey(docKey)).then(async (h) => {
        if (!live || !h || !('createWritable' in h)) return;
        session.set(docKey, { handle: h as Handle });
        setBrowserMode('handle');
        // Read only when the browser still allows it without asking.
        const read = await (h as Handle).queryPermission?.({ mode: 'readwrite' }).catch(() => 'prompt');
        if (live && (read ?? 'granted') === 'granted') await take(new Uint8Array(await (await h.getFile()).arrayBuffer())).catch(() => undefined);
      }).finally(() => live && setReady(true));
      return () => {
        live = false;
      };
    }
    if (docKey && next.workbook?.kind === 'desktop') {
      const excel = localExcel();
      const id = next.workbook.id;
      let live = true;
      void Promise.resolve(excel?.readSource?.(id))
        .then((bytes) => (live && bytes ? take(bytes) : undefined))
        .catch(() => undefined)
        .finally(() => live && setReady(true));
      return () => {
        live = false;
      };
    }
    if (docKey && next.workbook?.kind === 'browser' && s) {
      // This session's workbook, read again: the PDF's /ID can arrive after the workbook was chosen.
      let live = true;
      void (s.handle ? s.handle.getFile().then(async (f) => new Uint8Array(await f.arrayBuffer())) : Promise.resolve(s.bytes))
        .then((bytes) => (live && bytes ? take(bytes) : undefined))
        .catch(() => undefined)
        .finally(() => live && setReady(true));
      return () => {
        live = false;
      };
    }
    setReady(true);
  }, [docKey, docId, pdfId]);

  const change = useCallback(
    (next: SavedQuantityLinks) => {
      if (!docKey) return;
      store(docKey, next);
      setSaved(next);
      written.current = null;
    },
    [docKey],
  );

  /** Writes every link's total into the workbook now. `ask`: a click, so the browser may be asked for permission to write. */
  const update = useCallback(
    (ask = false): Promise<void> => {
      if (queued.current && !ask) return running.current;
      queued.current = true;
      running.current = running.current.then(async () => {
        queued.current = false;
        const { saved: cur, records: recs, doc: d } = latest.current;
        if (!docKey || !cur.workbook) return;
        const keep = d ?? undefined;
        const key = totalsKey(cur.links, recs);
        setStatus({ kind: 'updating' });
        try {
          if (cur.workbook.kind === 'desktop') {
            const excel = localExcel();
            if (!excel?.readSource || !excel.setCells || !excel.replace) throw new Error(msg('This workbook is linked in the redcolumn desktop app. Open this document there to update it.'));
            let how: 'file' | 'live' | null = null;
            let plan: LinkPlan | null = null;
            // The file can change between the read and the write (Excel saving it): read again then.
            for (let attempt = 0; attempt < 3 && !how; attempt++) {
              const bytes = await excel.readSource(cur.workbook.id);
              const base = await (await apply()).sha256Hex(bytes);
              plan = await (await apply()).planLinks(bytes, cur.links, recs, keep);
              if (!plan.cells.length) break;
              if ((await excel.setCells(cur.workbook.id, plan.cells)) === 'live') how = 'live';
              else {
                const answer = await excel.replace(cur.workbook.id, plan.bytes, base);
                if (answer === 'file') how = 'file';
                else if (answer === 'open' && (await excel.setCells(cur.workbook.id, plan.cells)) === 'live') how = 'live';
              }
            }
            if (plan) setOutcomes(plan.outcomes);
            if (plan?.cells.length && !how) throw new Error(msg('{name} kept changing while it was being updated. Try again.', { name: cur.workbook.name }));
            setStatus({ kind: 'updated', at: Date.now(), how: how ?? 'file' });
          } else {
            const s = session.get(docKey);
            if (s?.handle) {
              const h = s.handle;
              const allowed = (await h.queryPermission?.({ mode: 'readwrite' })) ?? 'granted';
              if (allowed !== 'granted' && !(ask && (await h.requestPermission?.({ mode: 'readwrite' })) === 'granted')) {
                setStatus({ kind: 'error', message: msg('Click Update Now to let this browser write to {name}.', { name: cur.workbook.name }) });
                return;
              }
              const plan = await (await apply()).planLinks(new Uint8Array(await (await h.getFile()).arrayBuffer()), cur.links, recs, keep);
              setOutcomes(plan.outcomes);
              if (plan.cells.length) {
                const w = await h.createWritable();
                await w.write(new Blob([plan.bytes as BlobPart], { type: XLSX }));
                await w.close();
              }
              setStatus({ kind: 'updated', at: Date.now(), how: 'file' });
            } else if (s?.bytes) {
              // No way to write the file here: the updated workbook is downloaded, and later updates build on it.
              if (!ask) return;
              const plan = await (await apply()).planLinks(s.bytes, cur.links, recs, keep);
              setOutcomes(plan.outcomes);
              session.set(docKey, { bytes: plan.bytes });
              host.download(cur.workbook.name, new Blob([plan.bytes as BlobPart], { type: XLSX }));
              setStatus({ kind: 'updated', at: Date.now(), how: 'download' });
            } else {
              setStatus({ kind: 'error', message: msg('Choose {name} again to update it in this browser.', { name: cur.workbook.name }) });
              return;
            }
          }
          written.current = key;
        } catch (err) {
          setStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
        }
      });
      return running.current;
    },
    [docKey, host],
  );

  /** Links the document to a workbook: the desktop app's Open dialog, the browser's file picker, or a file to update and download. */
  const chooseWorkbook = useCallback(async () => {
    if (!docKey) return;
    const excel = localExcel();
    try {
      if (excel?.pickExisting) {
        const picked = await excel.pickExisting();
        if (!picked) return;
        const next = { ...latest.current.saved, workbook: { kind: 'desktop' as const, id: picked.id, name: picked.name } };
        change(doc ? await withStored(picked.bytes, next, doc, found) : next);
      } else {
        const picker = (window as unknown as { showOpenFilePicker?: Picker }).showOpenFilePicker;
        if (picker) {
          let handles: FileSystemFileHandle[];
          try {
            handles = await picker({ types: [{ description: msg('Excel Workbook'), accept: { [XLSX]: ['.xlsx'] } }], multiple: false });
          } catch {
            return;
          }
          const h = handles[0] as Handle | undefined;
          if (!h) return;
          // Asked now, while the click still counts: updates later write without asking again.
          await h.requestPermission?.({ mode: 'readwrite' });
          session.set(docKey, { handle: h });
          setBrowserMode('handle');
          void rememberHandle(handleKey(docKey), h);
          const next = { ...latest.current.saved, workbook: { kind: 'browser' as const, name: h.name } };
          change(doc ? await withStored(new Uint8Array(await (await h.getFile()).arrayBuffer()), next, doc, found) : next);
        } else {
          const file = await host.pickFile(`.xlsx,${XLSX}`);
          if (!file) return;
          const bytes = new Uint8Array(await file.arrayBuffer());
          session.set(docKey, { bytes });
          setBrowserMode('bytes');
          const next = { ...latest.current.saved, workbook: { kind: 'browser' as const, name: file.name } };
          change(doc ? await withStored(bytes, next, doc, found) : next);
        }
      }
      setStatus({ kind: 'idle' });
    } catch (err) {
      setStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }, [docKey, docId, pdfId, change, host, found]);

  const setLinks = useCallback((links: QuantityLinkDef[]) => change({ ...latest.current.saved, links }), [change]);
  const unlinkWorkbook = useCallback(() => {
    if (docKey) {
      session.delete(docKey);
      void rememberHandle(handleKey(docKey), null);
    }
    setBrowserMode(null);
    change({ ...latest.current.saved, workbook: null });
  }, [docKey, change]);

  // The cells follow the markups: when a total changes, the workbook is written, where it can be.
  // With no links left, the workbook is still written once, so its kept definitions are emptied too.
  const autoKey = saved.workbook ? totalsKey(saved.links, records) : null;
  const canWrite = saved.workbook?.kind === 'desktop' ? !!localExcel()?.setCells : browserMode === 'handle';
  useEffect(() => {
    if (ready && autoKey && canWrite && autoKey !== written.current) void update(false);
  }, [ready, autoKey, canWrite, update]);

  return { saved, records, status, outcomes, matchedByName, canWrite, downloadOnly: saved.workbook?.kind === 'browser' && browserMode === 'bytes', setLinks, chooseWorkbook, unlinkWorkbook, update };
}

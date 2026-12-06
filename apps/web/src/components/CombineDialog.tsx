import { msg } from '@nb/i18n';
import { useEffect, useRef, useState } from 'react';
import { CAD_ACCEPT } from '../cad/files';
import { desktop } from '../desktop/host';
import {
  buildStaplerJobs,
  ensurePdfName,
  filterFolderFiles,
  sortStaplerSources,
  type StaplerJob,
  type StaplerOutputFolder,
  type StaplerOutputMode,
  type StaplerSort,
  type StaplerSource,
} from '../documents/stapler';
import { ReorderButtons, ReorderList, useReorderList } from './ReorderList';

/** A document to combine: an open tab, a browser File, or a desktop PathAllowlist token. */
export type CombineSource = StaplerSource;

interface Props {
  /** Documents open in tabs, listed first when no initial sources were provided. */
  open: { id: string; name: string }[];
  /** Pre-populated sources (e.g. from Windows Explorer right-click or Stapler multi-file Add). */
  initialSources?: StaplerSource[];
  /** Additional sources arriving while the wizard is already open. */
  appendedSources?: { seq: number; sources: StaplerSource[] } | null;
  /** True when opened from the Stapler Configuration window to add a combined job. */
  forQueue?: boolean;
  /** Runs the created job(s) immediately. */
  onCreate: (jobs: StaplerJob[]) => void;
  /** Sends the created job(s) to the Stapler Configuration window. */
  onQueue: (jobs: StaplerJob[]) => void;
  onCancel: () => void;
}

const ACCEPT = `application/pdf,.pdf,image/png,image/jpeg,image/gif,image/bmp,image/webp,${CAD_ACCEPT}`;

/** File → Combine (and Explorer "Combine Files in redcolumn"): joins or converts files into PDF(s). */
export function CombineDialog({ open, initialSources, appendedSources, forQueue, onCreate, onQueue, onCancel }: Props) {
  const host = desktop()?.stapler ?? null;
  const [name, setName] = useState('Combined.pdf');
  const [outputMode, setOutputMode] = useState<StaplerOutputMode>('single');
  const [includeSubfolders, setIncludeSubfolders] = useState(false);
  const [folderMode, setFolderMode] = useState<'source' | 'custom'>('source');
  const [customDir, setCustomDir] = useState<{ token: string; name: string } | null>(null);
  const [sortValue, setSortValue] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);

  const files = useReorderList<StaplerSource>(() =>
    initialSources?.length ? [...initialSources] : open.map((o) => ({ kind: 'open', id: o.id, name: o.name })),
  );

  const lastSeq = useRef(0);
  useEffect(() => {
    if (appendedSources && appendedSources.seq !== lastSeq.current && appendedSources.sources.length) {
      lastSeq.current = appendedSources.seq;
      files.add(appendedSources.sources);
    }
  }, [appendedSources]);

  const hasTokenSource = files.items.some((s) => s.kind === 'token' && s.hasSourceDir !== false);
  const outputFolder: StaplerOutputFolder = !host
    ? { kind: 'tabs' }
    : folderMode === 'custom' && customDir
      ? { kind: 'dir', token: customDir.token, name: customDir.name }
      : hasTokenSource
        ? { kind: 'source' }
        : { kind: 'tabs' };

  const valid =
    files.items.length >= 1 &&
    (outputMode === 'per-document' || name.trim() !== '') &&
    (!host || folderMode !== 'custom' || customDir !== null);

  const buildJobs = (): StaplerJob[] =>
    buildStaplerJobs({
      sources: files.items,
      mode: outputMode,
      singleName: ensurePdfName(name, 'Combined.pdf'),
      outputFolder,
      nextId: () => `stapler-${Date.now()}-${++nextId.current}`,
    });

  const handleAddFiles = async () => {
    if (host) {
      const picked = await host.pickFiles();
      if (picked?.length) {
        files.add(picked.map((f) => ({ kind: 'token', token: f.token, name: f.name, mtimeMs: f.mtimeMs, size: f.size, hasSourceDir: true })));
      }
      return;
    }
    input.current?.click();
  };

  const handleAddFolder = async () => {
    if (host) {
      const picked = await host.pickFolder(includeSubfolders);
      if (picked?.length) {
        files.add(picked.map((f) => ({ kind: 'token', token: f.token, name: f.name, mtimeMs: f.mtimeMs, size: f.size, hasSourceDir: true })));
      }
      return;
    }
    // Web fallback: create a transient directory input so the dialog keeps a single <input type="file">.
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.multiple = true;
    (picker as HTMLInputElement & { webkitdirectory?: boolean }).webkitdirectory = true;
    picker.onchange = () => {
      const raw = [...(picker.files ?? [])].map((file) => ({
        file,
        name: file.name,
        relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath,
      }));
      const filtered = filterFolderFiles(raw, includeSubfolders);
      if (filtered.length) {
        files.add(filtered.map(({ file }) => ({ kind: 'disk', file, name: file.name, mtimeMs: file.lastModified, size: file.size })));
      }
    };
    picker.click();
  };

  const handlePickOutputDir = async () => {
    if (!host) return;
    const picked = await host.pickOutputDir();
    if (picked) {
      setCustomDir(picked);
      setFolderMode('custom');
    }
  };

  const submitPrimary = () => {
    if (!valid) return;
    const jobs = buildJobs();
    if (!jobs.length) return;
    if (forQueue) onQueue(jobs);
    else onCreate(jobs);
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <form
        className="modal combine-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submitPrimary();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
        }}
      >
        <h3>{forQueue ? msg('Stapler Wizard') : msg('Combine')}</h3>
        <p>{msg('Pages are joined in this order into a new PDF. The originals are not changed.')}</p>
        <ReorderList
          state={files}
          label={msg('Documents to combine')}
          empty={msg('Add PDFs, pictures, or drawings to combine.')}
          nameOf={(source) => source.name}
          noteOf={(source) => (source.kind === 'open' ? msg('open') : msg('from disk'))}
        />
        <div className="row combine-toolbar">
          <button type="button" className="btn" onClick={() => void handleAddFiles()}>
            {msg('Add Files…')}
          </button>
          <button type="button" className="btn" onClick={() => void handleAddFolder()}>
            {msg('Add Folder…')}
          </button>
          <select
            className="combine-sort"
            aria-label={msg('Sort files')}
            value={sortValue}
            onChange={(e) => {
              const order = e.target.value as StaplerSort | '';
              if (order) files.sort((items) => sortStaplerSources(items, order));
              setSortValue('');
            }}
          >
            <option value="">{msg('Sort…')}</option>
            <option value="name-asc">{msg('Name (A–Z)')}</option>
            <option value="name-desc">{msg('Name (Z–A)')}</option>
            <option value="type-asc">{msg('File type')}</option>
            <option value="mtime-desc">{msg('Date modified (newest)')}</option>
            <option value="mtime-asc">{msg('Date modified (oldest)')}</option>
          </select>
          <ReorderButtons state={files} />
        </div>
        <label className="check combine-subfolders">
          <input type="checkbox" checked={includeSubfolders} onChange={(e) => setIncludeSubfolders(e.target.checked)} />
          <span>{msg('Include subfolders when adding a folder')}</span>
        </label>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={ACCEPT}
          onChange={(e) => {
            const chosen = [...(e.target.files ?? [])];
            e.target.value = '';
            if (chosen.length) {
              files.add(chosen.map((file) => ({ kind: 'disk', file, name: file.name, mtimeMs: file.lastModified, size: file.size })));
            }
          }}
        />
        <fieldset className="combine-group">
          <legend>{msg('Output')}</legend>
          <label className="combine-radio">
            <input type="radio" name="combine-output-mode" checked={outputMode === 'single'} onChange={() => setOutputMode('single')} />
            <span>{msg('One Output File')}</span>
          </label>
          <div className="form-grid">
            <label htmlFor="combine-name">{msg('File name')}</label>
            <input
              id="combine-name"
              value={name}
              disabled={outputMode !== 'single'}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={outputMode === 'single' && !name.trim()}
            />
          </div>
          <label className="combine-radio">
            <input type="radio" name="combine-output-mode" checked={outputMode === 'per-document'} onChange={() => setOutputMode('per-document')} />
            <span>{msg('One Output File Per Document')}</span>
          </label>
        </fieldset>
        {host && (
          <fieldset className="combine-group">
            <legend>{msg('Output folder')}</legend>
            <label className="combine-radio">
              <input
                type="radio"
                name="combine-output-folder"
                checked={folderMode === 'source'}
                onChange={() => setFolderMode('source')}
              />
              <span>{msg('Use source file folder')}</span>
            </label>
            <div className="combine-folder-row">
              <label className="combine-radio">
                <input
                  type="radio"
                  name="combine-output-folder"
                  checked={folderMode === 'custom'}
                  onChange={() => setFolderMode('custom')}
                />
                <span>{msg('Pick Custom Folder')}</span>
              </label>
              <button type="button" className="btn" onClick={() => void handlePickOutputDir()}>
                {msg('Browse…')}
              </button>
              {customDir && <span className="combine-folder-name" title={customDir.name}>{customDir.name}</span>}
            </div>
          </fieldset>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>
            {msg('Cancel')}
          </button>
          {!forQueue && (
            <button
              type="button"
              className="btn"
              disabled={!valid}
              onClick={() => {
                if (valid) onQueue(buildJobs());
              }}
            >
              {msg('Stapler Queue…')}
            </button>
          )}
          <button type="submit" className="btn primary" disabled={!valid}>
            {forQueue ? msg('OK') : msg('Create File')}
          </button>
        </div>
      </form>
    </div>
  );
}

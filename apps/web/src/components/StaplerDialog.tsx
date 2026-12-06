import { msg } from '@nb/i18n';
import { useRef, useState } from 'react';
import { CAD_ACCEPT } from '../cad/files';
import { desktop } from '../desktop/host';
import { buildStaplerJobs, type StaplerJob, type StaplerSource } from '../documents/stapler';

interface Props {
  jobs: StaplerJob[];
  onJobsChange: (updater: (prev: StaplerJob[]) => StaplerJob[]) => void;
  /** Selecting multiple files in "Add File…" opens the Stapler Wizard to combine them into a job. */
  onOpenWizardForFiles: (sources: StaplerSource[]) => void;
  /** Opens the Stapler Wizard to queue an additional job. */
  onOpenWizard: () => void;
  onStaple: (jobs: StaplerJob[]) => void;
  onCancel: () => void;
}

const ACCEPT = `application/pdf,.pdf,image/png,image/jpeg,image/gif,image/bmp,image/webp,${CAD_ACCEPT}`;

type Selection = { jobId: string; sourceIndex: number | null } | null;

/** Stapler Configuration window: view/edit queued jobs, add files or combined jobs, and click Staple. */
export function StaplerDialog({ jobs, onJobsChange, onOpenWizardForFiles, onOpenWizard, onStaple, onCancel }: Props) {
  const host = desktop()?.stapler ?? null;
  const [selection, setSelection] = useState<Selection>(() => (jobs[0] ? { jobId: jobs[0].id, sourceIndex: null } : null));
  const input = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);

  const selectedJob = selection ? jobs.find((j) => j.id === selection.jobId) ?? null : null;

  const appendAddedSources = (added: StaplerSource[]) => {
    if (!added.length) return;
    if (added.length > 1) {
      // Matches Revu: picking multiple files opens the Stapler Wizard to combine them into one job.
      onOpenWizardForFiles(added);
      return;
    }
    const single = added[0]!;
    onJobsChange((prev) => [
      ...prev,
      ...buildStaplerJobs({
        sources: [single],
        mode: 'per-document',
        singleName: 'Combined.pdf',
        outputFolder: host && single.kind === 'token' ? { kind: 'source' } : { kind: 'tabs' },
        nextId: () => `stapler-${Date.now()}-${++nextId.current}`,
        existingNames: prev.map((j) => j.outputName),
      }),
    ]);
  };

  const handleAddFile = async () => {
    if (host) {
      const picked = await host.pickFiles();
      if (picked?.length) {
        appendAddedSources(picked.map((f) => ({ kind: 'token', token: f.token, name: f.name, mtimeMs: f.mtimeMs, size: f.size, hasSourceDir: true })));
      }
      return;
    }
    input.current?.click();
  };

  const handleDeleteSelected = () => {
    if (!selection) return;
    onJobsChange((prev) => {
      const out: StaplerJob[] = [];
      for (const job of prev) {
        if (job.id !== selection.jobId) {
          out.push(job);
          continue;
        }
        if (selection.sourceIndex === null) continue;
        const remaining = job.sources.filter((_, idx) => idx !== selection.sourceIndex);
        if (remaining.length) out.push({ ...job, sources: remaining });
      }
      return out;
    });
    setSelection(null);
  };

  const handlePickJobFolder = async () => {
    if (!host || !selectedJob) return;
    const picked = await host.pickOutputDir();
    if (!picked) return;
    onJobsChange((prev) =>
      prev.map((job) => (job.id === selectedJob.id ? { ...job, outputFolder: { kind: 'dir', token: picked.token, name: picked.name } } : job)),
    );
  };

  const folderLabel = (job: StaplerJob): string => {
    if (job.outputFolder.kind === 'dir') return job.outputFolder.name;
    if (job.outputFolder.kind === 'source') return msg('Source folder');
    return msg('Open in tab');
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <form
        className="modal stapler-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (jobs.length) onStaple(jobs);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
        }}
      >
        <h3>{msg('Stapler')}</h3>
        <p>{msg('Convert or combine queued source files into PDFs and open them in redcolumn.')}</p>
        <div className="stapler-jobs" role="listbox" aria-label={msg('Stapler jobs')}>
          {jobs.length === 0 && <div className="empty">{msg('Add files to create PDF conversion or combine jobs.')}</div>}
          {jobs.map((job) => {
            const jobSelected = selection?.jobId === job.id && selection.sourceIndex === null;
            return (
              <div key={job.id} className={jobSelected ? 'stapler-job picked' : 'stapler-job'}>
                <div
                  className="stapler-job-head"
                  role="option"
                  aria-selected={jobSelected}
                  onClick={() => setSelection({ jobId: job.id, sourceIndex: null })}
                >
                  <span className="name" title={job.outputName}>{job.outputName}</span>
                  <span className="where">{folderLabel(job)}</span>
                </div>
                <ul className="stapler-sources">
                  {job.sources.map((src, idx) => {
                    const srcSelected = selection?.jobId === job.id && selection.sourceIndex === idx;
                    return (
                      <li
                        key={`${job.id}-${idx}-${src.name}`}
                        role="option"
                        aria-selected={srcSelected}
                        className={srcSelected ? 'picked' : undefined}
                        title={src.name}
                        onClick={() => setSelection({ jobId: job.id, sourceIndex: idx })}
                      >
                        <span className="name">{src.name}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
        <div className="row combine-toolbar">
          <button type="button" className="btn" onClick={() => void handleAddFile()}>
            {msg('Add File…')}
          </button>
          <button type="button" className="btn" onClick={onOpenWizard}>
            {msg('Combine Wizard…')}
          </button>
          <button type="button" className="btn" disabled={!selectedJob} onClick={handleDeleteSelected}>
            {msg('Delete File')}
          </button>
          {host && (
            <button type="button" className="btn" disabled={!selectedJob} onClick={() => void handlePickJobFolder()}>
              {msg('Output Folder…')}
            </button>
          )}
        </div>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={ACCEPT}
          onChange={(e) => {
            const chosen = [...(e.target.files ?? [])];
            e.target.value = '';
            appendAddedSources(chosen.map((file) => ({ kind: 'disk', file, name: file.name, mtimeMs: file.lastModified, size: file.size })));
          }}
        />
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={jobs.length === 0}>
            {msg('Staple')}
          </button>
        </div>
      </form>
    </div>
  );
}

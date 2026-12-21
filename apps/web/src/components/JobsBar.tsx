import { msg } from '@nb/i18n';
import { cancelAllJobs, formatEta, useJobs } from '../jobs/jobs';

/** Long-running jobs (OCR, compare, bulk commands, …): progress, time left, jobs waiting their turn, and Cancel. */
export function JobsBar() {
  const jobs = useJobs().filter((j) => j.shown);
  if (!jobs.length) return null;
  const cancellable = jobs.filter((j) => j.cancel).length;
  return (
    <div className="jobs-bar" role="status" aria-label={msg('Jobs')}>
      {jobs.map((j) => (
        <div key={j.id} className={`job ${j.state}`} data-state={j.state}>
          <div className="job-head">
            <b className="job-label">{j.label}</b>
            {j.cancel && (
              <button className="btn small flat" aria-label={msg('Cancel {label}', { label: j.label })} onClick={j.cancel}>
                {msg('Cancel')}
              </button>
            )}
          </div>
          {j.state !== 'queued' && <progress max={j.total || 1} value={j.total ? j.done : undefined} />}
          <span className="job-status">{j.status}</span>
          {j.state === 'running' && j.total > 0 && (
            <span className="job-count">
              {msg('{done} of {total}', { done: j.done, total: j.total })}
              {j.eta !== null && ` · ${formatEta(j.eta)}`}
            </span>
          )}
        </div>
      ))}
      {cancellable > 1 && (
        <button className="btn small flat jobs-cancel-all" onClick={cancelAllJobs}>
          {msg('Cancel all ({count})', { count: cancellable })}
        </button>
      )}
    </div>
  );
}

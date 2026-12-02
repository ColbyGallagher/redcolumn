import { msg } from '@nb/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FetchLike } from './documentsApi';
import { getHistory } from './historyApi';
import { appendOlder, mergeNewest, resumeOlder, type HistoryView } from './historyPages';
import { historyLines } from './historyText';
import type { ReviewDocument } from './ReviewDocument';
import './review.css';

export interface HistoryPanelProps {
  doc: ReviewDocument;
  /** The markup in front of the person, when there is one: its history can be shown alone. */
  markupId: string | null;
  /** Authenticated server fetch (required in desktop mode where the page origin is `app://redcolumn`). */
  fetchImpl?: FetchLike;
}

const time = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

/** What happened to the document and its issues, newest first, as the server lists it for this person. */
export function HistoryPanel({ doc, markupId, fetchImpl }: HistoryPanelProps) {
  const [onlyThis, setOnlyThis] = useState(false);
  const [view, setShown] = useState<HistoryView | null>(null);
  const [older, setOlder] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  /** What is shown, for the answers that arrive later to join to. */
  const shown = useRef<HistoryView | null>(null);
  /** The newest request for the first page: an answer to an earlier one can arrive after a later one's. */
  const latest = useRef(0);
  /** Changes when what is shown starts again, so an older page asked for before is not joined to the new list. */
  const epoch = useRef(0);
  const show = (next: HistoryView | null) => {
    shown.current = next;
    setShown(next);
  };
  const scope = onlyThis && markupId !== null ? markupId : null;
  const { projectId, documentId, statuses } = doc.info;

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Another document or markup is a new list.
    epoch.current++;
    show(null);
    setOlder(false);
    setOlderFailed(false);
    const load = () => {
      const asked = ++latest.current;
      getHistory({ projectId, documentId }, scope, fetchImpl).then(
        (page) => {
          if (!current || asked !== latest.current) return;
          // The newest page goes on top of the older pages already loaded, which stay.
          const merged = mergeNewest(shown.current, page);
          if (merged.restarted) {
            epoch.current++;
            setOlder(false);
          }
          show(merged.view);
          setFailed(false);
        },
        () => current && asked === latest.current && setFailed(true),
      );
    };
    load();
    // What others and this person do reaches the server a moment after it shows here.
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(load, 800);
    };
    const stop = doc.subscribe(later);
    const stopStatus = doc.subscribeStatus(later);
    return () => {
      current = false;
      clearTimeout(timer);
      stop();
      stopStatus();
    };
  }, [doc, projectId, documentId, scope, fetchImpl]);

  // The older page is joined to what is shown. If its cursor no longer opens (the server was restarted),
  // the way on is found again from the newest page, keeping everything shown; only if that fails too is it said.
  const showOlder = () => {
    const now = shown.current;
    if (now === null || now.next === null || older) return;
    const asked = epoch.current;
    const done = (joined: HistoryView) => {
      if (asked !== epoch.current) return;
      show(joined);
      setOlder(false);
      setOlderFailed(false);
    };
    const failedOlder = () => {
      if (asked !== epoch.current) return;
      setOlder(false);
      setOlderFailed(true);
    };
    setOlder(true);
    getHistory({ projectId, documentId }, scope, fetchImpl, now.next).then(
      (page) => asked === epoch.current && shown.current && done(appendOlder(shown.current, page)),
      () => resumeOlder((before) => getHistory({ projectId, documentId }, scope, fetchImpl, before), shown.current ?? now).then(done, failedOlder),
    );
  };

  const next = view?.next ?? null;
  const lines = useMemo(() => (view ? historyLines(view.entries, statuses) : null), [view, statuses]);

  return (
    <section className="history-panel" aria-label={msg('History')}>
      {markupId !== null && (
        <label className="history-scope">
          <input type="checkbox" checked={onlyThis} onChange={(e) => setOnlyThis(e.target.checked)} /> {msg('Only the selected markup')}
        </label>
      )}
      {failed && <p role="alert">{msg('The history could not be loaded.')}</p>}
      {lines === null && !failed && <p>{msg('Loading…')}</p>}
      {lines !== null && lines.length === 0 && <p>{msg('Nothing has happened yet.')}</p>}
      {lines !== null && lines.length > 0 && (
        <ol className="history-list">
          {lines.map((line) => (
            <li key={line.id}>
              <div>{line.text}</div>
              {line.quote && <blockquote>{line.quote}</blockquote>}
              <time dateTime={new Date(line.at).toISOString()}>
                {line.madeAt === null ? time(line.at) : msg('{at}, made offline at {madeAt}', { at: time(line.at), madeAt: time(line.madeAt) })}
              </time>
            </li>
          ))}
        </ol>
      )}
      {next !== null && (
        <p className="history-more">
          <button type="button" className="btn" disabled={older} onClick={showOlder}>
            {older ? msg('Loading…') : msg('Show older')}
          </button>
        </p>
      )}
      {olderFailed && <p role="alert">{msg('Older changes could not be loaded.')}</p>}
    </section>
  );
}

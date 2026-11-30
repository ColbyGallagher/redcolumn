import { msg } from '@nb/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getHistory, type HistoryEntry } from './historyApi';
import { historyLines } from './historyText';
import type { ReviewDocument } from './ReviewDocument';
import './review.css';

export interface HistoryPanelProps {
  doc: ReviewDocument;
  /** The markup in front of the person, when there is one: its history can be shown alone. */
  markupId: string | null;
}

const time = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

/** What happened to the document and its issues, newest first, as the server lists it for this person. */
export function HistoryPanel({ doc, markupId }: HistoryPanelProps) {
  const [onlyThis, setOnlyThis] = useState(false);
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [older, setOlder] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const scope = onlyThis && markupId !== null ? markupId : null;
  const { projectId, documentId, statuses } = doc.info;

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const asked = ++latest.current;
      setOlder(false);
      getHistory({ projectId, documentId }, scope).then(
        (page) => {
          // An answer to an earlier request can arrive after a later one's.
          if (!current || asked !== latest.current) return;
          setEntries(page.entries);
          setNext(page.next);
          setOlderFailed(false);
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
  }, [doc, projectId, documentId, scope]);

  // The older page is joined to what is shown. A reload starts from the newest again.
  const showOlder = () => {
    if (next === null || older) return;
    const asked = ++latest.current;
    setOlder(true);
    getHistory({ projectId, documentId }, scope, undefined, next).then(
      (page) => {
        if (asked !== latest.current) return;
        setEntries((now) => [...(now ?? []), ...page.entries]);
        setNext(page.next);
        setOlder(false);
        setOlderFailed(false);
      },
      () => {
        if (asked !== latest.current) return;
        setOlder(false);
        setOlderFailed(true);
      },
    );
  };

  const lines = useMemo(() => (entries ? historyLines(entries, statuses) : null), [entries, statuses]);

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

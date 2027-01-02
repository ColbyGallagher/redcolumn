import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ServerClientError } from '../connect/client';
import {
  aiCandidates,
  alignmentJobs,
  confirmOp,
  getCarryList,
  groupCarryItems,
  LIKELY_CONFIDENCE,
  mayMarkNotHere,
  needsScaleCheck,
  notHereOp,
  otherSideKeepsPosition,
  placeByHandOps,
  sendPlacementOps,
  unplacedWhy,
  type AiNoPosition,
  type CarryItem,
  type CarryList,
  type CarryPage,
  type UnplacedWhy,
} from './carry';
import { releaseHoldMessage } from './releaseHold';
import { askAiForPositions, findPositions } from './carryRun';
import type { FetchLike, RevisionTarget } from './documentsApi';
import { issueTempLabel } from './issueNumbering';

export interface CarryPanelProps {
  target: RevisionTarget;
  revisionLabel: string;
  /** The signed-in person's `fetch`, asked for when a call is made. */
  getFetch: () => FetchLike;
  /** Opens a revision at a page with a comment selected. */
  onShow: (target: RevisionTarget) => void;
  onClose: () => void;
}

function whyText(why: UnplacedWhy, item: CarryItem): string {
  const reasons: Record<UnplacedWhy, () => string> = {
    not_looked_for: () => msg('Not looked for yet'),
    sheet_match_unconfirmed: () => msg('The sheets of this revision have not been confirmed yet'),
    sheet_not_in_revision: () =>
      msg('No correct position: this revision has no page for sheet {sheet}', { sheet: item.source.sheetNumber ?? '' }),
    no_sheet: () => msg('The page it is on was never matched to a sheet'),
    'content-missing': () => msg('No correct position: what it marked is no longer there'),
    'content-changed': () => msg('No correct position found: the drawing around it has changed'),
    'low-page-confidence': () => msg('No correct position found: the two sheets could not be lined up'),
    'out-of-bounds': () => msg('No correct position: it would fall off the new page'),
    'empty-geometry': () => msg('It has no shape to place'),
    'marked-not-here': () => msg('Marked as not here by a person'),
  };
  return reasons[why]();
}

function suggestionText(item: CarryItem): string {
  const placement = item.placement!;
  if (placement.method === 'manual') return msg('Placed by hand: move it where it belongs, or confirm');
  if (placement.method === 'ai') return msg('Position suggested by AI: check it closely');
  return (placement.confidence ?? 0) >= LIKELY_CONFIDENCE ? msg('Suggested position') : msg('Suggested position: check it closely');
}

function aiNoteText(reason: AiNoPosition): string {
  const reasons: Record<AiNoPosition, () => string> = {
    'no-match': () => msg('AI found no position for it'),
    'low-confidence': () => msg('AI was not sure enough to suggest a position'),
    'invalid-answer': () => msg('The AI service gave an answer that could not be used'),
    timeout: () => msg('The AI service did not answer in time'),
    unavailable: () => msg('The AI service could not be reached'),
  };
  return reasons[reason]();
}

function itemName(item: CarryItem): string {
  const title = item.title || msg('Markup with no text');
  if (item.issueNumber !== null) return msg('#{number} {title}', { number: item.issueNumber, title });
  return item.issueId ? msg('{number} {title}', { number: issueTempLabel(item.issueId), title }) : title;
}

const pageName = (page: Pick<CarryPage, 'pageIndex' | 'sheetNumber'>) =>
  page.sheetNumber
    ? msg('Sheet {sheet} (page {page})', { sheet: page.sheetNumber, page: page.pageIndex + 1 })
    : msg('Page {page}', { page: page.pageIndex + 1 });

function describeError(err: unknown): string {
  if (err instanceof ServerClientError) {
    if (err.code === 'conflict') return msg('Someone else changed this position. The list has been read again.');
    if (err.code === 'locked') return msg('This review or comment is locked, so positions cannot be changed.');
    if (err.status === 403) return msg('You may not place this comment.');
    if (err.status === 404) return msg('This revision is not available. You may no longer have access to it.');
    if (err.status === 429) return msg('Too many requests to the AI service. Wait a minute and try again.');
    return msg('Request failed ({code}).', { code: err.code });
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/**
 * The open comments of earlier revisions on this one: the positions suggested and not yet checked,
 * those with no position and why, and those confirmed. Every open comment is in one of the three.
 */
export function CarryPanel({ target, revisionLabel, getFetch, onShow, onClose }: CarryPanelProps) {
  const { projectId, documentId, revisionId } = target;
  const [list, setList] = useState<CarryList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [chosenPages, setChosenPages] = useState<Record<string, string>>({});
  /** Why the AI gave no position, for the comments asked about since the panel opened. */
  const [aiNotes, setAiNotes] = useState<Record<string, AiNoPosition>>({});
  /** The comments the AI has been asked about since the panel opened, longest ago first. */
  const aiAsked = useRef(new Set<string>());
  const abort = useRef<AbortController | null>(null);

  const read = useCallback(async () => {
    setList(await getCarryList({ projectId, documentId, revisionId }, getFetch()));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getFetch is asked for when the call is made.
  }, [projectId, documentId, revisionId]);

  useEffect(() => {
    read().catch((err: unknown) => setError(describeError(err)));
    return () => abort.current?.abort();
  }, [read]);

  /** Runs a change, then reads the list again whether or not it worked. */
  const change = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      if (!abort.current?.signal.aborted) setError(describeError(err));
    }
    try {
      await read();
    } catch (err) {
      setError(describeError(err));
    }
    setProgress(null);
    setBusy(false);
  };

  const find = () =>
    change(async () => {
      abort.current = new AbortController();
      const { failed } = await findPositions(target, list!, getFetch, (done, total) => setProgress({ done, total }), abort.current.signal);
      if (failed) setError(msg('{count, plural, one {# comment could not be checked.} other {# comments could not be checked.}}', { count: failed }));
    });

  const askAi = () =>
    change(async () => {
      abort.current = new AbortController();
      const { failed } = await askAiForPositions(
        target,
        list!,
        getFetch,
        (done, total) => setProgress({ done, total }),
        (markupId, reason) => setAiNotes((cur) => ({ ...cur, [markupId]: reason })),
        abort.current.signal,
        aiAsked.current,
      );
      if (failed) setError(msg('{count, plural, one {# comment could not be checked.} other {# comments could not be checked.}}', { count: failed }));
    });

  const context = () => ({ streamId: list!.streamId, revisionId });
  const confirm = (item: CarryItem) => change(() => sendPlacementOps(projectId, list!.streamId, [confirmOp(context(), item)], getFetch()));
  const notHere = (item: CarryItem) => change(() => sendPlacementOps(projectId, list!.streamId, [notHereOp(context(), item)], getFetch()));
  const show = (item: CarryItem, pageIndex: number) => onShow({ ...target, pageIndex, markupId: item.markupId });
  const showSource = (item: CarryItem) =>
    onShow({ projectId, documentId, revisionId: item.source.revisionId, pageIndex: item.source.pageIndex, markupId: item.markupId });
  const placeByHand = (item: CarryItem, page: CarryPage) =>
    change(async () => {
      await sendPlacementOps(projectId, list!.streamId, placeByHandOps(context(), item, page), getFetch());
      show(item, page.pageIndex);
    });

  const groups = list ? groupCarryItems(list.items) : null;
  const toFind = list ? alignmentJobs(list).reduce((n, job) => n + job.items.length, 0) : 0;
  const toAsk = list ? aiCandidates(list).length : 0;

  const row = (item: CarryItem, note: string, actions: React.ReactNode, className: string) => (
    <li key={item.markupId} className={`review-carry-item ${className}`}>
      <span className="review-carry-name">{itemName(item)}</span>
      <span className="connect-item-meta">{note}</span>
      {className === 'is-unplaced' && aiNotes[item.markupId] && <span className="connect-item-meta">{aiNoteText(aiNotes[item.markupId]!)}</span>}
      <span className="connect-item-meta">{msg('From revision {label}', { label: item.source.revisionLabel })}</span>
      {needsScaleCheck(item.markupType) && className !== 'is-confirmed' && (
        <span className="connect-item-meta">{msg('A measurement: check the scale of this page as well as its position')}</span>
      )}
      {item.placement?.held && <span className="connect-item-meta">{releaseHoldMessage('edit')}</span>}
      {otherSideKeepsPosition(item) && (
        <span className="connect-item-meta">{msg('The other side keeps the position already sent to it.')}</span>
      )}
      <span className="review-carry-actions">{actions}</span>
    </li>
  );
  const button = (label: string, item: CarryItem, onClick: () => void, primary = false, disabled = busy) => (
    <button
      type="button"
      className={primary ? 'btn small primary' : 'btn small'}
      disabled={disabled}
      aria-label={msg('{action}: {comment}', { action: label, comment: itemName(item) })}
      onClick={onClick}
    >
      {label}
    </button>
  );

  return (
    <section className="review-carry" aria-label={msg('Open comments on revision {label}', { label: revisionLabel })}>
      <div className="review-carry-head">
        <h4>{msg('Open comments on revision {label}', { label: revisionLabel })}</h4>
        {toFind > 0 && (
          <button type="button" className="btn small primary" disabled={busy} onClick={() => void find()}>
            {msg('{count, plural, one {Find # position} other {Find # positions}}', { count: toFind })}
          </button>
        )}
        {toAsk > 0 && (
          <button type="button" className="btn small" disabled={busy} onClick={() => void askAi()}>
            {msg('{count, plural, one {Ask AI about # comment} other {Ask AI about # comments}}', { count: toAsk })}
          </button>
        )}
        <button type="button" className="btn small" onClick={onClose}>
          {msg('Close')}
        </button>
      </div>
      {toAsk > 0 && (
        <p className="connect-muted">{msg('Asking AI sends pictures of these drawings and the text of each comment to a service set up by whoever runs this server.')}</p>
      )}
      {progress && (
        <p className="connect-muted" role="status">
          {msg('Checking comment {done} of {total}…', { done: Math.min(progress.done + 1, progress.total), total: progress.total })}
        </p>
      )}
      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}
      {!list && !error && <p className="connect-muted">{msg('Loading…')}</p>}
      {list && list.items.length === 0 && <p className="connect-muted">{msg('No open comments from earlier revisions.')}</p>}

      {groups && groups.suggested.length > 0 && (
        <>
          <h5>{msg('To check ({count})', { count: groups.suggested.length })}</h5>
          <ul aria-label={msg('To check')}>
            {groups.suggested.map((item) =>
              row(
                item,
                suggestionText(item),
                <>
                  {button(msg('Show'), item, () => show(item, item.placement!.pageIndex))}
                  {mayMarkNotHere(item) && button(msg('Not here'), item, () => void notHere(item))}
                  {item.canPlace && button(msg('Confirm'), item, () => void confirm(item), true)}
                </>,
                'is-suggested',
              ),
            )}
          </ul>
        </>
      )}

      {groups && groups.unplaced.length > 0 && (
        <>
          <h5>{msg('Not placed ({count})', { count: groups.unplaced.length })}</h5>
          <ul aria-label={msg('Not placed')}>
            {groups.unplaced.map((item) => {
              const chosen = chosenPages[item.markupId] ?? item.placement?.pageId ?? item.targetPageId ?? list!.pages[0]?.id;
              const page = list!.pages.find((p) => p.id === chosen);
              return row(
                item,
                whyText(unplacedWhy(item), item),
                <>
                  {button(msg('Show original'), item, () => showSource(item))}
                  {item.canPlace && list!.pages.length > 1 && (
                    <select
                      className="review-select"
                      aria-label={msg('Page for {comment}', { comment: itemName(item) })}
                      value={chosen}
                      disabled={busy}
                      onChange={(e) => setChosenPages((cur) => ({ ...cur, [item.markupId]: e.target.value }))}
                    >
                      {list!.pages.map((p) => (
                        <option key={p.id} value={p.id}>
                          {pageName(p)}
                        </option>
                      ))}
                    </select>
                  )}
                  {item.canPlace && page && button(msg('Place by hand'), item, () => void placeByHand(item, page))}
                </>,
                'is-unplaced',
              );
            })}
          </ul>
        </>
      )}

      {groups && groups.confirmed.length > 0 && (
        <>
          <h5>{msg('Confirmed ({count})', { count: groups.confirmed.length })}</h5>
          <ul aria-label={msg('Confirmed')}>
            {groups.confirmed.map((item) =>
              row(
                item,
                pageName({ pageIndex: item.placement!.pageIndex, sheetNumber: list!.pages[item.placement!.pageIndex]?.sheetNumber ?? null }),
                <>
                  {button(msg('Show'), item, () => show(item, item.placement!.pageIndex))}
                  {mayMarkNotHere(item) && button(msg('Not here'), item, () => void notHere(item))}
                </>,
                'is-confirmed',
              ),
            )}
          </ul>
        </>
      )}
    </section>
  );
}

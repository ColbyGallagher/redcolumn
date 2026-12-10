import { msg } from '@nb/i18n';
import { useEffect, useMemo, useState } from 'react';
import { ServerClientError } from '../connect/client';
import type { FetchLike, RevisionTarget } from './documentsApi';
import {
  choiceFromValue,
  choiceProblems,
  choiceValue,
  confirmSheetMatch,
  getSheetMatch,
  isStaleMatchError,
  reconcileChoices,
  type MatchReason,
  type SheetChoice,
  type SheetMatchRow,
  type SheetMatchView,
} from './sheetMatch';

export interface SheetMatchPanelProps {
  target: RevisionTarget;
  /** The signed-in person's `fetch`, asked for when a call is made. */
  getFetch: () => FetchLike;
  onConfirmed: () => void;
  onClose: () => void;
}

function reasonText(row: SheetMatchRow): string | null {
  const reasons: Record<MatchReason, () => string> = {
    sheet_number: () => msg('Same sheet number'),
    position_and_size: () => msg('No sheet number read; same place and page size as before'),
    new_number: () => msg('A sheet number no earlier revision has'),
    duplicate_number: () => msg('Another page of this revision has the same sheet number'),
    no_number: () => msg('No sheet number read and no earlier page like it'),
  };
  return row.reason ? reasons[row.reason]() : null;
}

function confidenceText(row: SheetMatchRow): string | null {
  if (row.confidence === 'high') return msg('Likely match');
  if (row.confidence === 'low') return msg('Possible match: check it');
  return null;
}

function describeError(err: unknown): string {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'forbidden':
        return msg('Only a project admin can confirm which sheets a revision continues.');
      case 'already_confirmed':
        return msg('Someone has already confirmed the sheets of this revision.');
      case 'sheet_number_exists':
        return msg('A sheet with that number already exists in this document.');
      case 'unknown_sheet':
        return msg('A sheet you chose is no longer in this document.');
      case 'sheet_chosen_twice':
      case 'sheet_number_repeated':
        return msg('Each sheet can be on only one page of a revision.');
      case 'invalid_sheet_number':
        return msg('Give each new sheet a number.');
      case 'sheet_match_not_found':
      case 'project_not_found':
        return msg('This revision has nothing to match, or you no longer have access.');
      default:
        return msg('Request failed ({code}).', { code: err.code });
    }
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/**
 * The pages of a new revision and the earlier sheets the server proposes they continue. A project
 * admin may change any row and confirm; until then the pages are matched to no sheet.
 */
export function SheetMatchPanel({ target, getFetch, onConfirmed, onClose }: SheetMatchPanelProps) {
  const { projectId, documentId, revisionId } = target;
  const [view, setView] = useState<SheetMatchView | null>(null);
  const [choices, setChoices] = useState<Map<string, SheetChoice>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Read once per revision: the parent's renders must not throw away the person's changes.
  useEffect(() => {
    let live = true;
    new Promise<SheetMatchView>((resolve) => resolve(getSheetMatch({ projectId, documentId, revisionId }, getFetch()))).then(
      (next) => {
        if (!live) return;
        setView(next);
        setChoices(new Map(next.rows.map((r) => [r.pageId, r.choice])));
      },
      (err: unknown) => live && setError(describeError(err)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getFetch is asked for when the call is made.
  }, [projectId, documentId, revisionId]);

  const problems = useMemo(() => (view ? choiceProblems(choices, view.sheets) : new Set<string>()), [choices, view]);
  const sheetName = (id: string) => {
    const sheet = view?.sheets.find((s) => s.id === id);
    return sheet ? (sheet.title ? msg('{number} – {title}', { number: sheet.sheetNumber, title: sheet.title }) : sheet.sheetNumber) : id;
  };
  const editable = !!view && view.state === 'proposed' && view.canConfirm;

  /** After a refusal that means the view is out of date. The refusal stays on screen. */
  const readAgain = async () => {
    try {
      const next = await getSheetMatch(target, getFetch());
      setView(next);
      setChoices((mine) => reconcileChoices(next, mine));
      if (next.state === 'confirmed') onConfirmed();
    } catch {
      // The refusal already shown says what happened.
    }
  };

  const confirm = async () => {
    if (!view) return;
    setSaving(true);
    setError(null);
    try {
      const next = await confirmSheetMatch(
        target,
        view.rows.map((r) => ({ pageId: r.pageId, choice: choices.get(r.pageId) ?? { kind: 'none' } })),
        getFetch(),
      );
      setView(next);
      setChoices(new Map(next.rows.map((r) => [r.pageId, r.choice])));
      onConfirmed();
    } catch (err) {
      setError(describeError(err));
      if (isStaleMatchError(err)) await readAgain();
    } finally {
      setSaving(false);
    }
  };

  const setChoice = (pageId: string, choice: SheetChoice) => setChoices((cur) => new Map(cur).set(pageId, choice));

  return (
    <section className="review-sheet-match" aria-label={msg('Sheets of this revision')}>
      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}
      {!view ? (
        !error && <p className="connect-muted">{msg('Loading…')}</p>
      ) : (
        <>
          <p className="connect-item-meta">
            {view.state === 'confirmed'
              ? msg('These pages were matched to sheets when the revision was confirmed.')
              : view.canConfirm
                ? msg('Suggested matches. Check each page, change any that are wrong, then confirm.')
                : msg('Suggested matches, waiting for a project admin to confirm them.')}
          </p>
          <table className="review-sheet-match-table">
            <thead>
              <tr>
                <th scope="col">{msg('Page')}</th>
                <th scope="col">{msg('Sheet number read')}</th>
                <th scope="col">{msg('Continues sheet')}</th>
              </tr>
            </thead>
            <tbody>
              {view.rows.map((row) => {
                const choice = choices.get(row.pageId) ?? row.choice;
                const reason = editable ? reasonText(row) : null;
                const confidence = editable ? confidenceText(row) : null;
                return (
                  <tr key={row.pageId} className={problems.has(row.pageId) ? 'has-problem' : undefined}>
                    <td>{row.position + 1}</td>
                    <td>{row.detectedNumber ?? '—'}</td>
                    <td>
                      {editable ? (
                        <div className="review-sheet-match-choice">
                          <select
                            className="review-select"
                            aria-label={msg('Sheet for page {page}', { page: row.position + 1 })}
                            aria-invalid={problems.has(row.pageId) || undefined}
                            value={choiceValue(choice)}
                            disabled={saving}
                            onChange={(e) => setChoice(row.pageId, choiceFromValue(e.target.value, { ...row, choice }))}
                          >
                            {view.sheets.map((sheet) => (
                              <option key={sheet.id} value={`sheet:${sheet.id}`}>
                                {sheetName(sheet.id)}
                              </option>
                            ))}
                            <option value="new">{msg('New sheet')}</option>
                            <option value="none">{msg('No sheet')}</option>
                          </select>
                          {choice.kind === 'new' && (
                            <input
                              className="review-select"
                              aria-label={msg('New sheet number for page {page}', { page: row.position + 1 })}
                              aria-invalid={problems.has(row.pageId) || undefined}
                              value={choice.sheetNumber}
                              maxLength={64}
                              disabled={saving}
                              onChange={(e) => setChoice(row.pageId, { ...choice, sheetNumber: e.target.value })}
                            />
                          )}
                          {(confidence || reason) && (
                            <span className="connect-item-meta">
                              {confidence && reason ? msg('{confidence}. {reason}', { confidence, reason }) : (confidence ?? reason)}
                            </span>
                          )}
                        </div>
                      ) : choice.kind === 'sheet' ? (
                        sheetName(choice.sheetId)
                      ) : choice.kind === 'new' ? (
                        msg('New sheet {number}', { number: choice.sheetNumber })
                      ) : (
                        msg('No sheet')
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {view.missingSheetIds.length > 0 && (
            <div className="review-sheet-match-missing">
              <strong>{msg('Earlier sheets not in this revision')}</strong>
              <ul>
                {view.missingSheetIds.map((id) => (
                  <li key={id}>{sheetName(id)}</li>
                ))}
              </ul>
            </div>
          )}
          {problems.size > 0 && editable && (
            <div className="connect-error" role="alert">
              {msg('Each sheet can be on only one page, and each new sheet needs a number no other sheet has.')}
            </div>
          )}
        </>
      )}
      <div className="connect-actions">
        {editable && (
          <button type="button" className="btn small primary" disabled={saving || problems.size > 0} onClick={() => void confirm()}>
            {saving ? msg('Confirming…') : msg('Confirm sheets')}
          </button>
        )}
        <button type="button" className="btn small" onClick={onClose}>
          {msg('Close')}
        </button>
      </div>
    </section>
  );
}

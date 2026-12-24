import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { msg } from '@nb/i18n';
import { MARKUP_LABELS, type FieldLinkSource } from '@nb/markup';
import type { MarkupTools } from '../markup/MarkupTools';
import { cellsFor, type CellContext } from '../columns/listColumns';
import { linkedValue, linkProblem, linkValueChoices, shownValue } from '../columns/fieldLinks';
import { endLinkPicking, linkPicking, setPicked, subscribeLinkPicking, togglePicked } from '../columns/linkPicking';
import { LinkFieldDialog } from './LinkFieldDialog';

interface Props {
  /** The drawing tools of the pane showing the document. */
  tools: MarkupTools | null;
  cellContext: CellContext;
}

/**
 * Linking to markup values on the drawing: the bar shown while markups are picked for a field's
 * link. Clicking a markup adds or removes it; the picked ones stay highlighted, on any page.
 * Done (Enter) saves the link, Cancel (Esc) leaves the field as it was, and Choose Values… lists
 * the picked markups to choose which value of each is taken.
 */
export function LinkPickBar({ tools, cellContext }: Props) {
  const session = useSyncExternalStore(subscribeLinkPicking, linkPicking);
  const [listing, setListing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ctxRef = useRef(cellContext);
  ctxRef.current = cellContext;

  // The drawing hands clicked markups to the session while it is open. Picking runs in the Select
  // tool, which keeps the selection (so Properties keeps showing the field's markup); a click off
  // markups pans. Select stays afterwards.
  useEffect(() => {
    if (!session || !tools) return;
    if (tools.getState().tool !== 'select') tools.setTool('select');
    tools.setLinkPick({
      picked: () => new Set(linkPicking()?.picked.map((s) => s.id)),
      onPick: (id) => {
        const s = linkPicking();
        if (!s || id === s.markupId) return;
        const m = s.store.get(id);
        if (!m) return;
        const cells = cellsFor(m, ctxRef.current);
        const values = linkValueChoices(ctxRef.current.columns).filter((c) => cells[c.key]?.num != null && cells[c.key]!.text !== '');
        const key = values.find((v) => v.key === 'measurement')?.key ?? values[0]?.key;
        if (!key && !s.picked.some((p) => p.id === id)) {
          setProblem(msg('That markup has no measurement or number to link to.'));
          return;
        }
        setProblem(null);
        togglePicked(id, key ?? 'measurement');
      },
    });
    return () => tools.setLinkPick(null);
    // One effect per session: it starts when one opens and ends when it closes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!session, tools]);

  const done = (sources: readonly FieldLinkSource[] = session?.picked ?? []) => {
    if (!session) return;
    const { store, markupId, column } = session;
    const m = store.get(markupId);
    if (!m) return endLinkPicking();
    const problemText = linkProblem(store.all(), cellContext.columns, markupId, column.id, sources);
    if (problemText) {
      setProblem(problemText);
      return;
    }
    const old = m.fieldLinks?.[column.id];
    store.update(markupId, { fieldLinks: { ...m.fieldLinks, [column.id]: { column: column.name, sources: [...sources], value: old?.value ?? '' } } });
    setListing(false);
    setProblem(null);
    endLinkPicking();
  };
  const cancel = () => {
    setListing(false);
    setProblem(null);
    endLinkPicking();
  };

  // Enter saves, Esc cancels, unless the list is open (it has its own keys).
  useEffect(() => {
    if (!session || listing) return;
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      } else if (e.key === 'Enter' && !typing) {
        e.preventDefault();
        e.stopPropagation();
        done();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (!session) return null;
  const target = session.store.get(session.markupId);
  if (!target) return null;
  const targetName = `${target.seq ? `#${target.seq} ` : ''}${target.subject || MARKUP_LABELS[target.type] || target.type}`;
  const total = session.picked.reduce((sum, s) => {
    const m = session.store.get(s.id);
    return m ? sum + shownValue(m, s.key, cellsFor(m, cellContext)[s.key]?.num ?? 0, cellContext) : sum;
  }, 0);

  return (
    <>
      <div className="link-pick-bar" role="region" aria-label={msg('Linking to markups')}>
        <span className="link-pick-text">
          {msg('Linking “{column}” of {name}: click markups on the drawing to add or remove them. Other pages work too.', { column: session.column.name, name: targetName })}
        </span>
        <span className="link-pick-total" role="status">
          {msg('{count, plural, =0 {No markups picked} one {# markup, total {total}} other {# markups, total {total}}}', { count: session.picked.length, total: linkedValue(total, session.column) })}
        </span>
        {problem && (
          <span className="link-pick-problem" role="alert">
            {problem}
          </span>
        )}
        <span className="link-pick-actions">
          <button type="button" className="btn" title={msg('Choose which value of each markup is taken, or pick from a list')} onClick={() => setListing(true)}>
            {msg('Choose Values…')}
          </button>
          <button type="button" className="btn" onClick={cancel}>
            {msg('Cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!session.picked.length} onClick={() => done()}>
            {msg('Done')}
          </button>
        </span>
      </div>
      {listing && (
        <LinkFieldDialog
          markup={target}
          column={session.column}
          markups={session.store.all()}
          cellContext={cellContext}
          initial={session.picked}
          onCancel={() => setListing(false)}
          onApply={(sources) => {
            setPicked(sources);
            done(sources);
          }}
        />
      )}
    </>
  );
}

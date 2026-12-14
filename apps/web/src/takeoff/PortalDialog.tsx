import { msg } from '@nb/i18n';
import { useState } from 'react';
import { scaleMismatches, type Point, type Portal } from '@nb/markup';

/** Another open document whose pages a new portal can link (Level 2 and Level 3 as two files). */
export interface PortalOtherDocument {
  /** Its tab's file id. */
  id: string;
  name: string;
  pageCount: number;
  pageLabel: (pageIndex: number) => string;
}

interface Props {
  pageCount: number;
  /** A page's name in the list (its sheet number, else "Page n"). */
  pageLabel: (pageIndex: number) => string;
  /** What a page's scale is, compared between pages: pages with the same key are calibrated alike. */
  scaleKey: (pageIndex: number) => string;
  /** A page's scale as people read it, for the warning. */
  scaleText: (pageIndex: number) => string;
  /** The document's portals (Portals… lists and edits these). */
  portals: readonly Portal[];
  /** A portal just outlined: its linked pages are chosen here. */
  draft?: { pageIndex: number; points: Point[] } | null;
  /** Other open documents, whose pages a new portal can link too. */
  others?: readonly PortalOtherDocument[];
  /** `others`: the pages chosen in each other document, by its id. */
  onSave: (portal: Portal, others: Record<string, number[]>) => void;
  onRemove: (id: string) => void;
  onClose: () => void;
  /** Two-point alignment of a linked page (picked on the portal's page, then on that page); unset when it cannot be done here. */
  onAlign?: (portalId: string, page: number) => void;
  /** Aligns a linked page to the portal's page from the drawings themselves. */
  onAutoAlign?: (portalId: string, page: number) => void;
  /** Takes a page's alignment away (registered the same as the portal's page). */
  onResetAlign?: (portalId: string, page: number) => void;
  /** Whether the other documents a portal links are open now, by their name. */
  peerOpen?: (doc: string) => boolean;
}

/**
 * Takeoff › Define Portal and Portals…: the pages a portal links, in this document and other open
 * ones, and where its drawing sits on each. Markups drawn inside it on any of these pages are
 * mirrored to the rest.
 */
export function PortalDialog({ pageCount, pageLabel, scaleKey, scaleText, portals, draft, others = [], onSave, onRemove, onClose, onAlign, onAutoAlign, onResetAlign, peerOpen }: Props) {
  const [editing, setEditing] = useState<string>(draft ? '' : (portals[0]?.id ?? ''));
  const current = draft ? null : portals.find((p) => p.id === editing) ?? null;
  // A portal outlined in another document has no page of its own here: every linked page can be aligned to it.
  const home = !current?.home || current.home === current.doc;
  const sourcePage = draft ? draft.pageIndex : home ? (current?.sourcePage ?? 0) : -1;
  const [name, setName] = useState(current?.name ?? `Portal ${portals.length + 1}`);
  const [pages, setPages] = useState<Set<number>>(new Set(draft ? [draft.pageIndex] : (current?.pages ?? [])));
  const [otherPages, setOtherPages] = useState<Record<string, number[]>>({});

  const pick = (id: string) => {
    setEditing(id);
    const p = portals.find((x) => x.id === id);
    setName(p?.name ?? '');
    setPages(new Set(p?.pages ?? []));
  };
  const toggle = (i: number) =>
    setPages((was) => {
      const next = new Set(was);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  const toggleOther = (doc: string, i: number) =>
    setOtherPages((was) => {
      const list = was[doc] ?? [];
      return { ...was, [doc]: list.includes(i) ? list.filter((p) => p !== i) : [...list, i].sort((a, b) => a - b) };
    });

  const chosen = [...pages].sort((a, b) => a - b);
  const chosenElsewhere = Object.values(otherPages).some((l) => l.length > 0);
  const mismatched = sourcePage < 0 ? [] : scaleMismatches({ pages: chosen, sourcePage }, scaleKey);
  const linksOthers = !!current?.peers?.length;
  const valid = (chosen.length >= 2 || ((chosenElsewhere || linksOthers) && chosen.length >= 1)) && (sourcePage < 0 || chosen.includes(sourcePage)) && !!(draft || current);

  const save = () => {
    if (!valid) return;
    if (draft) onSave({ id: crypto.randomUUID(), name: name.trim() || 'Portal', points: draft.points, pages: chosen, sourcePage }, Object.fromEntries(Object.entries(otherPages).filter(([, l]) => l.length)));
    else if (current) onSave({ ...current, name: name.trim() || current.name, pages: chosen, sourcePage: chosen.includes(current.sourcePage) ? current.sourcePage : chosen[0]! }, {});
  };
  const aligned = (i: number) => !!current?.align?.[String(i)];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <form
        className="modal portal-dialog"
        role="dialog"
        aria-label={draft ? msg('Define Portal') : msg('Portals')}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      >
        <h3>{draft ? msg('Define Portal') : msg('Portals')}</h3>
        <p className="pref-hint">
          {msg('Markups drawn inside the portal on any linked page are copied to the other linked pages, where the drawing sits on each, and kept in step. Lines, areas and counts that cross its edge are copied cut at the edge.')}
        </p>
        {!draft && !portals.length && <p>{msg('This document has no portals. Use Define Portal to outline one.')}</p>}
        {!draft && portals.length > 0 && (
          <div className="form-grid">
            <label htmlFor="portal-pick">{msg('Portal')}</label>
            <select id="portal-pick" value={editing} onChange={(e) => pick(e.target.value)}>
              {portals.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {(draft || current) && (
          <>
            <div className="form-grid">
              <label htmlFor="portal-name">{msg('Name')}</label>
              <input id="portal-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </div>
            <fieldset className="portal-pages">
              <legend>{msg('Linked pages')}</legend>
              <div style={{ maxHeight: 240, overflow: 'auto' }}>
                {Array.from({ length: pageCount }, (_, i) => (
                  <div key={i} className="portal-page-row">
                    <label>
                      <input type="checkbox" checked={pages.has(i)} disabled={i === sourcePage} onChange={() => toggle(i)} /> {pageLabel(i)}
                      {i === sourcePage ? ' ' + msg('(outlined here)') : ''}
                      {aligned(i) ? ' ' + msg('(aligned)') : ''}
                    </label>
                    {current && current.pages.includes(i) && i !== sourcePage && (
                      <span className="portal-align-actions">
                        {onAlign && home && (
                          <button type="button" className="btn small" aria-label={msg('Align {page} by two points', { page: pageLabel(i) })} title={msg('Pick two points on the portal page, then the same two on this page')} onClick={() => onAlign(current.id, i)}>
                            {msg('Align…')}
                          </button>
                        )}
                        {onAutoAlign && (
                          <button type="button" className="btn small" aria-label={msg('Auto-align {page}', { page: pageLabel(i) })} title={msg('Find where the drawing sits on this page by comparing it with the portal page')} onClick={() => onAutoAlign(current.id, i)}>
                            {msg('Auto-align')}
                          </button>
                        )}
                        {aligned(i) && onResetAlign && (
                          <button type="button" className="btn small" aria-label={msg('Reset alignment of {page}', { page: pageLabel(i) })} onClick={() => onResetAlign(current.id, i)}>
                            {msg('Reset')}
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </fieldset>
            {draft &&
              others.map((o) => (
                <fieldset key={o.id} className="portal-pages portal-other-document">
                  <legend>{msg('Linked pages in {name}', { name: o.name })}</legend>
                  <div style={{ maxHeight: 160, overflow: 'auto' }}>
                    {Array.from({ length: o.pageCount }, (_, i) => (
                      <label key={i} style={{ display: 'block' }}>
                        <input type="checkbox" checked={(otherPages[o.id] ?? []).includes(i)} onChange={() => toggleOther(o.id, i)} /> {o.pageLabel(i)}
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
            {current?.peers?.length ? (
              <p className="pref-hint portal-peers">
                {msg('Also linked to pages in: {names}. Changes reach them while they are open.', {
                  names: current.peers.map((p) => (peerOpen?.(p.doc) ? p.name : msg('{name} (not open)', { name: p.name }))).join(', '),
                })}
              </p>
            ) : null}
            {mismatched.length > 0 && (
              <p className="pref-hint portal-scale-warning" role="alert">
                {msg('{count, plural, one {Warning: {list} has a different scale from {pageLabel} ({scaleText}). Mirrored measurements will not match on it.} other {Warning: {list} have a different scale from {pageLabel} ({scaleText}). Mirrored measurements will not match on them.}}', { count: mismatched.length, list: mismatched.map(pageLabel).join(', '), pageLabel: pageLabel(sourcePage), scaleText: scaleText(sourcePage) })}
              </p>
            )}
            {current && <p className="pref-hint">{msg('A page you link gets a copy of every markup already mirrored. A page you unlink keeps its copies, as ordinary markups. Align a page whose drawing is plotted at another place or size.')}</p>}
            {!valid && <p className="pref-hint">{msg('Pick at least one other page.')}</p>}
          </>
        )}
        <div className="actions">
          {current && (
            <button type="button" className="btn danger" onClick={() => onRemove(current.id)}>
              {msg('Remove Portal')}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            {draft || current ? msg('Cancel') : msg('Close')}
          </button>
          {(draft || current) && (
            <button type="submit" className="btn primary" disabled={!valid}>
              {draft ? msg('Create Portal') : msg('Save')}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

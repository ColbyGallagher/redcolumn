import { msg } from '@nb/i18n';
import { memo } from 'react';
import type { AllState } from './documentSelection';
import { DocIcon } from '../components/studio/chrome';
import type { MenuEntry } from '../components/ContextMenu';
import { CarryPanel } from './CarryPanel';
import { serverFileId, type DocumentSummary, type FetchLike, type RevisionSummary, type RevisionTarget } from './documentsApi';
import { documentName, fileNameOf, latestReady, latestRevision, pagesOf, type Sort, type SortKey } from './documentSort';
import { RowMenu } from './RowMenu';
import { SheetMatchPanel } from './SheetMatchPanel';

/*
 * The project's documents as a table: a row for each document with its latest revision, the earlier
 * ones under it when asked for, and what belongs to one revision (its sheets, the comments carried
 * to it) in a row of its own across the table.
 */

/** What a row asks of the panel. One object for as long as the panel is there, so rows are not redrawn for it. */
export interface RowActions {
  open(target: RevisionTarget): void;
  exportPdf(target: RevisionTarget): void;
  derive(target: RevisionTarget): void;
  toggleSheets(revisionId: string): void;
  toggleComments(revisionId: string): void;
  toggleEarlier(documentId: string): void;
  /** A document's box was pressed, with Shift for a range. */
  select(documentId: string, shift: boolean): void;
  startAdding(document: DocumentSummary): void;
  setLabel(documentId: string, label: string): void;
  chooseFile(): void;
  cancelAdding(): void;
  sheetsConfirmed(): void;
  getFetch(): FetchLike;
}

interface SharedRowProps {
  projectId: string;
  offline: boolean;
  /** An upload or an import is under way, so another is not started. */
  busy: boolean;
  /** A new revision's sheet numbers are being read, which may still be cancelled. */
  readingSheets: boolean;
  canAdd: boolean;
  canDerive: boolean;
  actions: RowActions;
}

export interface DocumentRowsProps extends SharedRowProps {
  document: DocumentSummary;
  selected: boolean;
  expanded: boolean;
  /** The ids of this document's revisions that have a document tab, being opened or being exported. */
  tabbed: string;
  opening: string;
  exporting: string;
  /** The revision of this document whose sheets, or carried comments, are shown. */
  matching: string | null;
  carrying: string | null;
  /** The label a new revision being added to this document will take. */
  adding: string | null;
}

const has = (ids: string, id: string) => ids.split(' ').includes(id);

/** Where a derived revision came from, in a sentence. */
function derivedText({ label, by }: NonNullable<RevisionSummary['derivedFrom']>): string {
  return by
    ? msg('Made from revision {label} by {name}', { label, name: by })
    : msg('Made from revision {label}', { label });
}

const pagesText = (count: number) => msg('{count, plural, one {# page} other {# pages}}', { count });

export function commentsText(comments: DocumentSummary['comments']): string | null {
  if (!comments) return null;
  return comments.total ? msg('{open} open of {total}', { open: comments.open, total: comments.total }) : '0';
}

/** What is to be said of one revision under its file's name. */
function RevisionMarks({ revision, number, actions, offline, sheetsOpen }: {
  revision: RevisionSummary;
  number: string;
  actions: RowActions;
  offline: boolean;
  sheetsOpen: boolean;
}) {
  return (
    <>
      {(revision.processingStatus === 'pending' || revision.processingStatus === 'processing') && (
        <span className="connect-item-meta">{msg('The server is reading the PDF…')}</span>
      )}
      {revision.processingStatus === 'failed' && (
        <span className="connect-item-meta">{msg('The server could not read this PDF.')}</span>
      )}
      {revision.processingStatus === 'ready' && revision.sheetMatch === 'proposed' && (
        <button
          type="button"
          className="documents-pending"
          disabled={offline}
          aria-label={msg('Confirm sheets ({number}, revision {label})', { number, label: revision.label })}
          aria-expanded={sheetsOpen}
          onClick={() => actions.toggleSheets(revision.id)}
        >
          {msg('Confirm sheets')}
        </button>
      )}
      {revision.derivedFrom && (
        <span className="connect-item-meta review-revision-derived">
          {derivedText(revision.derivedFrom)}
          {revision.derivedFrom.summary && <span className="review-revision-summary">{revision.derivedFrom.summary}</span>}
        </span>
      )}
    </>
  );
}

/** Open, and the rest of what can be done with one revision. */
function RevisionActions({ document, revision, index, latest, ...props }: DocumentRowsProps & {
  revision: RevisionSummary;
  /** Its place among the document's revisions, oldest first. */
  index: number;
  latest: boolean;
}) {
  const { actions, offline } = props;
  const target = { projectId: props.projectId, documentId: document.id, revisionId: revision.id };
  const name = { number: document.number, label: revision.label };
  const ready = revision.processingStatus === 'ready';
  const exporting = has(props.exporting, revision.id);
  const opening = has(props.opening, revision.id);
  const menu: MenuEntry[] = [];
  if (ready && latest) {
    menu.push({ label: exporting ? msg('Exporting…') : msg('Export PDF'), title: msg('Export PDF with markups'), disabled: offline || exporting, onClick: () => actions.exportPdf(target) });
  }
  if (latest && props.canAdd) {
    menu.push({ label: msg('Add revision…'), disabled: offline || props.busy, onClick: () => actions.startAdding(document) });
  }
  if (ready && revision.sheetMatch) menu.push({ label: msg('Sheets…'), disabled: offline, onClick: () => actions.toggleSheets(revision.id) });
  if (ready && index > 0) menu.push({ label: msg('Open comments…'), disabled: offline, onClick: () => actions.toggleComments(revision.id) });
  if (ready && props.canDerive) {
    menu.push({
      label: msg('Edit as new revision…'),
      title: msg('Change a copy of this file and issue it as a new revision'),
      disabled: offline,
      onClick: () => actions.derive(target),
    });
  }
  return (
    <span className="documents-actions">
      {!latest && ready && (
        <button
          type="button"
          className="btn documents-btn"
          disabled={offline || exporting}
          title={msg('Export PDF with markups')}
          aria-label={msg('Export PDF ({number}, revision {label})', name)}
          onClick={() => actions.exportPdf(target)}
        >
          {exporting ? msg('Exporting…') : msg('Export PDF')}
        </button>
      )}
      {ready && (
        <button
          type="button"
          className="btn documents-btn primary"
          disabled={opening}
          aria-describedby={`documents-file-${revision.id}`}
          onClick={() => actions.open(target)}
        >
          {opening ? msg('Opening…') : msg('Open')}
        </button>
      )}
      {menu.length > 0 && <RowMenu label={msg('More actions ({number}, revision {label})', name)} items={menu} />}
    </span>
  );
}

/** The sheets, or the carried comments, of one revision, across the table. */
function RevisionPanels({ document, revision, matching, carrying, projectId, actions }: DocumentRowsProps & { revision: RevisionSummary }) {
  const target = { projectId, documentId: document.id, revisionId: revision.id };
  if (matching !== revision.id && carrying !== revision.id) return null;
  return (
    <>
      {matching === revision.id && (
        <tr className="documents-panel-row">
          <td colSpan={COLUMNS}>
            <SheetMatchPanel
              target={target}
              getFetch={() => actions.getFetch()}
              onConfirmed={() => actions.sheetsConfirmed()}
              onClose={() => actions.toggleSheets(revision.id)}
            />
          </td>
        </tr>
      )}
      {carrying === revision.id && (
        <tr className="documents-panel-row">
          <td colSpan={COLUMNS}>
            <CarryPanel
              // Read afresh once the revision's sheets are confirmed: they say which page each comment goes to.
              key={revision.sheetMatch ?? ''}
              target={target}
              revisionLabel={revision.label}
              getFetch={() => actions.getFetch()}
              onShow={actions.open}
              onClose={() => actions.toggleComments(revision.id)}
            />
          </td>
        </tr>
      )}
    </>
  );
}

const COLUMNS = 6;

/** One document: its row, what is open under it, and nothing that another document's change redraws. */
const DocumentRows = memo(function DocumentRows(props: DocumentRowsProps) {
  const { document, selected, expanded, actions, offline, adding } = props;
  const latest = latestRevision(document);
  const earlier = document.revisions.slice(0, -1);
  const pages = pagesOf(document);
  const comments = commentsText(document.comments);
  // The name opens what Open does: where the latest is still being read, the one before it.
  const readable = latestReady(document);
  // A tab on a revision that is not the row's own is said too, so it is seen without looking under.
  const tabbedEarlier = earlier.filter((r) => has(props.tabbed, r.id));
  return (
    <tbody className="server-document">
      <tr className={props.tabbed ? 'documents-row is-open' : 'documents-row'}>
        <td className="documents-select">
          <label>
            <input
              type="checkbox"
              checked={selected}
              aria-label={msg('Select {number}', { number: document.number })}
              // A checkbox changes by being clicked, by pointer or keyboard, so the click says whether Shift was held.
              onChange={(e) => actions.select(document.id, (e.nativeEvent as MouseEvent).shiftKey === true)}
            />
          </label>
        </td>
        <th scope="row" className="documents-file">
          <span className="server-document-title" title={fileNameOf(document)}>
            <DocIcon />
            {readable ? (
              <button
                type="button"
                className="rc-name documents-name-link"
                id={latest ? `documents-file-${latest.id}` : undefined}
                title={readable === latest ? undefined : msg('Open revision {label}', { label: readable.label })}
                onClick={() => actions.open({ projectId: props.projectId, documentId: document.id, revisionId: readable.id })}
              >
                {fileNameOf(document)}
              </button>
            ) : (
              <span className="rc-name" id={latest ? `documents-file-${latest.id}` : undefined}>
                {fileNameOf(document)}
              </span>
            )}
          </span>
          <span className="documents-under">
            <span className="connect-item-meta server-document-number">{documentName(document, fileNameOf(document)).join(' · ')}</span>
            <span className="connect-item-meta documents-narrow">
              {[pages === null ? null : pagesText(pages), comments === null ? null : msg('Comments: {count}', { count: comments })]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {latest && has(props.tabbed, latest.id) && (
              <span className="connect-item-meta review-revision-tabbed">{msg('Open in a tab')}</span>
            )}
            {tabbedEarlier.map((r) => (
              <span key={r.id} className="connect-item-meta review-revision-tabbed">
                {msg('Revision {label} open in a tab', { label: r.label })}
              </span>
            ))}
            {latest && (
              <RevisionMarks revision={latest} number={document.number} actions={actions} offline={offline} sheetsOpen={props.matching === latest.id} />
            )}
            {earlier.length > 0 && (
              <button
                type="button"
                className="documents-expand"
                aria-expanded={expanded}
                aria-label={msg('Earlier revisions of {number} ({count})', { number: document.number, count: earlier.length })}
                onClick={() => actions.toggleEarlier(document.id)}
              >
                <span aria-hidden="true" className="documents-chevron" />
                {msg('{count, plural, one {# earlier revision} other {# earlier revisions}}', { count: earlier.length })}
              </button>
            )}
          </span>
        </th>
        <td className="documents-revision">{latest?.label}</td>
        <td className="documents-pages">{pages}</td>
        <td className="documents-comments">
          {comments ?? (
            <>
              <span aria-hidden="true">—</span>
              <span className="documents-sr">{msg('Not known')}</span>
            </>
          )}
        </td>
        <td className="documents-end">
          {latest && <RevisionActions {...props} revision={latest} index={earlier.length} latest />}
        </td>
      </tr>
      {latest && <RevisionPanels {...props} revision={latest} />}
      {props.canAdd && adding !== null && (
        <tr className="documents-panel-row">
          <td colSpan={COLUMNS}>
            <div className="review-add-revision">
              <label>
                {msg('Revision label')}
                <input
                  className="review-select"
                  value={adding}
                  maxLength={64}
                  disabled={props.busy}
                  autoFocus
                  onChange={(e) => actions.setLabel(document.id, e.target.value)}
                />
              </label>
              <button
                type="button"
                className="btn documents-btn primary"
                disabled={props.busy || offline || !adding.trim()}
                onClick={() => actions.chooseFile()}
              >
                {msg('Choose PDF…')}
              </button>
              <button
                type="button"
                className="btn documents-btn"
                disabled={props.busy && !props.readingSheets}
                onClick={() => actions.cancelAdding()}
              >
                {msg('Cancel')}
              </button>
            </div>
          </td>
        </tr>
      )}
      {expanded &&
        earlier
          .map((revision, index) => (
            <EarlierRevision key={revision.id} {...props} revision={revision} index={index} />
          ))
          .reverse()}
    </tbody>
  );
});

function EarlierRevision({ revision, index, ...props }: DocumentRowsProps & { revision: RevisionSummary; index: number }) {
  const { document, actions, offline } = props;
  const tabbed = has(props.tabbed, revision.id);
  return (
    <>
      <tr className={tabbed ? 'server-revision is-open' : 'server-revision'}>
        <td className="documents-select" />
        <th scope="row" className="documents-file">
          <span className="documents-under">
            <span className="rc-name" id={`documents-file-${revision.id}`} title={fileNameOf(document, revision)}>
              {fileNameOf(document, revision)}
            </span>
            {tabbed && <span className="connect-item-meta review-revision-tabbed">{msg('Open in a tab')}</span>}
            <RevisionMarks revision={revision} number={document.number} actions={actions} offline={offline} sheetsOpen={props.matching === revision.id} />
          </span>
        </th>
        <td className="documents-revision">{revision.label}</td>
        <td className="documents-pages">{revision.processingStatus === 'ready' ? revision.pageCount : null}</td>
        <td className="documents-comments" />
        <td className="documents-end">
          <RevisionActions {...props} revision={revision} index={index} latest={false} />
        </td>
      </tr>
      <RevisionPanels {...props} revision={revision} />
    </>
  );
}

export interface DocumentsTableProps extends SharedRowProps {
  label: string;
  /** In the order to be shown. */
  documents: readonly DocumentSummary[];
  sort: Sort;
  onSort: (key: SortKey) => void;
  tabbedFileIds: readonly string[];
  openingFileIds: readonly string[];
  /** The tab id of the revision being exported. */
  exportingFileId: string | null;
  expanded: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  /** What the header's box shows. */
  allSelected: AllState;
  onSelectAll: () => void;
  matching: string | null;
  carrying: string | null;
  adding: { documentId: string; label: string } | null;
}

export function DocumentsTable({
  label,
  documents,
  sort,
  onSort,
  tabbedFileIds,
  openingFileIds,
  exportingFileId,
  expanded,
  selected,
  allSelected,
  onSelectAll,
  matching,
  carrying,
  adding,
  ...shared
}: DocumentsTableProps) {
  const header = (key: SortKey, name: string, className: string, title?: string) => (
    <th scope="col" className={className} aria-sort={sort.key === key ? sort.direction : undefined}>
      <button type="button" className="documents-sort" title={title} onClick={() => onSort(key)}>
        {name}
        <span aria-hidden="true">{sort.key === key ? (sort.direction === 'ascending' ? ' ▲' : ' ▼') : ''}</span>
      </button>
    </th>
  );
  return (
    <div className="documents-scroll">
      <table className="documents-table" aria-label={label}>
        <thead>
          <tr>
            <th scope="col" className="documents-select">
              <label>
                <input
                  type="checkbox"
                  checked={allSelected === 'all'}
                  ref={(box) => {
                    if (box) box.indeterminate = allSelected === 'some';
                  }}
                  aria-label={msg('Select all documents')}
                  onChange={onSelectAll}
                />
              </label>
            </th>
            {header('file', msg('File'), 'documents-file')}
            {header('revision', msg('Revision'), 'documents-revision')}
            {header('pages', msg('Pages'), 'documents-pages')}
            {header('comments', msg('Comments'), 'documents-comments', msg('The comments you can see, on any revision. Open ones are not closed or void.'))}
            <th scope="col" className="documents-end">
              <span className="documents-sr">{msg('Actions')}</span>
            </th>
          </tr>
        </thead>
        {documents.map((document) => {
          const ids = (test: (fileId: string) => boolean) =>
            document.revisions
              .filter((r) => test(serverFileId({ documentId: document.id, revisionId: r.id })))
              .map((r) => r.id)
              .join(' ');
          const own = (id: string | null) => (id && document.revisions.some((r) => r.id === id) ? id : null);
          return (
            <DocumentRows
              key={document.id}
              {...shared}
              document={document}
              selected={selected.has(document.id)}
              expanded={expanded.has(document.id)}
              tabbed={ids((id) => tabbedFileIds.includes(id))}
              opening={ids((id) => openingFileIds.includes(id))}
              exporting={ids((id) => exportingFileId === id)}
              matching={own(matching)}
              carrying={own(carrying)}
              adding={adding?.documentId === document.id ? adding.label : null}
            />
          );
        })}
      </table>
    </div>
  );
}

import { msg } from '@nb/i18n';
import { useCallback, useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import type { ServerUser } from '../connect/client';
import type { ServerModeConfig } from '../connect/config';
import '../connect/connect.css';
import type { RegisterTemplate } from '../sheetsync/register';
import { formatLaneJoinNotice, listLaneNotices, type LaneJoinNotice } from './accessPreview';
import { AssignProjectAdminDialog } from './AssignProjectAdminDialog';
import { CreateSessionAction } from './CreateSessionAction';
import type { NamedRevision, DocumentSummary, RevisionTarget } from './documentsApi';
import type { OpenLocalDocument } from './localImport';
import { NotificationsPopover } from './NotificationsPopover';
import {
  notificationAction,
  peekNotificationTarget,
  requestNotificationTarget,
  resolveDocumentNotificationOpen,
  takeNotificationTarget,
  type NotificationTarget,
} from './notifications';
import type { UserNotification } from './notificationsApi';
import { ProcessSettingsPanel } from './ProcessSettingsPanel';
import { ProjectDocumentsPanel } from './ProjectDocumentsPanel';
import { ProjectHelpPanel } from './ProjectHelpPanel';
import { takeMembers } from './newProjectRequest';
import { ProjectMembersPanel, projectRoleLabel } from './ProjectMembersPanel';
import { ProjectRegisterPanel } from './ProjectRegisterPanel';
import type { ReviewDocument } from './ReviewDocument';
import { ReviewSessionsSection, type SessionFromSelection } from './ReviewSessionsSection';
import { canCreateReviewSession, hasReviewSessionFocus, requestReviewSessionFocus } from './reviewSessions';
import { rememberedSection, rememberSection, whereKey, type ProjectSection, staysOnPage } from './projectPlace';
import { useKeptScroll } from './useKeptPlace';
import { unlessUnsaved } from './unsavedProcess';
import { ScopeRevisionsPanel } from './ScopeRevisionsPanel';
import {
  askForProjectAdmin,
  canAssignProjectAdmin,
  describeListError,
  needsSideNotice,
  projectHasNoAdmin,
  projectNeedsSide,
  sessionStateLabel,
  viewTitle,
} from './serverText';
import { OVERVIEW, projectView } from './serverViews';
import type { ServerWorkspace } from './serverWorkspace';
import { useServerLabel } from './useServerGroups';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';
import { attempts, type Outcome } from '../connect/attempt';
import { Retry } from '../connect/Retry';
import { tryServer, worstOf } from './tryServer';
import { useServerName } from './useUnreachableText';

export interface ProjectHomeProps {
  config: ServerModeConfig;
  workspace: ServerWorkspace;
  /** Who is signed in. Mount with a key naming them and the project: what is read here is theirs. */
  user: ServerUser;
  projectId: string;
  /** The tab ids of the open documents, whose revisions are marked. */
  tabbedFileIds: readonly string[];
  /** Open local documents available to import with their live markups. */
  openLocalDocuments?: readonly OpenLocalDocument[];
  /** Opens a server document's revision in the viewer. */
  onOpenRevision: (target: RevisionTarget) => Promise<void> | void;
  onOpenSideBySide?: (left: NamedRevision, right: NamedRevision) => Promise<void>;
  /** Returns the open `ReviewDocument` for `documentId` if that document is already open in a tab. */
  getOpenReviewDocument?: (documentId: string) => ReviewDocument | null;
  /** Opens a working copy of a revision, from which a new one can be issued. */
  onMakeDerivedRevision?: (target: RevisionTarget) => Promise<void>;
  /** User-saved register templates for Excel register export. */
  registerTemplates?: readonly RegisterTemplate[];
  /** The id for the view's heading, which names it. */
  headingId: string;
}

/** Notifications after which this member may be allowed more, or less, than before. */
const RIGHTS_NOTICES: ReadonlySet<string> = new Set(['process_updated', 'member_role_changed', 'lane_join']);

/** One project's home in the main area: its documents and revisions, live register, review sessions and members. */
export function ProjectHome({ config, workspace, user, projectId, tabbedFileIds, openLocalDocuments = [], onOpenRevision, onOpenSideBySide, getOpenReviewDocument, onMakeDerivedRevision, registerTemplates = [], headingId }: ProjectHomeProps) {
  const { list, listing, listError, offline, refreshes, uploaded } = useServerWorkspace(workspace);
  const server = useServerLabel();
  const serverName = useServerName(workspace);
  const [membersOpen, setMembersOpen] = useState(false);
  const [assigningAdmin, setAssigningAdmin] = useState(false);
  const [accessError, setAccessError] = useState<string | null>(null);
  // Where they were, unless one of this project's review sessions is waiting to be shown.
  const where = { server: workspace.storageKey, userId: user.id, projectId };
  const [section, setSectionNow] = useState<ProjectSection>(() => (hasReviewSessionFocus(projectId) ? 'documents' : rememberedSection(where)));
  useEffect(() => rememberSection(where, section), [where.server, user.id, projectId, section]);
  // The register and the Process page hold edits, so every change of section asks first.
  const shown = useRef(section);
  shown.current = section;
  const setSection = useCallback((next: ProjectSection) => {
    if (next !== shown.current) unlessUnsaved(() => setSectionNow(next));
  }, []);
  const place = useRef<HTMLElement>(null);
  useKeptScroll(place, whereKey(where), section === 'register');
  const [helpAnchor, setHelpAnchor] = useState<string | null>(null);
  const [helpAnchorSeq, setHelpAnchorSeq] = useState(0);
  const openHelp = useCallback((anchor: string) => {
    setHelpAnchor(anchor);
    setHelpAnchorSeq((n) => n + 1);
    setSection('help');
  }, []);
  const [laneNotices, setLaneNotices] = useState<LaneJoinNotice[]>([]);
  const [dismissedNoticeIds, setDismissedNoticeIds] = useState<Set<string>>(() => new Set());
  const [notifRefreshKey, setNotifRefreshKey] = useState(0);
  const [sheetsConfirmed, setSheetsConfirmed] = useState(0);
  /** Goes up when what the reader may do may have changed, so the register asks again. */
  const [rightsKey, setRightsKey] = useState(0);
  const [projectDocuments, setProjectDocuments] = useState<DocumentSummary[]>(
    () => workspace.cachedDocuments(projectId) ?? [],
  );
  const [fromSelection, setFromSelection] = useState<SessionFromSelection | null>(null);
  const [sessionsUnsupported, setSessionsUnsupported] = useState(false);
  const documentsReload = useRef<(() => Promise<Outcome>) | null>(null);
  const sessionsReload = useRef<(() => Promise<Outcome>) | null>(null);
  /** A list that is on the page did not come when last read. */
  const [unread, setUnread] = useState({ documents: false, sessions: false });
  const documentsRead = useCallback((ok: boolean) => setUnread((u) => (u.documents === !ok ? u : { ...u, documents: !ok })), []);
  const sessionsRead = useCallback((ok: boolean) => setUnread((u) => (u.sessions === !ok ? u : { ...u, sessions: !ok })), []);
  const partFailed = unread.documents || unread.sessions;
  const refreshKey = `refresh:${workspace.storageKey}`;
  // Refresh's button forgets by itself only that the server was not reached. Once the lists that did
  // not come are here, an error it was answered with is no longer so either.
  const hadPartFailed = useRef(false);
  useEffect(() => {
    if (hadPartFailed.current && !partFailed && attempts.get(refreshKey)?.phase === 'failed') attempts.forget(refreshKey);
    hadPartFailed.current = partFailed;
  }, [partFailed, refreshKey]);
  const found = list?.projects.find((p) => p.id === projectId);
  // A server admin is listed projects they are not on; those have no documents or member pages.
  const project = found?.role ? found : null;
  const scopes = list?.sessions.filter((s) => s.projectId === projectId) ?? [];
  const about = project ? [project.number, project.description].filter(Boolean).join(' · ') : '';

  const activeProjectId = project?.id ?? null;
  const uploadCount = uploaded[projectId] ?? 0;

  useEffect(() => {
    if (!activeProjectId || offline) return;
    let live = true;
    void workspace
      .listDocuments(activeProjectId)
      .then((docs) => {
        if (live) setProjectDocuments(docs);
      })
      .catch(() => {
        // Non-blocking: ProjectDocumentsPanel shows any document list error.
      });
    return () => {
      live = false;
    };
  }, [activeProjectId, offline, workspace, refreshes, uploadCount, sheetsConfirmed]);

  const applyNotificationTarget = useCallback(
    (target: NotificationTarget) => {
      setAccessError(null);
      if (target.kind === 'review_session') {
        requestReviewSessionFocus(target.projectId, target.sessionId);
        setSection('documents');
      } else if (target.kind === 'process') {
        setSection('process');
      } else if (target.kind === 'members') {
        if (project?.role === 'project_admin') setMembersOpen(true);
        else setSection('documents');
      } else if (target.kind === 'document') {
        setSection('documents');
        void workspace
          .listDocuments(target.projectId)
          .then((fresh) => {
            setProjectDocuments(fresh);
            const outcome = resolveDocumentNotificationOpen(fresh, target.documentId, target.revisionId);
            if (outcome.status === 'ready') {
              void onOpenRevision({
                projectId: target.projectId,
                documentId: target.documentId,
                revisionId: outcome.revisionId,
              });
            } else {
              setAccessError(outcome.message);
            }
          })
          .catch(() => {
            setAccessError(msg('Could not open this document right now.'));
          });
      } else {
        setSection('documents');
      }
    },
    [onOpenRevision, project?.role, workspace],
  );

  const handleOpenNotification = useCallback(
    (item: UserNotification, opened: () => void) => {
      const action = notificationAction(item);
      if (!action) return;
      const go = () => {
        opened();
        if (action.target.projectId === projectId) {
          applyNotificationTarget(action.target);
        } else {
          if (action.target.kind === 'review_session') {
            requestReviewSessionFocus(action.target.projectId, action.target.sessionId);
          } else if (action.target.kind !== 'project') {
            requestNotificationTarget(action.target);
          }
          workspace.showView(projectView(action.target.projectId));
        }
      };
      // What stays on the section shown, or opens over it, loses nothing. Anything else is asked
      // about before the first step, so that nothing happens after "Stay".
      if (staysOnPage(shown.current, action.target, projectId, project?.role === 'project_admin')) go();
      else unlessUnsaved(go);
    },
    [applyNotificationTarget, project?.role, projectId, workspace],
  );

  useEffect(() => {
    if (!activeProjectId) return;
    if (takeMembers(activeProjectId)) setMembersOpen(true);
    const peeked = peekNotificationTarget(activeProjectId);
    if (!peeked) return;
    if (peeked.kind === 'document' && projectDocuments.length === 0) return;
    const pending = takeNotificationTarget(activeProjectId);
    if (pending) applyNotificationTarget(pending);
  }, [activeProjectId, applyNotificationTarget, projectDocuments.length]);

  const loadLaneNotices = useCallback(async (isCancelled?: () => boolean) => {
    if (!activeProjectId || offline) {
      setLaneNotices([]);
      return;
    }
    try {
      const notices = await listLaneNotices(activeProjectId, workspace.authenticatedFetch());
      if (!isCancelled?.()) {
        setLaneNotices(notices);
      }
    } catch {
      // Non-blocking: ignore transient errors fetching optional lane join notices.
    }
  }, [activeProjectId, offline, workspace]);

  useEffect(() => {
    let cancelled = false;
    setLaneNotices([]);
    void loadLaneNotices(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadLaneNotices]);

  const visibleLaneNotices = laneNotices.filter((n) => !dismissedNoticeIds.has(n.id));

  const refresh = () => {
    setAccessError(null);
    void loadLaneNotices();
    setNotifRefreshKey((k) => k + 1);
    return tryServer(workspace, 'refresh').then(async (outcome) => {
      if (outcome !== 'connected') return outcome;
      // Whichever of the two lists is on the page is read, and Refresh worked only if both came.
      const read = await Promise.all([documentsReload.current?.() ?? outcome, sessionsReload.current?.() ?? outcome]);
      return worstOf(read);
    });
  };

  return (
    <>
      <nav ref={place} className="server-view-back" aria-label={msg('Back')}>
        <button type="button" className="link" onClick={() => workspace.showView(OVERVIEW)}>
          {msg('All projects')}
        </button>
      </nav>
      <header className="server-view-header">
        <div>
          <h1 id={headingId}>{viewTitle(projectView(projectId), list?.projects)}</h1>
          {server && <p className="connect-muted server-view-about">{msg('On {server}', { server })}</p>}
          {about && <p className="connect-muted server-view-about">{about}</p>}
        </div>
        <div className="server-view-actions">
          {project?.role && <span className="connect-pill">{projectRoleLabel(project.role)}</span>}
          {project?.role === 'project_admin' && (
            <button
              type="button"
              className="btn"
              aria-haspopup="dialog"
              disabled={!!offline}
              onClick={() => {
                setAccessError(null);
                setMembersOpen(true);
              }}
            >
              {msg('Members')}
            </button>
          )}
          <NotificationsPopover
            getFetch={() => workspace.authenticatedFetch()}
            offline={!!offline}
            currentUserId={user.id}
            refreshKey={notifRefreshKey}
            onActivity={(changed) => {
              if (!changed.some((n) => n.projectId === projectId)) return;
              // The register's cells follow the rules, even while one of them has the focus.
              if (changed.some((n) => n.projectId === projectId && RIGHTS_NOTICES.has(n.kind))) setRightsKey((k) => k + 1);
              // Reading the documents again moves nothing in hand: ticks, scroll, focus and what is typed stay.
              void documentsReload.current?.();
              // Do not disturb an open dialog or someone typing in a field.
              if (membersOpen || assigningAdmin || fromSelection) return;
              const activeTag = document.activeElement?.tagName;
              if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
              void sessionsReload.current?.();
              void loadLaneNotices();
              void workspace
                .listDocuments(projectId)
                .then((docs) => setProjectDocuments(docs))
                .catch(() => {});
            }}
            onOpenNotification={handleOpenNotification}
          />
          <Retry
            attemptKey={refreshKey}
            server={serverName}
            label={msg('Refresh')}
            busyLabel={msg('Refreshing…')}
            done={msg('Refreshed from {server}.', { server: serverName })}
            reachable={!offline && !partFailed}
            work={refresh}
          />
        </div>
      </header>
      {!!listError && (
        <div className="connect-error" role="alert">
          {describeListError(listError)}
        </div>
      )}
      {accessError && (
        <div className="connect-error" role="alert">
          {accessError}
        </div>
      )}
      {!project ? (
        // Until the list has arrived, or while it is read again, the project may yet be in it.
        listing ? (
          <p className="connect-muted">{msg('Loading…')}</p>
        ) : (
          list && (
            <p className="connect-muted">
              {found ? msg('You are not a member of this project.') : msg('Project not found or you no longer have access.')}
            </p>
          )
        )
      ) : (
        <>
          {projectHasNoAdmin(project) && list && (
            <div className="project-home-notice" role="status">
              {canAssignProjectAdmin(project) ? (
                <>
                  <span>{msg('This project has no admin.')}</span>
                  <button
                    type="button"
                    className="btn small"
                    aria-haspopup="dialog"
                    disabled={!!offline}
                    onClick={() => setAssigningAdmin(true)}
                  >
                    {msg('Assign admin')}
                  </button>
                </>
              ) : (
                <span>{askForProjectAdmin(list)}</span>
              )}
            </div>
          )}
          {projectNeedsSide(project) && (
            <div className="project-home-notice" role="status">
              <span>{needsSideNotice(project)}</span>
              {project.role === 'project_admin' && section !== 'process' && (
                <button type="button" className="btn small" onClick={() => setSection('process')}>
                  {msg('Open Process')}
                </button>
              )}
            </div>
          )}
          {visibleLaneNotices.length > 0 && (
            <ul className="lane-notices" aria-label={visibleLaneNotices.every((n) => n.singleSide) ? msg('Membership notices') : msg('Side membership notices')}>
              {visibleLaneNotices.map((notice) => (
                <li key={notice.id} className="lane-notice-item">
                  <span>{formatLaneJoinNotice(notice)}</span>
                  <button
                    type="button"
                    className="btn small flat"
                    aria-label={msg('Dismiss notice')}
                    onClick={() =>
                      setDismissedNoticeIds((prev) => {
                        const next = new Set(prev);
                        next.add(notice.id);
                        return next;
                      })
                    }
                  >
                    {msg('Dismiss')}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="server-project-tabs" role="tablist" aria-label={msg('Project sections')}>
            <button
              type="button"
              role="tab"
              className={section === 'documents' ? 'server-project-tab is-active' : 'server-project-tab'}
              aria-selected={section === 'documents'}
              onClick={() => setSection('documents')}
            >
              {msg('Documents')}
            </button>
            <button
              type="button"
              role="tab"
              className={section === 'register' ? 'server-project-tab is-active' : 'server-project-tab'}
              aria-selected={section === 'register'}
              onClick={() => setSection('register')}
            >
              {msg('Register')}
            </button>
            <button
              type="button"
              role="tab"
              className={section === 'process' ? 'server-project-tab is-active' : 'server-project-tab'}
              aria-selected={section === 'process'}
              onClick={() => setSection('process')}
            >
              {msg('Process')}
            </button>
            <button
              type="button"
              role="tab"
              className={section === 'help' ? 'server-project-tab is-active' : 'server-project-tab'}
              aria-selected={section === 'help'}
              onClick={() => {
                setHelpAnchor(null);
                setSection('help');
              }}
            >
              {msg('Help')}
            </button>
          </div>
          {section === 'help' ? (
            <section className="server-view-section">
              <ProjectHelpPanel anchor={helpAnchor} anchorSeq={helpAnchorSeq} />
            </section>
          ) : section === 'process' ? (
            <section className="server-view-section">
              <h2>{msg('Review process')}</h2>
              <ProcessSettingsPanel key={project.id} projectId={project.id} getFetch={() => workspace.authenticatedFetch()} onOpenHelp={openHelp} />
            </section>
          ) : section === 'register' ? (
            <section className="server-view-section">
              <h2>{msg('Comment register')}</h2>
              <ProjectRegisterPanel
                key={project.id}
                workspace={workspace}
                project={project}
                registerTemplates={registerTemplates}
                onOpenRevision={onOpenRevision}
                getOpenReviewDocument={getOpenReviewDocument}
                onOpenHelp={openHelp}
                rightsKey={rightsKey}
              />
            </section>
          ) : (
            <>
              <section className="server-view-section">
                <h2>{msg('Documents')}</h2>
                <ProjectDocumentsPanel
                  reloadRef={documentsReload}
                  onRead={documentsRead}
                  workspace={workspace}
                  project={project}
                  tabbedFileIds={tabbedFileIds}
                  openLocalDocuments={openLocalDocuments}
                  onOpenRevision={onOpenRevision}
                  onOpenSideBySide={onOpenSideBySide}
                  onSheetsConfirmed={() => setSheetsConfirmed((n) => n + 1)}
                  onMakeDerivedRevision={onMakeDerivedRevision}
                  selectionActions={
                    canCreateReviewSession(project.role)
                      ? (documents, clear) => (
                          <CreateSessionAction
                            documents={documents}
                            offline={!!offline}
                            olderServer={sessionsUnsupported}
                            onCreate={() => setFromSelection({ documents, done: clear })}
                          />
                        )
                      : undefined
                  }
                />
              </section>
              <ReviewSessionsSection
                server={serverName}
                reloadRef={sessionsReload}
                isOffline={() => !!workspace.getSnapshot().offline}
                onRead={sessionsRead}
                projectId={project.id}
                projectName={project.name}
                role={project.role!}
                currentUserId={user.id}
                documents={projectDocuments}
                getFetch={() => workspace.authenticatedFetch()}
                offline={!!offline}
                // Each of these only goes up, so their sum changes whenever one does.
                refreshKey={refreshes + notifRefreshKey + uploadCount + sheetsConfirmed}
                fromSelection={fromSelection}
                onFromSelectionClosed={() => setFromSelection(null)}
                onUnsupported={setSessionsUnsupported}
                onOpenRevision={onOpenRevision}
              />
              {scopes.length > 0 && (
                <section className="server-view-section server-sessions">
                  <h2>{msg('Included revisions')}</h2>
                  <ul aria-label={msg('Included revisions in {name}', { name: project.name })}>
                    {scopes.map((s) => (
                      <li key={s.id}>
                        <span className="rc-name" title={s.name}>
                          {s.name}
                        </span>
                        <span className="connect-pill">{sessionStateLabel(s.state)}</span>
                        <ScopeRevisionsPanel
                          projectId={project.id}
                          scopeId={s.id}
                          open={s.state === null || s.state === 'open'}
                          getFetch={() => workspace.authenticatedFetch()}
                          offline={!!offline}
                          changes={`${refreshes}:${uploaded[project.id] ?? 0}:${sheetsConfirmed}`}
                        />
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </>
      )}
      {membersOpen &&
        project &&
        createPortal(
          <Dialog title={msg('Members')} className="wide server-members-dialog" onClose={() => setMembersOpen(false)}>
            <ProjectMembersPanel
              client={workspace.client}
              getFetch={() => workspace.authenticatedFetch()}
              project={project}
              currentUserId={user.id}
              // Invitation links name where a hosted server is now.
              serverOrigin={workspace.remoteServer?.origin ?? config.origin}
              hosted={
                workspace.storageKey.startsWith('host:')
                  ? { storageKey: workspace.storageKey, configured: config.host, fetch: (path) => workspace.fetch(path) }
                  : null
              }
              onProjectAccessLost={(message) => {
                setMembersOpen(false);
                setAccessError(message ?? null);
                void workspace.refresh();
              }}
            />
          </Dialog>,
          document.body,
        )}
      {assigningAdmin && project && (
        <AssignProjectAdminDialog
          key={project.id}
          client={workspace.client}
          project={project}
          onAssigned={() => {
            setAssigningAdmin(false);
            refresh();
          }}
          onClose={() => setAssigningAdmin(false)}
          onRefused={() => void workspace.refresh()}
        />
      )}
    </>
  );
}

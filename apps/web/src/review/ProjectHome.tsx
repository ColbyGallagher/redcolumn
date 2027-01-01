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
import type { NamedRevision, RevisionTarget } from './documentsApi';
import type { OpenLocalDocument } from './localImport';
import { NotificationsPopover } from './NotificationsPopover';
import { ProcessSettingsPanel } from './ProcessSettingsPanel';
import { ProjectDocumentsPanel } from './ProjectDocumentsPanel';
import { ProjectHelpPanel } from './ProjectHelpPanel';
import { takeMembers } from './newProjectRequest';
import { ProjectMembersPanel, projectRoleLabel } from './ProjectMembersPanel';
import { ProjectRegisterPanel } from './ProjectRegisterPanel';
import { ScopeRevisionsPanel } from './ScopeRevisionsPanel';
import { unlessUnsaved } from './unsavedProcess';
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
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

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
  /** Opens a working copy of a revision, from which a new one can be issued. */
  onMakeDerivedRevision?: (target: RevisionTarget) => Promise<void>;
  /** User-saved register templates for Excel register export. */
  registerTemplates?: readonly RegisterTemplate[];
  /** The id for the view's heading, which names it. */
  headingId: string;
}

/** One project's home in the main area: its documents and revisions, live register, review sessions and members. */
export function ProjectHome({ config, workspace, user, projectId, tabbedFileIds, openLocalDocuments = [], onOpenRevision, onOpenSideBySide, onMakeDerivedRevision, registerTemplates = [], headingId }: ProjectHomeProps) {
  const { list, listing, listError, offline, refreshes, uploaded } = useServerWorkspace(workspace);
  const [membersOpen, setMembersOpen] = useState(false);
  const [assigningAdmin, setAssigningAdmin] = useState(false);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [section, setSectionNow] = useState<'documents' | 'register' | 'process' | 'help'>('documents');
  const [helpAnchor, setHelpAnchor] = useState<string | null>(null);
  const [helpAnchorSeq, setHelpAnchorSeq] = useState(0);
  // The Process page holds edits, so every change of section asks first.
  const shown = useRef(section);
  shown.current = section;
  const setSection = useCallback((next: 'documents' | 'register' | 'process' | 'help') => {
    if (next !== shown.current) unlessUnsaved(() => setSectionNow(next));
  }, []);
  const openHelp = useCallback(
    (anchor: string) => {
      setHelpAnchor(anchor);
      setHelpAnchorSeq((n) => n + 1);
      setSection('help');
    },
    [setSection],
  );
  const [laneNotices, setLaneNotices] = useState<LaneJoinNotice[]>([]);
  const [dismissedNoticeIds, setDismissedNoticeIds] = useState<Set<string>>(() => new Set());
  const [notifRefreshKey, setNotifRefreshKey] = useState(0);
  const [sheetsConfirmed, setSheetsConfirmed] = useState(0);
  const found = list?.projects.find((p) => p.id === projectId);
  // A server admin is listed projects they are not on; those have no documents or member pages.
  const project = found?.role ? found : null;
  const sessions = list?.sessions.filter((s) => s.projectId === projectId) ?? [];
  const about = project ? [project.number, project.description].filter(Boolean).join(' · ') : '';

  const activeProjectId = project?.id ?? null;

  useEffect(() => {
    if (activeProjectId && takeMembers(activeProjectId)) setMembersOpen(true);
  }, [activeProjectId]);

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
    void workspace.refreshAll();
    void loadLaneNotices();
    setNotifRefreshKey((k) => k + 1);
  };

  return (
    <>
      <nav className="server-view-back" aria-label={msg('Back')}>
        <button type="button" className="link" onClick={() => workspace.showView(OVERVIEW)}>
          {msg('All projects')}
        </button>
      </nav>
      <header className="server-view-header">
        <div>
          <h1 id={headingId}>{viewTitle(projectView(projectId), list?.projects)}</h1>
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
          <NotificationsPopover getFetch={() => workspace.authenticatedFetch()} offline={!!offline} refreshKey={notifRefreshKey} />
          <button type="button" className="btn" onClick={refresh}>
            {msg('Refresh')}
          </button>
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
            <ul className="lane-notices" aria-label={msg('Side membership notices')}>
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
              />
            </section>
          ) : (
            <>
              <section className="server-view-section">
                <h2>{msg('Documents')}</h2>
                <ProjectDocumentsPanel
                  workspace={workspace}
                  project={project}
                  tabbedFileIds={tabbedFileIds}
                  openLocalDocuments={openLocalDocuments}
                  onOpenRevision={onOpenRevision}
                  onOpenSideBySide={onOpenSideBySide}
                  onSheetsConfirmed={() => setSheetsConfirmed((n) => n + 1)}
                  onMakeDerivedRevision={onMakeDerivedRevision}
                />
              </section>
              <section className="server-view-section server-sessions">
                <h2>{msg('Review sessions')}</h2>
                {sessions.length === 0 ? (
                  <p className="connect-muted">{msg('No review sessions yet.')}</p>
                ) : (
                  <ul aria-label={msg('Review sessions in {name}', { name: project.name })}>
                    {sessions.map((s) => (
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
                )}
              </section>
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

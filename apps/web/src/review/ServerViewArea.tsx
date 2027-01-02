import { msg } from '@nb/i18n';
import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import type { ServerModeConfig } from '../connect/config';
import '../connect/connect.css';
import type { RegisterTemplate } from '../sheetsync/register';
import type { NamedRevision, RevisionTarget } from './documentsApi';
import type { OpenLocalDocument } from './localImport';
import type { ReviewDocument } from './ReviewDocument';
import { OfflineNotice } from './OfflineNotice';
import { ProjectHome } from './ProjectHome';
import { ProjectsOverview } from './ProjectsOverview';
import { viewTitle } from './serverText';
import type { ServerView } from './serverViews';
import { serverWorkspace, type ServerWorkspace } from './serverWorkspace';
import { SignInPrompt } from './SignInPrompt';
import { useServerWorkspace } from './useServerWorkspace';
import { useServerName, useUnreachableText } from './useUnreachableText';
import './review.css';
import { Retry } from '../connect/Retry';
import { tryServer } from './tryServer';

export interface ServerViewAreaProps {
  config: ServerModeConfig;
  /** The view in front. Mount with `key={viewKey(view)}`. */
  view: ServerView;
  tabbedFileIds: readonly string[];
  openLocalDocuments?: readonly OpenLocalDocument[];
  onOpenRevision: (target: RevisionTarget) => Promise<void> | void;
  onOpenSideBySide?: (left: NamedRevision, right: NamedRevision) => Promise<void>;
  getOpenReviewDocument?: (documentId: string) => ReviewDocument | null;
  onMakeDerivedRevision?: (target: RevisionTarget) => Promise<void>;
  registerTemplates?: readonly RegisterTemplate[];
  workspace?: ServerWorkspace;
}

/** Keys a page or a control uses, which the app's own shortcuts must leave alone here. */
const PAGE_KEYS = new Set([' ', 'Enter', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

const keepPageKeys = (e: KeyboardEvent) => {
  if (!e.ctrlKey && !e.metaKey && !e.altKey && PAGE_KEYS.has(e.key)) e.stopPropagation();
};

/**
 * The overview or a project's view, where documents are otherwise shown. It takes the focus as it
 * appears, so the keyboard carries on from here.
 */
export function ServerViewArea({ config, view, tabbedFileIds, openLocalDocuments = [], onOpenRevision, onOpenSideBySide, getOpenReviewDocument, onMakeDerivedRevision, registerTemplates = [], workspace = serverWorkspace }: ServerViewAreaProps) {
  const { phase, user, list } = useServerWorkspace(workspace);
  const unreachable = useUnreachableText(workspace);
  const serverName = useServerName(workspace);
  const headingId = useId();
  const area = useRef<HTMLElement>(null);

  useEffect(() => {
    area.current?.focus({ preventScroll: true });
    void workspace.activate();
  }, [workspace]);

  // The sign-in form goes as someone signs in with it: the keyboard carries on from here again.
  const signedInHere = useRef(false);
  useEffect(() => {
    if (phase !== 'signed-in' || !signedInHere.current) return;
    signedInHere.current = false;
    area.current?.focus({ preventScroll: true });
  }, [phase]);

  return (
    <section ref={area} className="server-view" tabIndex={-1} aria-labelledby={headingId} onKeyDown={keepPageKeys}>
      <div className="server-view-body">
        <OfflineNotice workspace={workspace} />
        {phase === 'signed-in' && user ? (
          // Keyed by person, so nothing read for one is shown to another.
          view.kind === 'projects' ? (
            <ProjectsOverview key={user.id} workspace={workspace} userId={user.id} headingId={headingId} />
          ) : (
            <ProjectHome
              key={`${user.id}:${view.projectId}`}
              config={config}
              workspace={workspace}
              user={user}
              projectId={view.projectId}
              tabbedFileIds={tabbedFileIds}
              openLocalDocuments={openLocalDocuments}
              onOpenRevision={onOpenRevision}
              onOpenSideBySide={onOpenSideBySide}
              getOpenReviewDocument={getOpenReviewDocument}
              onMakeDerivedRevision={onMakeDerivedRevision}
              registerTemplates={registerTemplates}
              headingId={headingId}
            />
          )
        ) : (
          <>
            <header className="server-view-header">
              <h1 id={headingId}>{viewTitle(view, list?.projects)}</h1>
            </header>
            {phase === 'unreachable' ? (
              <>
                <div className="server-view-actions">
                  <Retry attemptKey={workspace.storageKey} server={serverName} label={msg('Try again')} standing={unreachable} work={() => tryServer(workspace, 'refresh')} />
                </div>
              </>
            ) : phase === 'signed-out' ? (
              <SignInPrompt
                config={config}
                workspace={workspace}
                onSignedIn={() => {
                  signedInHere.current = true;
                }}
              />
            ) : (
              <p className="connect-muted">{msg('Connecting to server…')}</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

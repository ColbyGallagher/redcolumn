import { msg } from '@nb/i18n';
import { useEffect, useState, type ReactNode } from 'react';
import '../connect/connect.css';
import { onDesktopServerChanged } from '../connect/desktopServer';
import { onJoinChanged, requestJoin } from '../connect/joinRequest';
import { ReloadNotice } from '../connect/ReloadNotice';
import { desktop as bridge } from '../desktop/host';
import { DesktopOnlyNotice } from '../components/studio/DesktopOnlyNotice';
import type { AppConfig } from '../connect/config';
import type { UnsentWork } from './serverText';
import { projectsTabSections } from './projectsTabSections';
import { ServerProjects } from './ServerProjects';
import { ServerSwitch } from './ServerSwitch';
import { HostEntry } from '../hosting/HostEntry';

interface Props {
  config: AppConfig;
  desktop: boolean;
  /** The OneDrive and folder Projects panel, mounted only where it can work. */
  projects: ReactNode;
  /** What the server documents open in the app have that the server has not confirmed. */
  unsentChanges?: () => Pick<UnsentWork, 'changes' | 'onlyInWindow'>;
}

/** Whether a server has been added that this window may not connect to yet. */
function useNeedsReload(inApp: boolean): boolean {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const servers = inApp ? bridge()?.servers : undefined;
    if (!servers) return;
    let live = true;
    const look = () =>
      void servers.list().then(
        (state) => live && setWaiting(state.servers.some((s) => s.needsReload)),
        () => undefined,
      );
    look();
    const offs = [onJoinChanged(look), onDesktopServerChanged(look)];
    return () => {
      live = false;
      offs.forEach((off) => off());
    };
  }, [inApp]);
  return waiting;
}

/** The Projects side panel: the server's projects, or the Projects in shared folders. */
export function ProjectsTab({ config, desktop, projects, unsentChanges }: Props) {
  const sections = projectsTabSections({ serverMode: config.mode === 'server', desktop });
  const server = sections.server && config.mode === 'server' ? <ServerProjects config={config} unsentChanges={unsentChanges} /> : null;
  const local = sections.local === 'projects' ? projects : sections.local === 'desktop-only' ? <DesktopOnlyNotice kind="projects" /> : null;
  // `projectsTabSections` gives one section or the other, which is the side panel's content itself,
  // sized and scrolled by the panel. For the desktop app to reach a server it would have to give
  // both, and they would need a wrapper here that shares the panel's height between them.
  // Joining a colleague's is offered above the folder Projects with no server chosen, and below the
  // server's with one: a person given a link must find it, whatever state that server is in.
  const join = desktop && bridge()?.join && (
    <button type="button" className="btn small" onClick={requestJoin}>
      {msg('Join a Shared Workspace…')}
    </button>
  );
  const waiting = useNeedsReload(desktop);
  return (
    <>
      {waiting && (
        <div className="projects-tab-join">
          <ReloadNotice />
        </div>
      )}
      {/* With no server chosen, this computer can become one. */}
      {!server && <HostEntry />}
      {!server && join && <div className="projects-tab-join">{join}</div>}
      {!server && local === null && <p className="projects-tab-none">{msg('Projects are made on a server. Start hosting on this computer, or join a shared workspace.')}</p>}
      {server ?? local}
      {server && desktop && (
        <div className="projects-tab-more">
          <ServerSwitch />
          {join}
          <HostEntry />
        </div>
      )}
    </>
  );
}

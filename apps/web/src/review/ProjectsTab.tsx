import { msg } from '@nb/i18n';
import { useEffect, useState, type ReactNode } from 'react';
import '../connect/connect.css';
import { openServerChooser } from '../connect/chooserRequest';
import { onDesktopServerChanged } from '../connect/desktopServer';
import { onJoinChanged, requestJoin } from '../connect/joinRequest';
import { ReloadNotice } from '../connect/ReloadNotice';
import { desktop as bridge } from '../desktop/host';
import { DesktopOnlyNotice } from '../components/studio/DesktopOnlyNotice';
import type { AppConfig } from '../connect/config';
import type { UnsentWork } from './serverText';
import { projectsTabSections } from './projectsTabSections';
import { useServerDirectory } from './serverDirectory';
import { keyOfServer } from './serverGroups';
import { ServerProjects } from './ServerProjects';
import { ServerSwitch } from './ServerSwitch';
import { useOwnServerReload } from './useOwnServerReload';
import { HostEntry } from '../hosting/HostEntry';

interface Props {
  config: AppConfig;
  desktop: boolean;
  /** The OneDrive and folder Projects panel, mounted only where it can work. */
  projects: ReactNode;
  /** What the server documents open in the app have that the server has not confirmed. */
  unsentChanges?: () => Pick<UnsentWork, 'changes' | 'onlyInWindow'>;
  /** The hosting window is open: the page is not to be loaded again behind it. */
  hosting?: boolean;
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
export function ProjectsTab({ config, desktop, projects, unsentChanges, hosting = false }: Props) {
  const sections = projectsTabSections({ serverMode: config.mode === 'server', desktop });
  const { servers, own } = useServerDirectory();
  const selectedHere = sections.server && config.mode === 'server';
  // With servers listed and none selected, they are still shown: each can be opened or created on.
  const listed = desktop && servers.length > 0;
  const server =
    selectedHere || listed ? <ServerProjects config={config.mode === 'server' ? config : null} unsentChanges={unsentChanges} /> : null;
  const local = sections.local === 'projects' ? projects : sections.local === 'desktop-only' ? <DesktopOnlyNotice kind="projects" /> : null;
  // Joining a colleague's is offered above the folder Projects with no server, and below the servers'
  // with one: a person given a link must find it, whatever state those servers are in.
  const join = desktop && bridge()?.join && (
    <button type="button" className="btn small" onClick={requestJoin}>
      {msg('Join a Shared Workspace…')}
    </button>
  );
  const waiting = useNeedsReload(desktop);
  useOwnServerReload(!hosting);
  // This computer's own server has the way to manage hosting in its group.
  const ownListed = own !== null && servers.some((s) => keyOfServer(s) === own);
  const more = (
    <div className="projects-tab-more">
      {listed && (
        <button type="button" className="btn small" onClick={openServerChooser}>
          {msg('Choose a server…')}
        </button>
      )}
      {selectedHere && <ServerSwitch />}
      {join}
      {!ownListed && <HostEntry />}
    </div>
  );
  return (
    <>
      {waiting && (
        <div className="projects-tab-join">
          <ReloadNotice />
        </div>
      )}
      {/* With no server, this computer can become one. */}
      {!server && <HostEntry />}
      {!server && join && <div className="projects-tab-join">{join}</div>}
      {!server && local === null && <p className="projects-tab-none">{msg('Projects are made on a server. Start hosting on this computer, or join a shared workspace.')}</p>}
      {server ? (
        config.mode === 'server' ? (
          server
        ) : (
          // Servers listed and none chosen: theirs, then what is in shared folders.
          <div className="projects-tab-both">
            {server}
            {local}
          </div>
        )
      ) : (
        local
      )}
      {/* Outside what scrolls, so joining and choosing stay in view however long the lists are. */}
      {server && desktop && more}
    </>
  );
}

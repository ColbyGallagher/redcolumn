import type { ReactNode } from 'react';
import { DesktopOnlyNotice } from '../components/studio/DesktopOnlyNotice';
import type { AppConfig } from '../connect/config';
import { projectsTabSections } from './projectsTabSections';
import { ServerProjects, type ServerProjectsProps } from './ServerProjects';

interface Props extends Pick<ServerProjectsProps, 'activeFileId' | 'onOpenRevision'> {
  config: AppConfig;
  desktop: boolean;
  /** The OneDrive and folder Projects panel, mounted only where it can work. */
  projects: ReactNode;
}

/** The Projects side panel: the server's projects, the Projects in shared folders, or both. */
export function ProjectsTab({ config, desktop, projects, activeFileId, onOpenRevision }: Props) {
  const sections = projectsTabSections({ serverMode: config.mode === 'server', desktop });
  const server =
    sections.server && config.mode === 'server' ? (
      <ServerProjects config={config} activeFileId={activeFileId} onOpenRevision={onOpenRevision} />
    ) : null;
  const local = sections.local === 'projects' ? projects : sections.local === 'desktop-only' ? <DesktopOnlyNotice kind="projects" /> : null;
  // A section on its own is the side panel's content itself, which the panel sizes and scrolls.
  if (server && local) {
    return (
      <div className="projects-tab-sections">
        {server}
        {local}
      </div>
    );
  }
  return <>{server ?? local}</>;
}

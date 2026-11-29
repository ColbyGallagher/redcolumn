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

/** The Projects side panel: the server's projects, or the Projects in shared folders. */
export function ProjectsTab({ config, desktop, projects, activeFileId, onOpenRevision }: Props) {
  const sections = projectsTabSections({ serverMode: config.mode === 'server', desktop });
  const server =
    sections.server && config.mode === 'server' ? (
      <ServerProjects config={config} activeFileId={activeFileId} onOpenRevision={onOpenRevision} />
    ) : null;
  const local = sections.local === 'projects' ? projects : sections.local === 'desktop-only' ? <DesktopOnlyNotice kind="projects" /> : null;
  // `projectsTabSections` gives one section or the other, which is the side panel's content itself,
  // sized and scrolled by the panel. For the desktop app to reach a server it would have to give
  // both, and they would need a wrapper here that shares the panel's height between them.
  return <>{server ?? local}</>;
}

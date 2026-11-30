import type { ReactNode } from 'react';
import { DesktopOnlyNotice } from '../components/studio/DesktopOnlyNotice';
import type { AppConfig } from '../connect/config';
import { projectsTabSections } from './projectsTabSections';
import { ServerProjects } from './ServerProjects';

interface Props {
  config: AppConfig;
  desktop: boolean;
  /** The OneDrive and folder Projects panel, mounted only where it can work. */
  projects: ReactNode;
  /** Whether a server document open in the app has changes the server has not confirmed. */
  hasUnsentChanges?: () => boolean;
}

/** The Projects side panel: the server's projects, or the Projects in shared folders. */
export function ProjectsTab({ config, desktop, projects, hasUnsentChanges }: Props) {
  const sections = projectsTabSections({ serverMode: config.mode === 'server', desktop });
  const server = sections.server && config.mode === 'server' ? <ServerProjects config={config} hasUnsentChanges={hasUnsentChanges} /> : null;
  const local = sections.local === 'projects' ? projects : sections.local === 'desktop-only' ? <DesktopOnlyNotice kind="projects" /> : null;
  // `projectsTabSections` gives one section or the other, which is the side panel's content itself,
  // sized and scrolled by the panel. For the desktop app to reach a server it would have to give
  // both, and they would need a wrapper here that shares the panel's height between them.
  return <>{server ?? local}</>;
}

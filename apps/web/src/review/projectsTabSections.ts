/** What the Projects side panel is made of. */
export interface ProjectsTabSections {
  /** The projects on the redcolumn server the app is served by. */
  server: boolean;
  /** OneDrive and folder Projects, or the notice that they need the desktop app. */
  local: 'projects' | 'desktop-only' | null;
}

export function projectsTabSections({ serverMode, desktop }: { serverMode: boolean; desktop: boolean }): ProjectsTabSections {
  if (desktop) return { server: serverMode, local: 'projects' };
  return serverMode ? { server: true, local: null } : { server: false, local: 'desktop-only' };
}

/** What the Projects side panel is made of. */
export interface ProjectsTabSections {
  /** The projects on the redcolumn server the app is served by. */
  server: boolean;
  /** OneDrive and folder Projects, or the notice that they need the desktop app. */
  local: 'projects' | 'desktop-only' | null;
}

export function projectsTabSections({ serverMode, desktop }: { serverMode: boolean; desktop: boolean }): ProjectsTabSections {
  // The desktop app has no way to reach a server, so it has no server section.
  if (desktop) return { server: false, local: 'projects' };
  return serverMode ? { server: true, local: null } : { server: false, local: 'desktop-only' };
}

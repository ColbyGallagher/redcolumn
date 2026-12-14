/** What the Projects side panel is made of. */
export interface ProjectsTabSections {
  /** The projects on the redcolumn server the app is served by. */
  server: boolean;
  /** OneDrive, SharePoint, Dropbox and folder Projects, or the notice that they need the desktop app. */
  local: 'projects' | 'desktop-only' | null;
}

/** `cloud`: a cloud drive (OneDrive sharing or Dropbox) is set up, so the browser can keep Projects there too. */
export function projectsTabSections({ serverMode, desktop, cloud = false }: { serverMode: boolean; desktop: boolean; cloud?: boolean }): ProjectsTabSections {
  if (desktop) return { server: serverMode, local: 'projects' };
  if (serverMode) return { server: true, local: null };
  return { server: false, local: cloud ? 'projects' : 'desktop-only' };
}

/** Asks the projects overview for its new-project form, and the project made for its members. */
let wanted: { thenInvite: boolean } | null = null;
let membersOf: string | null = null;
const listeners = new Set<() => void>();

export function requestNewProject(thenInvite: boolean): void {
  wanted = { thenInvite };
  for (const listener of [...listeners]) listener();
}

/** The request, once; null when there is none. */
export function takeNewProject(): { thenInvite: boolean } | null {
  const request = wanted;
  wanted = null;
  return request;
}

export function onNewProjectRequested(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function requestMembers(projectId: string): void {
  membersOf = projectId;
}

/** Whether this project's members were asked for, once. */
export function takeMembers(projectId: string): boolean {
  if (membersOf !== projectId) return false;
  membersOf = null;
  return true;
}

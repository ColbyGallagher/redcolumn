/** Asks the app shell for the Join a Shared Workspace dialog, from places that have no other way to it. */
const listeners = new Set<() => void>();

export function requestJoin(): void {
  for (const listener of [...listeners]) listener();
}

export function onJoinRequested(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const changeListeners = new Set<() => void>();

/** Told when a join moves on, after which a server may have been added. */
export function joinChanged(): void {
  for (const listener of [...changeListeners]) listener();
}

export function onJoinChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => void changeListeners.delete(listener);
}

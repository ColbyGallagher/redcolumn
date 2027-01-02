// Asks for the list of servers to choose from (ServerChooser.tsx).
const listeners = new Set<() => void>();

export function openServerChooser(): void {
  for (const listener of [...listeners]) listener();
}

export function onServerChooserRequested(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

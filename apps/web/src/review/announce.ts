// A short line to show wherever the person is, such as which server a new project was made on.
const listeners = new Set<(text: string) => void>();

export function announce(text: string): void {
  for (const listener of [...listeners]) listener(text);
}

export function onAnnounced(listener: (text: string) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

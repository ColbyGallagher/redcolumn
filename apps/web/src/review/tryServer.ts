import { ServerClientError } from '../connect/client.ts';
import type { Outcome } from '../connect/attempt.ts';
import { isUnreachable, type ServerWorkspace } from './serverWorkspace.ts';

/** What a request's failure says of the try that made it. */
export function outcomeOf(err: unknown): Exclude<Outcome, 'connected'> {
  if (err instanceof ServerClientError && err.status === 401) return 'signed-out';
  // No answer: the network's own error, or one given up on.
  if (isUnreachable(err) || err instanceof TypeError) return 'unreached';
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) return 'unreached';
  return 'error';
}

/** A press of Reconnect or Refresh: asks the server, and says what came of it. */
export async function tryServer(workspace: ServerWorkspace, how: 'reconnect' | 'refresh'): Promise<Outcome> {
  const was = workspace.userId;
  await (how === 'reconnect' ? workspace.reconnect() : workspace.refreshAll());
  const { phase, offline, needsServer, listError } = workspace.getSnapshot();
  // With nobody signed in beforehand, reaching the server is all there was to do: it asks them to sign in.
  if (phase === 'signed-out' && !needsServer) return was ? 'signed-out' : 'connected';
  const failed = workspace.lastCheckError ?? listError;
  if (failed) return outcomeOf(failed);
  return phase === 'unreachable' || offline || needsServer ? 'unreached' : 'connected';
}

/** What to say of several parts read at once: one that answered at all means the server was reached. */
export function worstOf(parts: readonly Outcome[]): Outcome {
  return (['signed-out', 'error', 'unreached'] as const).find((outcome) => parts.includes(outcome)) ?? 'connected';
}

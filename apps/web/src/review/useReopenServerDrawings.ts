import { msg } from '@nb/i18n';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { DocumentSummary, RevisionTarget } from './documentsApi';
import { forgetDrawings, loadDrawings, nextDrawings, planDrawing, saveDrawings, type KeptDrawings } from './serverDrawings';
import { serverWorkspace } from './serverWorkspace';
import { ServerClientError } from '../connect/client';

export interface OpenDrawing {
  projectId: string;
  documentId: string;
  fileId: string;
  /** Who it was opened for. */
  userId: string;
}

interface Options {
  /** Preferences > General. */
  enabled: boolean;
  /** The viewer is ready and the library's own tabs have been reopened. */
  ready: boolean;
  /** The project drawings in tabs, in tab order. */
  drawings: readonly OpenDrawing[];
  /** The file id of the document in front, or null. */
  front: string | null;
  /** Something the app was opened with, which stays in front. */
  launched: () => boolean;
  /** Opens a drawing in a tab behind the others, saying why it could not without putting it on screen. */
  open: (target: RevisionTarget) => Promise<string | null>;
  /** With null, or one that did not open, shows a drawing only if nothing else is on screen. */
  bringToFront: (documentId: string | null) => void;
  notify: (message: string) => void;
}

/** Keeps the project drawings that are open, and opens them again at the next start. */
export function useReopenServerDrawings(options: Options): void {
  const { enabled, ready, drawings, front } = options;
  const workspace = useSyncExternalStore(serverWorkspace.subscribe, serverWorkspace.getSnapshot);
  const userId = workspace.phase === 'signed-in' ? (workspace.user?.id ?? null) : null;
  /** For each person and server seen since the app started: the documents still to be opened. */
  const waiting = useRef(new Map<string, Set<string>>());
  const opening = useRef(false);
  const told = useRef(false);
  /** Moves when a round of opening ends, so that what is kept is written again. */
  const [round, setRound] = useState(0);
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    if (!enabled) forgetDrawings({});
  }, [enabled]);

  // Before the writing below, which must know what is still to come before it writes anything.
  const server = serverWorkspace.storageKey;
  const key = userId === null ? null : `${server}\n${userId}`;
  if (enabled && key !== null && !waiting.current.has(key)) {
    waiting.current.set(key, new Set(loadDrawings(server, userId!)?.drawings.map((d) => d.documentId)));
  }

  useEffect(() => {
    if (!enabled || !ready || userId === null || key === null) return;
    const still = waiting.current.get(key);
    if (!still) return;
    const open = drawings.filter((d) => d.userId === userId);
    for (const drawing of open) still.delete(drawing.documentId);
    const inFront = open.find((d) => d.fileId === front)?.documentId ?? null;
    saveDrawings(server, userId, nextDrawings(loadDrawings(server, userId), still, open, inFront));
  }, [enabled, ready, userId, key, server, drawings, front, round]);

  useEffect(() => {
    if (!enabled || !ready || userId === null || key === null || !workspace.list) return;
    const still = waiting.current.get(key);
    if (!still?.size || opening.current) return;
    const kept: KeptDrawings | null = loadDrawings(server, userId);
    if (!kept) return;
    opening.current = true;
    const here = () => latest.current.enabled && serverWorkspace.userId === userId && serverWorkspace.storageKey === server;
    const frontBefore = latest.current.front;
    void (async () => {
      const listed = new Map<string, Promise<DocumentSummary[] | 'gone' | null>>();
      const documentsOf = (projectId: string) => {
        let found = listed.get(projectId);
        if (!found) {
          found = serverWorkspace.listDocuments(projectId).catch((err: unknown) =>
            err instanceof ServerClientError && (err.status === 403 || err.status === 404) ? ('gone' as const) : null,
          );
          listed.set(projectId, found);
        }
        return found;
      };
      let missed = 0;
      for (const drawing of kept.drawings) {
        if (!here()) return;
        if (!still.has(drawing.documentId)) continue;
        const snapshot = serverWorkspace.getSnapshot();
        const projects = snapshot.list?.projects ?? [];
        const member = projects.some((p) => p.id === drawing.projectId && p.role);
        const documents = member ? await documentsOf(drawing.projectId) : [];
        if (!here()) return;
        const offline = serverWorkspace.getSnapshot().offline !== null;
        const plan = documents === null ? 'wait' : documents === 'gone' ? 'gone' : planDrawing(drawing, projects, documents, offline);
        const why = typeof plan === 'string' ? plan : await latest.current.open(plan);
        if (why === 'gone') still.delete(drawing.documentId);
        if (why !== null) missed += 1;
      }
      if (!here()) return;
      // The one that was in front comes forward, unless something else has been chosen or opened.
      if (!told.current && !latest.current.launched() && latest.current.front === frontBefore) latest.current.bringToFront(kept.front);
      if (missed && !told.current) {
        latest.current.notify(msg('{count, plural, one {# project drawing could not be reopened.} other {# project drawings could not be reopened.}}', { count: missed }));
      }
      told.current = true;
    })().finally(() => {
      opening.current = false;
      setRound((n) => n + 1);
    });
    // The list is read again when the server answers after a while away: what waited is tried again.
  }, [enabled, ready, userId, key, server, workspace.list, workspace.offline]);
}

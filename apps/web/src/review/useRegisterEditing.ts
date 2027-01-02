import { askSaveChanges } from '../components/UnsavedChangesDialog';
import { holdUnsaved } from './unsavedProcess';
import { msg } from '@nb/i18n';
import { leaveQuestion, mayExport, trySaves } from './leaveRegister';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { entryBodyText, registerStatusName } from './projectRegister';
import {
  getProjectRegister,
  type ProjectRegisterData,
  type ProjectRegisterEntry,
  type ProjectRegisterReply,
} from './registerApi';
import {
  applyConfirmedEditToRegister,
  executeRegisterEdit,
  isOlderRegisterServer,
  runBulkRegisterAction,
  type BulkEditSummary,
  type RegisterEditAction,
  type RegisterEditContext,
  type RegisterEditField,
  type RetryableOps,
} from './registerEdit';
import type { ReviewDocument } from './ReviewDocument';
import type { ServerWorkspace } from './serverWorkspace';

export interface CellConflictState {
  theirValue: string;
  yourValue: string;
  message: string;
  /** Retry payload for non-text conflicts (status / tick / replyAdd). */
  retryAction?: RegisterEditAction;
}

export interface CellEditState {
  phase: 'saving' | 'waiting' | 'saved' | 'error' | 'conflict';
  message?: string;
  conflict?: CellConflictState;
  /** Exact ops from a lost-answer HTTP attempt, reused on retry so nothing duplicates. */
  retryOps?: RetryableOps;
  retryAction?: RegisterEditAction;
}

export interface CommitCellOptions {
  /** Snapshot of the entry when editing began, used for `basedOn` and open-doc conflict checks. */
  baseEntry?: ProjectRegisterEntry;
  /** Exact ops to resend on a lost-answer retry. */
  retryOps?: RetryableOps;
}

export interface UseRegisterEditingOptions {
  workspace: ServerWorkspace;
  projectId: string;
  register: ProjectRegisterData | null;
  setRegister: React.Dispatch<React.SetStateAction<ProjectRegisterData | null>>;
  offline: boolean;
  getOpenReviewDocument?: (documentId: string) => ReviewDocument | null;
  onRefresh: () => Promise<unknown>;
}

const SAVED_BADGE_MS = 2000;

export function cellKey(markupId: string, field: RegisterEditField | string): string {
  return `${markupId}:${field}`;
}

/**
 * Manages inline editing state, edit-start conflict snapshots, open-doc waiting state,
 * idempotent HTTP retries, active-editor commits on leave/export, pinned rows, and bulk actions.
 */
export function useRegisterEditing({
  workspace,
  projectId,
  register,
  setRegister,
  offline,
  getOpenReviewDocument,
  onRefresh,
}: UseRegisterEditingOptions) {
  const [cellStates, setCellStates] = useState<Record<string, CellEditState>>({});
  const [editingMarkupIds, setEditingMarkupIds] = useState<Set<string>>(() => new Set());
  const [selectedMarkupIds, setSelectedMarkupIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkSummary, setBulkSummary] = useState<BulkEditSummary | null>(null);

  const savedTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const inFlight = useRef<Set<Promise<unknown>>>(new Set());
  /** One mark for each save on its way, saying whether an open document holds it. */
  const sending = useRef<Set<{ queued: boolean }>>(new Set());
  const activeEditors = useRef<Map<string, () => Promise<boolean>>>(new Map());
  const mounted = useRef(true);
  /** The keys of the editors holding text that is not saved. */
  const [unsavedKeys, setUnsavedKeys] = useState<readonly string[]>([]);

  const commitActiveEditors = useCallback(async () => {
    const callbacks = [...activeEditors.current.values()];
    if (callbacks.length === 0) return;
    await Promise.allSettled(callbacks.map((fn) => fn()));
  }, []);

  const registerActiveEditor = useCallback((key: string, commit: () => Promise<boolean>) => {
    activeEditors.current.set(key, commit);
    setUnsavedKeys([...activeEditors.current.keys()]);
    return () => {
      if (activeEditors.current.get(key) === commit) {
        activeEditors.current.delete(key);
        if (mounted.current) setUnsavedKeys([...activeEditors.current.keys()]);
      }
    };
  }, []);

  // While there is such text, whatever would take the register away saves it first, and asks before
  // losing what could not be saved.
  const holds = unsavedKeys.length > 0;
  useEffect(() => {
    if (!holds) return;
    return holdUnsaved({
      mayLeave: async () => {
        const saves = await trySaves([...activeEditors.current.values()]);
        const marks = [...sending.current];
        const question = leaveQuestion(saves, marks.length > 0 && marks.every((mark) => mark.queued));
        if (!question) return true;
        const choice = await askSaveChanges('', { ...question, save: null, cancel: msg('Stay') });
        if (choice !== 'discard') return false;
        activeEditors.current.clear();
        return true;
      },
    });
  }, [holds]);

  // Commit any in-progress typed text when leaving the register (unmount, sign-out, or page unload).
  useEffect(() => {
    mounted.current = true;
    const unsubSession = workspace.onSession((userId) => {
      if (!userId && activeEditors.current.size > 0) {
        void commitActiveEditors();
      }
    });
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (activeEditors.current.size > 0 || inFlight.current.size > 0) {
        void commitActiveEditors();
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      void commitActiveEditors();
      mounted.current = false;
      unsubSession();
      window.removeEventListener('beforeunload', onBeforeUnload);
      for (const t of savedTimers.current.values()) clearTimeout(t);
      savedTimers.current.clear();
    };
  }, [workspace, commitActiveEditors]);

  const setCell = useCallback((key: string, next: CellEditState | null) => {
    const prevTimer = savedTimers.current.get(key);
    if (prevTimer) {
      clearTimeout(prevTimer);
      savedTimers.current.delete(key);
    }
    setCellStates((prev) => {
      if (next === null) {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
    if (next?.phase === 'saved') {
      const timer = setTimeout(() => {
        savedTimers.current.delete(key);
        if (!mounted.current) return;
        setCellStates((prev) => {
          if (prev[key]?.phase !== 'saved') return prev;
          const copy = { ...prev };
          delete copy[key];
          return copy;
        });
      }, SAVED_BADGE_MS);
      savedTimers.current.set(key, timer);
    }
  }, []);

  const clearCellState = useCallback(
    (key: string) => {
      setCell(key, null);
    },
    [setCell],
  );

  const markEditing = useCallback((markupId: string, active: boolean) => {
    setEditingMarkupIds((prev) => {
      const has = prev.has(markupId);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(markupId);
      else next.delete(markupId);
      return next;
    });
  }, []);

  /** Rows pinned in view: actively being edited, saving, waiting, or showing a conflict. */
  const pinnedMarkupIds = useMemo(() => {
    const pinned = new Set<string>(editingMarkupIds);
    // A row holding unsaved text is not scrolled or filtered away with it.
    for (const key of unsavedKeys) pinned.add(key.slice(0, key.indexOf(':')));
    for (const [key, state] of Object.entries(cellStates)) {
      if (state.phase === 'conflict' || state.phase === 'saving' || state.phase === 'waiting') {
        const sep = key.indexOf(':');
        if (sep > 0) pinned.add(key.slice(0, sep));
      }
    }
    return pinned;
  }, [editingMarkupIds, cellStates, unsavedKeys]);

  const olderServer = useMemo(() => isOlderRegisterServer(register), [register]);

  const editContext = useCallback(
    (reg: ProjectRegisterData): RegisterEditContext => ({
      projectId,
      scopeId: reg.scopeId ?? '',
      statuses: reg.statuses,
      actorId: reg.actorId ?? workspace.userId ?? undefined,
      actorName: workspace.getSnapshot().user?.name,
      rules: reg.rules,
    }),
    [projectId, workspace],
  );

  /** Refreshes the register from the server without throwing. */
  const fetchFreshRegister = useCallback(async (): Promise<ProjectRegisterData | null> => {
    try {
      const fresh = await getProjectRegister(projectId, workspace.authenticatedFetch());
      if (mounted.current) setRegister(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, [projectId, workspace, setRegister]);

  const commitCellEdit = useCallback(
    async (
      entry: ProjectRegisterEntry,
      field: RegisterEditField | string,
      action: RegisterEditAction,
      options: CommitCellOptions = {},
    ): Promise<boolean> => {
      if (!register) return false;
      const key = cellKey(entry.markupId, field);
      const snapshot = options.baseEntry ?? entry;
      setCell(key, { phase: 'saving' });
      const mark = { queued: false };
      sending.current.add(mark);
      const onQueued = () => {
        mark.queued = true;
      };

      const work = (async () => {
        const ctx = editContext(register);
        const openDoc = getOpenReviewDocument?.(entry.documentId) ?? null;
        let outcome = await executeRegisterEdit({
          ctx,
          entry,
          baseEntry: snapshot,
          allEntries: register.entries,
          action,
          offline,
          fetchImpl: workspace.authenticatedFetch(),
          openDocument: openDoc,
          retryOps: options.retryOps,
          onQueued,
          onWaiting: () => {
            if (mounted.current) {
              setCell(key, {
                phase: 'waiting',
                message: msg('Still waiting for the server…'),
              });
            }
          },
        });

        // Concurrent first-issue raise on replyAdd: if someone else just raised the issue on this
        // markup, attach the reply onto that newly raised issue (matching SyncDocument).
        if (!outcome.ok && outcome.kind === 'conflict' && action.kind === 'replyAdd' && !snapshot.issueId) {
          const fresh = await fetchFreshRegister();
          const latest = fresh?.entries.find((e) => e.markupId === entry.markupId);
          if (fresh && latest?.issueId) {
            outcome = await executeRegisterEdit({
              ctx: editContext(fresh),
              entry: latest,
              baseEntry: latest,
              allEntries: fresh.entries,
              action,
              offline,
              fetchImpl: workspace.authenticatedFetch(),
              openDocument: openDoc,
              onQueued,
            });
          }
        }

        if (!mounted.current) return outcome.ok;

        if (outcome.ok) {
          setRegister((prev) =>
            prev
              ? applyConfirmedEditToRegister(prev, entry.markupId, action, {
                  createdIssueId: outcome.createdIssueId,
                  actorId: ctx.actorId,
                  actorName: ctx.actorName,
                })
              : prev,
          );
          setCell(key, { phase: 'saved' });
          void fetchFreshRegister();
          return true;
        }

        if (outcome.kind === 'conflict') {
          const fresh = await fetchFreshRegister();
          if (!mounted.current) return false;
          const latest = fresh?.entries.find((e) => e.markupId === entry.markupId);
          const statuses = fresh?.statuses ?? register.statuses;
          let theirValue = outcome.theirValue ?? '';
          let yourValue = '';
          switch (action.kind) {
            case 'subject':
              if (!outcome.theirValue) theirValue = latest?.subject ?? entry.subject;
              yourValue = action.value;
              break;
            case 'comment':
              if (!outcome.theirValue) theirValue = latest ? entryBodyText(latest) : entryBodyText(entry);
              yourValue = action.value;
              break;
            case 'status':
              if (!outcome.theirValue) theirValue = registerStatusName(latest?.statusId ?? entry.statusId, statuses);
              yourValue = registerStatusName(action.statusId, statuses);
              break;
            case 'tick':
              if (!outcome.theirValue) theirValue = (latest?.checked ?? entry.checked) ? msg('Ticked') : msg('Not ticked');
              yourValue = action.checked ? msg('Ticked') : msg('Not ticked');
              break;
            case 'replyEdit': {
              const latestReply = latest?.replies.find((r) => r.id === action.reply.id);
              if (!outcome.theirValue) theirValue = latestReply ? latestReply.text : msg('(deleted)');
              yourValue = action.text;
              break;
            }
            case 'replyAdd':
              yourValue = action.text;
              break;
            case 'replyDelete':
              if (!outcome.theirValue) theirValue = msg('(changed)');
              yourValue = '';
              break;
          }
          setCell(key, {
            phase: 'conflict',
            message: outcome.message,
            conflict: {
              theirValue,
              yourValue,
              message: outcome.message,
              retryAction: action,
            },
          });
          return false;
        }

        setCell(key, {
          phase: 'error',
          message: outcome.message,
          ...(outcome.retryOps ? { retryOps: outcome.retryOps, retryAction: action } : {}),
        });
        return false;
      })();

      inFlight.current.add(work);
      try {
        return await work;
      } finally {
        inFlight.current.delete(work);
        sending.current.delete(mark);
      }
    },
    [register, setCell, editContext, getOpenReviewDocument, offline, workspace, setRegister, fetchFreshRegister],
  );

  /**
   * Saves what the editors hold before an export, waiting no longer than leaving the register does.
   * What is not saved by then is asked about.
   */
  const flushPendingEdits = useCallback(
    () =>
      mayExport(
        [
          ...activeEditors.current.values(),
          // A save already on its way, such as a status just chosen, has no editor to ask.
          ...[...inFlight.current].map((work) => () => work.then((ok) => ok !== false)),
        ],
        () => sending.current.size > 0 && [...sending.current].every((mark) => mark.queued),
        async (question) => (await askSaveChanges('', { ...question, save: null, cancel: msg('Stay') })) === 'discard',
      ),
    [],
  );

  /** Whether the user can edit at least one row (used to show row selection & bulk bar even without checking). */
  const canBulkEdit = useMemo(() => {
    if (offline || olderServer || !register) return false;
    if (register.role === 'viewer') return false;
    if (register.sessionState === 'locked' || register.sessionState === 'closed') return false;
    return register.entries.some((e) => e.permissions?.changeStatus || e.permissions?.tick);
  }, [offline, olderServer, register]);

  const toggleSelectMarkup = useCallback((markupId: string) => {
    setSelectedMarkupIds((prev) => {
      const next = new Set(prev);
      if (next.has(markupId)) next.delete(markupId);
      else next.add(markupId);
      return next;
    });
  }, []);

  const toggleSelectAllMarkups = useCallback((visibleEntries: readonly ProjectRegisterEntry[], allSelected: boolean) => {
    setSelectedMarkupIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const e of visibleEntries) next.delete(e.markupId);
      } else {
        for (const e of visibleEntries) next.add(e.markupId);
      }
      return next;
    });
  }, []);

  const clearMarkupSelection = useCallback(() => {
    setSelectedMarkupIds(new Set());
  }, []);

  const runBulkEdit = useCallback(
    async (action: { kind: 'status'; statusId: string } | { kind: 'tick'; checked: boolean }) => {
      if (!register || selectedMarkupIds.size === 0 || bulkBusy) return;
      const targets = register.entries.filter((e) => selectedMarkupIds.has(e.markupId));
      if (targets.length === 0) return;

      setBulkBusy(true);
      setBulkSummary(null);
      try {
        const summary = await runBulkRegisterAction({
          ctx: editContext(register),
          entries: targets,
          allEntries: register.entries,
          action,
          offline,
          fetchImpl: workspace.authenticatedFetch(),
          getOpenReviewDocument,
        });
        if (!mounted.current) return;
        setBulkSummary(summary);
        if (summary.changed > 0) {
          await onRefresh();
        }
        if (summary.failed.length === 0) {
          setSelectedMarkupIds(new Set());
        } else {
          setSelectedMarkupIds(new Set(summary.failed.map((f) => f.markupId)));
        }
      } finally {
        if (mounted.current) setBulkBusy(false);
      }
    },
    [register, selectedMarkupIds, bulkBusy, editContext, offline, workspace, getOpenReviewDocument, onRefresh],
  );

  /** Retries a reply edit conflict against the latest reply version. */
  const retryReplyEdit = useCallback(
    async (entry: ProjectRegisterEntry, reply: ProjectRegisterReply, text: string) => {
      return commitCellEdit(entry, `reply:${reply.id}`, { kind: 'replyEdit', reply, text });
    },
    [commitCellEdit],
  );

  return {
    olderServer,
    cellStates,
    clearCellState,
    markEditing,
    registerActiveEditor,
    commitActiveEditors,
    pinnedMarkupIds,
    commitCellEdit,
    retryReplyEdit,
    flushPendingEdits,
    canBulkEdit,
    selectedMarkupIds,
    toggleSelectMarkup,
    toggleSelectAllMarkups,
    clearMarkupSelection,
    bulkBusy,
    bulkSummary,
    dismissBulkSummary: () => setBulkSummary(null),
    runBulkEdit,
  };
}

/**
 * Dragging pages out of the Thumbnails panel onto the file manager or another program.
 *
 * On Windows, when the native virtual-file drag addon (`win-dragout.node`) is available, the drag
 * starts immediately via OLE `CFSTR_FILEDESCRIPTORW` + `CFSTR_FILECONTENTS` +
 * `IDataObjectAsyncCapability`, allowing the user to release the mouse before the PDF has been
 * extracted. The renderer supplies the finished PDF bytes later (`dragout:finish-virtual`) or
 * reports failure (`dragout:fail-virtual`).
 *
 * On macOS, Linux, and whenever the native addon is unavailable, the fallback path writes a temp
 * file (`dragout:prepare`) and calls Electron's `startDrag` (`dragout:start`). In both paths the
 * page only ever receives opaque IDs, never file paths.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, NativeImage } from 'electron';
import { safeFileName } from './file-names';
import { makeTempDir, removeTempDir } from './safe';
import type { WinDragOutAddon, WinDragOutEvent, WinDragOutIcon } from './winDragOut';

export const MAX_DRAG_BYTES = 1024 * 1024 * 1024;

/** The suggested name made safe to write, always ending in ".pdf". */
export function dragFileName(suggested: string): string {
  return safeFileName(`${suggested.replace(/\.pdf$/i, '') || 'Pages'}.pdf`);
}

/** The bytes as a PDF that may be written, or null: not bytes, empty, too big, or not a PDF. */
export function dragBytes(data: unknown, max = MAX_DRAG_BYTES): Uint8Array | null {
  if (!(data instanceof Uint8Array) || data.byteLength === 0 || data.byteLength > max) return null;
  return Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 5)).toString('latin1') === '%PDF-' ? data : null;
}

export interface DragOutSender {
  startDrag(item: { file: string; icon: NativeImage }): void;
  send?(channel: string, ...args: unknown[]): void;
  isDestroyed?(): boolean;
  once?(event: string, listener: () => void): void;
}

export interface DragOutDeps {
  ipc: Pick<IpcMain, 'handle' | 'on'>;
  /** True when the message came from the app's own page in one of the app's windows. */
  allowed: (event: IpcMainInvokeEvent | IpcMainEvent) => boolean;
  /** The picture under the pointer while dragging; must not be empty, or nothing is dragged. */
  icon: (file: string) => Promise<NativeImage>;
  /** Optional Windows native virtual-file drag addon. Null/omitted uses the temp-file fallback. */
  winDrag?: WinDragOutAddon | null;
  /** Drag image for the Windows virtual-file drag. */
  virtualIcon?: () => WinDragOutIcon | null;
}

interface VirtualSession {
  sender: DragOutSender;
  nativeId: string;
  fileName: string;
}

/** Registers the channels; the returned function cancels pending drags and removes temp files on quit. */
export function registerDragOut({ ipc, allowed, icon, winDrag = null, virtualIcon }: DragOutDeps): () => void {
  const dirs: string[] = [];
  const ready = new Map<string, { sender: unknown; file: string; icon: NativeImage }>();
  const files = new Set<string>();
  const virtualSessions = new Map<string, VirtualSession>();
  const trackedSenders = new WeakSet<object>();

  const cancelSenderVirtuals = (sender: unknown) => {
    if (!winDrag) return;
    for (const [id, session] of virtualSessions) {
      if (session.sender === sender) {
        winDrag.cancel(session.nativeId);
        virtualSessions.delete(id);
      }
    }
  };

  ipc.handle('dragout:prepare', async (event, name: unknown, data: unknown): Promise<string | null> => {
    if (!allowed(event) || typeof name !== 'string') return null;
    const bytes = dragBytes(data);
    if (!bytes) return null;
    const dir = makeTempDir('redcolumn-drag-');
    dirs.push(dir);
    const file = path.join(dir, dragFileName(name));
    await fs.writeFile(file, bytes);
    const id = randomUUID();
    ready.set(id, { sender: event.sender, file, icon: await icon(file) });
    files.add(file);
    return id;
  });

  // Only the window that sent the file may drag it, and only once.
  ipc.on('dragout:start', (event, id: unknown) => {
    if (!allowed(event) || typeof id !== 'string') return;
    const entry = ready.get(id);
    if (!entry || entry.sender !== event.sender) return;
    ready.delete(id);
    event.sender.startDrag({ file: entry.file, icon: entry.icon });
  });

  // Windows virtual-file async drag: starts OLE DoDragDrop immediately without waiting for PDF bytes.
  ipc.handle('dragout:start-virtual', (event, name: unknown): string | null => {
    if (!winDrag || !allowed(event) || typeof name !== 'string') return null;
    const sender = event.sender as unknown as DragOutSender;
    const fileName = dragFileName(name);
    const id = randomUUID();
    const dragImg = virtualIcon ? virtualIcon() : null;

    let nativeId: string;
    try {
      nativeId = winDrag.start(fileName, dragImg, (ev: WinDragOutEvent) => {
        if (ev.type === 'finished') {
          virtualSessions.delete(id);
        }
        if (sender.isDestroyed?.()) return;
        if (ev.type === 'drag-ended') {
          sender.send?.('dragout:virtual-event', {
            id,
            type: 'drag-ended',
            result: ev.result,
            asyncStarted: ev.asyncStarted,
            droppedOnSelf: ev.droppedOnSelf,
          });
        } else if (ev.type === 'end-operation') {
          sender.send?.('dragout:virtual-event', {
            id,
            type: 'end-operation',
            ok: ev.hresult >= 0,
          });
        } else if (ev.type === 'finished') {
          sender.send?.('dragout:virtual-event', { id, type: 'finished' });
        }
      });
    } catch {
      return null;
    }

    virtualSessions.set(id, { sender, nativeId, fileName });
    if (typeof sender === 'object' && sender !== null && !trackedSenders.has(sender)) {
      trackedSenders.add(sender);
      sender.once?.('destroyed', () => cancelSenderVirtuals(sender));
    }
    return id;
  });

  ipc.handle('dragout:finish-virtual', (event, id: unknown, data: unknown): boolean => {
    if (!winDrag || !allowed(event) || typeof id !== 'string') return false;
    const session = virtualSessions.get(id);
    if (!session || session.sender !== (event.sender as unknown)) return false;
    const bytes = dragBytes(data);
    if (!bytes) {
      winDrag.fail(session.nativeId);
      return false;
    }
    return winDrag.finish(session.nativeId, bytes);
  });

  ipc.handle('dragout:fail-virtual', (event, id: unknown): boolean => {
    if (!winDrag || !allowed(event) || typeof id !== 'string') return false;
    const session = virtualSessions.get(id);
    if (!session || session.sender !== (event.sender as unknown)) return false;
    return winDrag.fail(session.nativeId);
  });

  ipc.handle('dragout:cancel-virtual', (event, id: unknown): boolean => {
    if (!winDrag || !allowed(event) || typeof id !== 'string') return false;
    const session = virtualSessions.get(id);
    if (!session || session.sender !== (event.sender as unknown)) return false;
    return winDrag.cancel(session.nativeId);
  });

  // Whether a file dropped on the page is one dragged out of it, which is not opened or inserted as a
  // new one. The path comes from webUtils.getPathForFile in the preload, not from the page.
  ipc.on('dragout:is-own', (event, filePath: unknown, fileName?: unknown) => {
    if (!allowed(event)) {
      event.returnValue = false;
      return;
    }
    if (typeof filePath === 'string' && filePath.length > 0 && files.has(filePath)) {
      event.returnValue = true;
      return;
    }
    if (winDrag && (!filePath || filePath === '') && typeof fileName === 'string' && fileName.length > 0) {
      event.returnValue = winDrag.hasActiveFileName(fileName);
      return;
    }
    event.returnValue = false;
  });

  return () => {
    if (winDrag) {
      try {
        winDrag.cancelAll();
      } catch {
        // Best-effort shutdown cleanup.
      }
    }
    virtualSessions.clear();
    for (const dir of dirs.splice(0)) {
      try {
        removeTempDir(dir);
      } catch {
        // Held open by the program it was dropped on: left for the system's temp cleanup.
      }
    }
    ready.clear();
    files.clear();
  };
}

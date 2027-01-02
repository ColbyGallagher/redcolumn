/**
 * Dragging pages out of the Thumbnails panel onto the file manager or another program. The page
 * sends the PDF's bytes and a suggested name; the file is written here, in a folder of its own, and
 * the native drag is started on it. The page gets an id, never a path.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, NativeImage } from 'electron';
import { safeFileName } from './file-names';
import { makeTempDir, removeTempDir } from './safe';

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

export interface DragOutDeps {
  ipc: Pick<IpcMain, 'handle' | 'on'>;
  /** True when the message came from the app's own page in one of the app's windows. */
  allowed: (event: IpcMainInvokeEvent | IpcMainEvent) => boolean;
  /** The picture under the pointer while dragging; must not be empty, or nothing is dragged. */
  icon: (file: string) => Promise<NativeImage>;
}

/** Registers the channels; the returned function removes the files, for when the app quits. */
export function registerDragOut({ ipc, allowed, icon }: DragOutDeps): () => void {
  const dirs: string[] = [];
  const ready = new Map<string, { sender: unknown; file: string; icon: NativeImage }>();
  const files = new Set<string>();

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

  // Whether a file dropped on the page is one dragged out of it, which is not opened or inserted as a
  // new one. The path comes from webUtils.getPathForFile in the preload, not from the page.
  ipc.on('dragout:is-own', (event, filePath: unknown) => {
    event.returnValue = allowed(event) && typeof filePath === 'string' && files.has(filePath);
  });

  return () => {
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

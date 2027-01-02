/**
 * Loader for the Windows native virtual-file drag-out addon (`win-dragout.node`).
 *
 * Built from `apps/desktop/native/win-dragout` by `scripts/build-win-dragout.mjs`. Packaged as an
 * extraResource outside `app.asar` on Windows. On macOS, Linux, or when the native binary is absent,
 * `loadWinDragOut` returns `null` and `dragOut.ts` falls back to Electron's `startDrag`.
 */
import path from 'node:path';

export interface WinDragOutIcon {
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  bgra: Uint8Array;
}

export type WinDragOutEvent =
  | {
      id: string;
      type: 'drag-ended';
      result: 'dropped' | 'cancelled' | 'error';
      asyncStarted: boolean;
      droppedOnSelf: boolean;
      effect: number;
    }
  | { id: string; type: 'end-operation'; hresult: number; effect: number }
  | { id: string; type: 'finished' };

export interface WinDragOutAddon {
  start(fileName: string, icon: WinDragOutIcon | null, onEvent: (ev: WinDragOutEvent) => void): string;
  finish(id: string, data: Uint8Array): boolean;
  fail(id: string): boolean;
  cancel(id: string): boolean;
  cancelAll(): void;
  hasActiveFileName(fileName: string): boolean;
}

/** Where `win-dragout.node` lives in packaged and development builds. */
export function winDragOutPath(isPackaged: boolean, baseDir = __dirname, resourcesPath = process.resourcesPath): string {
  return isPackaged ? path.join(resourcesPath, 'win-dragout.node') : path.join(baseDir, 'win-dragout.node');
}

/** Loads the native Windows virtual-file drag addon, or returns null when unavailable. */
export function loadWinDragOut(isPackaged: boolean): WinDragOutAddon | null {
  if (process.platform !== 'win32') return null;
  const addonPath = winDragOutPath(isPackaged);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(addonPath) as Partial<WinDragOutAddon>;
    if (
      typeof mod.start === 'function' &&
      typeof mod.finish === 'function' &&
      typeof mod.fail === 'function' &&
      typeof mod.cancel === 'function' &&
      typeof mod.cancelAll === 'function' &&
      typeof mod.hasActiveFileName === 'function'
    ) {
      return mod as WinDragOutAddon;
    }
    return null;
  } catch {
    return null;
  }
}

/** A crisp 48x60 BGRA page icon for the OLE drag image (zero disk I/O at drag start). */
export function defaultVirtualDragIcon(): WinDragOutIcon {
  const width = 48;
  const height = 60;
  const bgra = Buffer.alloc(width * height * 4);
  const fold = 12;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Dog-eared top-right corner.
      if (x >= width - fold && y < fold && x - (width - fold) > y) continue;
      const idx = (y * width + x) * 4;
      const border = x === 0 || x === width - 1 || y === 0 || y === height - 1;
      const foldEdge = (x === width - fold && y <= fold) || (y === fold && x >= width - fold);
      const headerBar = y >= 16 && y <= 24 && x >= 6 && x < width - 6;
      const line = (y === 32 || y === 39 || y === 46) && x >= 8 && x < width - 10;
      if (border || foldEdge) {
        // Subtle dark border (#64748b), BGRA premultiplied-safe
        bgra[idx] = 0x8b;
        bgra[idx + 1] = 0x74;
        bgra[idx + 2] = 0x64;
        bgra[idx + 3] = 0xe8;
      } else if (headerBar) {
        // Red accent bar (#c81e1e)
        bgra[idx] = 0x1e;
        bgra[idx + 1] = 0x1e;
        bgra[idx + 2] = 0xc8;
        bgra[idx + 3] = 0xe8;
      } else if (line) {
        // Light grey text lines (#cbd5e1)
        bgra[idx] = 0xe1;
        bgra[idx + 1] = 0xd5;
        bgra[idx + 2] = 0xcb;
        bgra[idx + 3] = 0xe0;
      } else {
        // Clean white page (#ffffff)
        bgra[idx] = 0xff;
        bgra[idx + 1] = 0xff;
        bgra[idx + 2] = 0xff;
        bgra[idx + 3] = 0xe0;
      }
    }
  }
  return { width, height, offsetX: Math.floor(width / 2), offsetY: Math.floor(height / 2), bgra };
}

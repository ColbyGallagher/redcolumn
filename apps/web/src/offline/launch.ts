import { msg } from '@nb/i18n';
import { isCadFile } from '../cad/files.ts';
import { isImageFile } from '../documents/imagePdf.ts';
import { bindHandle } from '../storage/diskHandles.ts';
import type { LaunchAction } from './manifest.ts';
import { isModelFile } from '../model3d/files.ts';

/**
 * How the installed app is launched with something to do: a launcher shortcut (?action=open or
 * new), PDFs opened from the operating system's file manager (the manifest's file_handlers, read
 * with the launchQueue API), and PDFs shared from other apps (share_target, stored for us by the
 * service worker in public/sw-share.js).
 */

export interface Launch {
  action: LaunchAction | null;
  /** A link shared on its own (no file), when it may point at a PDF. */
  url: string | null;
  error: boolean;
}

/** Reads the launch query; `strip` then removes it so a reload does not repeat it. */
export function parseLaunch(search: string): Launch {
  const q = new URLSearchParams(search);
  const a = q.get('action');
  return { action: a === 'open' || a === 'new' || a === 'shared' ? a : null, url: q.get('url'), error: q.get('error') === '1' };
}

export function stripLaunchQuery() {
  const url = new URL(window.location.href);
  for (const k of ['action', 'url', 'error']) url.searchParams.delete(k);
  window.history.replaceState(window.history.state, '', url.href);
}

interface LaunchParams {
  files: readonly FileSystemFileHandle[];
}
interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void;
}

/** Whether this browser can hand files from the operating system to the installed app. */
export const canHandleFiles = () => typeof window !== 'undefined' && 'launchQueue' in window;

/**
 * Calls `onFiles` with the files the app was launched with, now and each time another is opened
 * from the file manager while it runs (the manifest asks for the open window to be reused).
 * `onUnopened` gets one sentence for each launched file that cannot be read or opened.
 */
export function consumeLaunchFiles(onFiles: (files: File[]) => void, onUnopened: (sentences: string[]) => void) {
  const queue = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
  queue?.setConsumer(async (params) => {
    const files: File[] = [];
    const unopened: string[] = [];
    for (const handle of params.files ?? []) {
      try {
        const file = await handle.getFile();
        bindHandle(file, handle);
        files.push(file);
      } catch (err) {
        unopened.push(unreadableText(handle.name, err));
      }
    }
    // What File > Open takes: PDFs, pictures and scans, DWG/DXF drawings, and IFC models.
    const openable = files.filter((f) => {
      const opens = isPdf(f) || isImageFile(f) || isCadFile(f) || isModelFile(f);
      if (!opens) unopened.push(msg('{name} is not a kind of file redcolumn opens.', { name: f.name }));
      return opens;
    });
    if (openable.length) onFiles(openable);
    if (unopened.length) onUnopened(unopened);
  });
}

/**
 * Why a launched file could not be read. The browser says so in the error's name; the desktop app in
 * the words of its `paths:read` handler (apps/desktop/src/paths.ts). Never shows the error itself,
 * which may hold the full path.
 */
function unreadableText(name: string, err: unknown): string {
  const { name: kind, message } = err instanceof Error ? err : { name: '', message: '' };
  if (kind === 'NotFoundError' || message.includes('is no longer in its folder')) {
    return msg('"{name}" is no longer in its folder. It may have been moved, renamed or deleted, so it was not opened. Open it from where it is now with File › Open.', { name });
  }
  if (kind === 'NotReadableError' || message.includes('may have it locked')) {
    return msg('{name} could not be read. Another program may have it locked. Close it there, then open the file again.', { name });
  }
  if (kind === 'NotAllowedError' || kind === 'SecurityError') {
    return msg('redcolumn was not allowed to read {name}. Open it with File › Open and allow access.', { name });
  }
  return msg('{name} could not be opened. Check that the file can still be read, then open it with File › Open.', { name });
}

export const isPdf = (f: { name: string; type: string }) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

const SHARE_CACHE = 'nb-share';

/** Takes the files shared to the app (and removes them from where the service worker kept them). */
export async function takeSharedFiles(): Promise<File[]> {
  if (typeof caches === 'undefined') return [];
  const cache = await caches.open(SHARE_CACHE);
  const files: File[] = [];
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    if (res) {
      const name = decodeURIComponent(res.headers.get('x-name') ?? 'Shared.pdf');
      files.push(new File([await res.blob()], name, { type: res.headers.get('content-type') ?? 'application/pdf' }));
    }
    await cache.delete(req);
  }
  return files.filter(isPdf);
}

import { app, BrowserWindow, type WebContents } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { PathAllowlist } from './allowlist';
import { JoinLinkInbox } from './joinLink';
import { linkArguments, type MarkupLink } from './links';
import { isOfficeFile } from './office';
import { OpenFileRouter } from './open-file';
import { namesFile, pdfArguments, staplerArguments } from './pdf-args';
import { StaplerBatcher, statStaplerFiles, type StaplerLaunchBatch } from './stapler';

/**
 * Invite links to a hosted workspace (joinLink.ts), from a cold start and while the app runs. Not a
 * window's: they wait here, also while no window is open, until the join question takes them with
 * `joinLinks.listen`.
 */
export const joinLinks = new JoinLinkInbox();

export interface LaunchItem {
  /** The file's token; empty for a document moved from another window that has no file on disk. */
  token: string;
  name: string;
  /** A document moved from another window: its current contents wait in the main process under this id. */
  transfer?: string;
  /** The moved document has changes not yet saved to its file. */
  dirty?: boolean;
}

/**
 * PDF paths from a cold start (argv on Windows, open-file before ready on macOS) wait here
 * until the page registers its launch consumer. After that, new paths are sent to the window.
 */
export class LaunchQueue {
  private pending: LaunchItem[] = [];
  /** Links to a comment (clicked in a register), waiting like files do. */
  private pendingLinks: MarkupLink[] = [];
  /** Explorer right-click Combine/Convert batches, waiting until the page registers its Stapler consumer. */
  private pendingStapler: StaplerLaunchBatch[] = [];
  private listening = false;
  private staplerListening = false;
  private window: BrowserWindow | null = null;
  private last: { path: string; at: number } | null = null;
  private allowlist: PathAllowlist;
  private staplerBatcher: StaplerBatcher;

  constructor(allowlist: PathAllowlist) {
    this.allowlist = allowlist;
    this.staplerBatcher = new StaplerBatcher((mode, files) => {
      void statStaplerFiles(this.allowlist, files).then((items) => {
        if (items.length) this.noteStapler({ mode, files: items });
      });
    });
  }

  attach(window: BrowserWindow) {
    this.window = window;
    this.listening = false;
    this.staplerListening = false;
    // A reload (or a new page after a renderer crash) has not registered its consumer yet.
    // Queue until it calls take() again, so files sent while it loads are not lost.
    window.webContents.on('did-start-navigation', (details) => {
      if (this.window === window && details.isMainFrame && !details.isSameDocument) {
        this.listening = false;
        this.staplerListening = false;
      }
    });
  }

  /** Takes the queued files once. Later files are delivered as launch-files events. */
  take(): LaunchItem[] {
    this.listening = true;
    return this.pending.splice(0);
  }

  /** Takes the queued comment links once. Later ones are delivered as launch-links events. */
  takeLinks(): MarkupLink[] {
    return this.pendingLinks.splice(0);
  }

  /** Takes the queued Explorer Combine/Convert batches once. Later batches arrive as launch-stapler events. */
  takeStapler(): StaplerLaunchBatch[] {
    this.staplerListening = true;
    return this.pendingStapler.splice(0);
  }

  noteArgv(argv: readonly string[]) {
    const stapler = staplerArguments(argv);
    if (stapler) {
      if (stapler.files.length) this.staplerBatcher.note(stapler.mode, stapler.files);
      return;
    }
    for (const filePath of pdfArguments(argv, namesFile)) this.note(filePath);
    for (const link of linkArguments(argv)) this.noteLink(link);
  }

  noteStapler(batch: StaplerLaunchBatch) {
    const contents: WebContents | undefined = this.window?.webContents;
    if (!this.staplerListening || !contents || contents.isDestroyed()) this.pendingStapler.push(batch);
    else contents.send('launch-stapler', [batch]);
    this.focus();
  }

  noteLink(link: MarkupLink) {
    const contents: WebContents | undefined = this.window?.webContents;
    if (!this.listening || !contents || contents.isDestroyed()) this.pendingLinks.push(link);
    else contents.send('launch-links', [link]);
    this.focus();
  }

  note(filePath: string) {
    const resolved = path.resolve(filePath);
    const now = Date.now();
    if (this.last && this.last.path === resolved && now - this.last.at < 1000) return;
    this.last = { path: resolved, at: now };
    const item = { token: this.allowlist.add(resolved), name: path.basename(resolved) };
    this.deliver(item);
    this.focus();
  }

  /** Hands the page an already-registered file (a tab moved here from another window). */
  open(item: LaunchItem) {
    this.deliver(item);
    this.focus();
  }

  private deliver(item: LaunchItem) {
    const contents: WebContents | undefined = this.window?.webContents;
    if (!this.listening || !contents || contents.isDestroyed()) {
      this.pending.push(item);
      return;
    }
    contents.send('launch-files', [item]);
  }

  private focus() {
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
}

/** Registers the open-file handler right away (it must exist before ready) and returns its router. */
export function captureOpenFiles(): OpenFileRouter {
  // Word, Excel and PowerPoint files too: they are converted to PDF (office.ts) before they open.
  const router = new OpenFileRouter((p) => pdfArguments([p], namesFile).length > 0 || (isOfficeFile(p) && fs.existsSync(p)));
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    router.handle(filePath);
  });
  return router;
}

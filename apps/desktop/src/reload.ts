/**
 * Loading every page again, so that a newly added server is in its content security policy. A page
 * may refuse (it holds changes that would go with it), and what it can connect to is then as before.
 */
type Navigation = { isMainFrame: boolean; isSameDocument: boolean };

export interface ReloadPage {
  on(event: 'did-start-navigation', listener: (details: Navigation) => void): void;
  off(event: 'did-start-navigation', listener: (details: Navigation) => void): void;
  reload(): void;
}

/** What an earlier call still listens with, on a page that never started loading. */
const waiting = new WeakMap<ReloadPage, (details: Navigation) => void>();

/** `reloading` is called once, and only if every one of them really starts to load. */
export function reloadPages(pages: readonly ReloadPage[], reloading: () => void): void {
  let left = pages.length;
  for (const page of pages) {
    const earlier = waiting.get(page);
    if (earlier) page.off('did-start-navigation', earlier);
    const started = (details: Navigation) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      page.off('did-start-navigation', started);
      waiting.delete(page);
      if (--left === 0) reloading();
    };
    waiting.set(page, started);
    page.on('did-start-navigation', started);
    page.reload();
  }
}

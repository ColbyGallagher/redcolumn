// The first version of collaboration does not offer sides (apps/web/src/review/sides.ts). The tests
// of sides switch them on, in the development and test builds that listen for it.
import type { BrowserContext, Page } from '@playwright/test';

export const offerSides = (target: BrowserContext | Page) =>
  target.addInitScript(() => {
    (window as unknown as { __nbSides?: boolean }).__nbSides = true;
  });

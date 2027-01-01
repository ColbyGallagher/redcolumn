// A project's documents table: its rows, and what is behind each row's further actions.
import type { Locator, Page } from '@playwright/test';
import { escapeRegExp } from '../../scripts/lib/safe-node.mjs';

/** The rows of one document: its own, and whatever is open under it. */
export const documentRows = (documents: Locator, text: string): Locator => documents.locator('tbody.server-document', { hasText: text });

/** Shows the earlier revisions of every document listed. */
export async function showEarlierRevisions(documents: Locator): Promise<void> {
  // The list may still be on its way.
  await documents.locator('tbody.server-document').first().waitFor();
  const shut = documents.locator('.documents-expand[aria-expanded="false"]');
  while (await shut.count()) await shut.first().click();
}

/** The button of one revision's further actions. */
export const moreActions = (documents: Locator, label: string): Locator =>
  documents.getByRole('button', { name: new RegExp(`^More actions \\(.*, revision ${escapeRegExp(label)}\\)$`) });

/** Chooses an entry from a revision's further actions. */
export async function revisionAction(page: Page, documents: Locator, label: string, entry: string): Promise<void> {
  await moreActions(documents, label).click();
  await page.getByRole('menuitem', { name: entry, exact: true }).click();
}

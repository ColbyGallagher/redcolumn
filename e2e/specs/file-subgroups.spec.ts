import { expect, test } from '../support/app.ts';

// File Access sub-groups (#546): nested folder-like groups inside a group,
// adding files to sub-groups, recursive Open All, and moving a sub-group to top level.

test('create sub-groups in File Access, add files, open all recursively, and reparent', async ({ app }) => {
  const { page } = app;
  await app.open('plan.pdf');
  await app.open('marks.pdf');
  await app.cmd('window.files');

  // Create a top-level group.
  await page.getByRole('button', { name: '+ Group' }).click();
  const groupInput = page.getByPlaceholder('Group name');
  await groupInput.fill('Project Alpha');
  await groupInput.press('Enter');

  const parentGroup = page.locator('section.file-group[data-group-id]', { hasText: 'Project Alpha' }).first();
  await expect(parentGroup).toBeVisible();

  // Create a sub-group inside Project Alpha.
  await parentGroup.locator('> .group-head').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New Sub-Group…' }).click();
  const subInput = parentGroup.getByPlaceholder('Sub-group name');
  await subInput.fill('Level 1');
  await subInput.press('Enter');

  const subGroup = parentGroup.locator('section.file-subgroup[data-group-id]', { hasText: 'Level 1' });
  await expect(subGroup).toBeVisible();

  // Add plan.pdf to the sub-group and marks.pdf to the parent group via Recents context menu.
  const recents = page.locator('.recents');
  await recents.locator('li[data-id]', { hasText: 'plan.pdf' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Add to Group' }).hover();
  await page.getByRole('menuitem', { name: 'Project Alpha / Level 1', exact: true }).click();

  await recents.locator('li[data-id]', { hasText: 'marks.pdf' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Add to Group' }).hover();
  await page.getByRole('menuitem', { name: 'Project Alpha', exact: true }).click();

  // Parent count includes sub-group files (2); sub-group count is 1.
  await expect(parentGroup.locator('> .group-head .count')).toHaveText('2');
  await expect(subGroup.locator('> .group-head .count')).toHaveText('1');
  await expect(subGroup.locator('li[data-id] .name')).toHaveText(['plan.pdf']);

  // Close all open documents, then Open All on the parent group opens both direct and sub-group files.
  await app.cmd('file.close');
  await app.cmd('file.close');
  await expect.poll(async () => (await app.documents()).length).toBe(0);

  await parentGroup.locator('> .group-head').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open All (2)' }).click();
  await expect.poll(async () => (await app.documents()).map((d) => d.name).sort()).toEqual(['marks.pdf', 'plan.pdf']);

  // Move the sub-group out to Top Level.
  await subGroup.locator('> .group-head').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Group' }).hover();
  await page.getByRole('menuitem', { name: 'Top Level' }).click();

  await expect(parentGroup.locator('section.file-subgroup')).toHaveCount(0);
  await expect(parentGroup.locator('> .group-head .count')).toHaveText('1');
  const promoted = page.locator('.library > section.file-group[data-group-id]', { hasText: 'Level 1' });
  await expect(promoted).toBeVisible();
  await expect(promoted.locator('> .group-head .count')).toHaveText('1');
});

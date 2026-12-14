import { expect, test } from '../support/app.ts';

// The tuning numbers in Preferences (limits for the chat, checkpoints, Smart Fill on scans, punch
// report snapshots, the hot folder, relay sessions and Dropbox sign-in): one on each page is
// changed, saved, and kept; a value past its limit is held at the limit.

const saved = (app: { page: import('@playwright/test').Page }, key: string) =>
  app.page.evaluate((k) => (JSON.parse(localStorage.getItem('nb.settings') ?? '{}') as Record<string, unknown>)[k], key);

const CHANGES = [
  { category: 'Interface', tab: 'Chat', label: 'Tool Rounds per Message', value: '20', key: 'chatMaxToolRounds', expected: 20 },
  { category: 'Interface', tab: 'Chat', label: 'Checkpoint after Changes', value: '4', key: 'checkpointEditCount', expected: 4 },
  { category: 'Tools', tab: 'Markup', label: 'Connect Shapes: In-Line Tolerance', value: '5', key: 'connectInLineTolerance', expected: 5 },
  { category: 'Tools', tab: 'Smart Fill', label: 'Speck Size', value: '4', key: 'fillSpeckSize', expected: 4 },
  { category: 'Import/Export', tab: 'Reports', label: 'Snapshot Zoom', value: '12', key: 'punchSnapshotZoom', expected: 12 },
  { category: 'Import/Export', tab: 'Hot Folder', label: 'Settle Time', value: '5', key: 'hotFolderSettleSeconds', expected: 5 },
  { category: 'Advanced', tab: 'Connections', label: 'Relay Check Interval', value: '30', key: 'relayPollSeconds', expected: 30 },
];

test('a tuning number on each Preferences page is saved and kept', async ({ app }) => {
  await app.cmd('file.preferences');
  const dialog = app.page.getByRole('dialog');
  for (const c of CHANGES) {
    await dialog.getByRole('tab', { name: c.category, exact: true }).click();
    await dialog.getByRole('tab', { name: c.tab, exact: true }).click();
    const input = dialog.getByLabel(c.label, { exact: true });
    // Each says what it does on hover.
    await expect(input.locator('xpath=..')).toHaveAttribute('title', /\w/);
    await input.fill(c.value);
    await expect(input).toHaveValue(c.value);
  }
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  for (const c of CHANGES) expect(await saved(app, c.key), c.key).toBe(c.expected);

  // Opened again, the dialog shows the kept values.
  await app.cmd('file.preferences');
  await dialog.getByRole('tab', { name: 'Advanced', exact: true }).click();
  await dialog.getByRole('tab', { name: 'Connections', exact: true }).click();
  await expect(dialog.getByLabel('Relay Check Interval', { exact: true })).toHaveValue('30');
});

test('a tuning number past its limit is held at the limit', async ({ app }) => {
  await app.cmd('file.preferences');
  const dialog = app.page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Interface', exact: true }).click();
  await dialog.getByRole('tab', { name: 'Chat', exact: true }).click();
  // The desktop app takes at most 4 pictures in one upload.
  const pictures = dialog.getByLabel('Pictures per Message', { exact: true });
  await pictures.fill('9');
  await expect(pictures).toHaveValue('4');
  // At least one tool round.
  const rounds = dialog.getByLabel('Tool Rounds per Message', { exact: true });
  await rounds.fill('0');
  await expect(rounds).toHaveValue('1');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await saved(app, 'chatPicturesPerMessage')).toBe(4);
  expect(await saved(app, 'chatMaxToolRounds')).toBe(1);
});

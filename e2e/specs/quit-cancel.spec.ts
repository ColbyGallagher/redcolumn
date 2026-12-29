import { expect, test, type App } from '../support/app.ts';

// Desktop only: what a quit that was called off leaves behind.
const A: [number, number] = [300, 450];
const B: [number, number] = [520, 560];

test.describe('quitting with unsaved changes', () => {
  test.skip(({ app }) => app.kind !== 'desktop', 'quitting belongs to the desktop app');

  async function markUp(app: App) {
    await app.answerOpenDialog(app.fixture('plan.pdf'));
    await app.cmd('file.open');
    await expect.poll(async () => (await app.documents()).length).toBe(1);
    await app.tool('rect');
    await app.drag(A, B);
    await expect.poll(async () => (await app.raw()).length).toBe(1);
  }
  const quit = (app: App) => app.electron!.evaluate(({ app }) => void setImmediate(() => app.quit()));
  const question = (app: App) => app.page.getByRole('dialog', { name: 'Save changes?' });

  test('called off, it is forgotten: a later close closes only its own window', async ({ app }) => {
    await markUp(app);
    await quit(app);
    await question(app).getByRole('button', { name: 'Cancel' }).click();
    await expect(question(app)).toBeHidden();

    await app.answerOpenDialog(app.fixture('plan-rev1.pdf'));
    await app.cmd('file.open');
    await expect.poll(async () => (await app.documents()).length).toBe(2);
    await app.page.locator('.doc-tab[title="plan-rev1.pdf"]').click({ button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Move to New Window' }).click();
    const other = await app.secondWindow();

    const first = await app.electron!.browserWindow(app.page);
    await first.evaluate((win) => void win.close());
    await question(app).getByRole('button', { name: "Don't Save" }).click();
    await expect.poll(() => app.windowCount()).toBe(1);
    await expect.poll(async () => (await other.documents()).map((d) => d.name)).toEqual(['plan-rev1.pdf']);
  });

  test('not called off, the whole app quits once the changes are dealt with', async ({ app }) => {
    await markUp(app);
    const proc = app.electron!.process();
    await quit(app);
    await question(app).getByRole('button', { name: "Don't Save" }).click();
    await expect.poll(() => proc.exitCode, { timeout: 30_000 }).not.toBeNull();
  });
});

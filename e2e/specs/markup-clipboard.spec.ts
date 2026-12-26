// Ctrl+V after copying markups (issue #735), with the real system clipboard and real key presses.
// The clipboard is read and written from the page, which the desktop app does not allow, so web only.
import { expect, test, type App } from '../support/app.ts';

const editor = (app: App) => app.page.locator('div.text-editor');
const count = async (app: App) => (await app.markups()).length;
const systemText = (app: App) => app.page.evaluate(() => navigator.clipboard.readText());
const setSystemText = (app: App, text: string) => app.page.evaluate((t) => navigator.clipboard.writeText(t), text);

/** Draws a rectangle and copies it, so the app's clipboard holds one markup. */
async function copyRectangle(app: App) {
  await app.tool('rect');
  await app.drag([300, 450], [350, 500]);
  await app.page.evaluate(() => window.__nb.tools.select(window.__nb.tools.store.all().map((m) => m.id)));
  await app.cmd('edit.copy');
}

async function pasteOnPage(app: App) {
  await app.cmd('tool.select');
  await app.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await app.page.keyboard.press('ControlOrMeta+V');
  // Longer than the app's fallback for browsers that send no paste event.
  await app.page.waitForTimeout(300);
}

test.describe('the clipboard after copying markups', () => {
  test.beforeEach(async ({ app }) => {
    test.skip(app.kind !== 'web', 'reads and writes the system clipboard from the page');
    await app.open('plan.pdf');
  });

  test('Ctrl+V pastes the copied markup', async ({ app }) => {
    await copyRectangle(app);
    await expect.poll(() => systemText(app)).toBe('redcolumn markups (1)');
    await pasteOnPage(app);
    expect(await count(app)).toBe(2);
  });

  test('Ctrl+V in a text box pastes neither the marker nor the copied markup, only other text', async ({ app }) => {
    await copyRectangle(app);
    await expect.poll(() => systemText(app)).toBe('redcolumn markups (1)');
    await app.tool('text');
    await app.drag([500, 450], [800, 600]);
    await expect(editor(app)).toBeVisible();
    await app.page.keyboard.type('NOTE ');
    await app.page.keyboard.press('ControlOrMeta+V');
    await setSystemText(app, 'FROM ELSEWHERE');
    await app.page.keyboard.press('ControlOrMeta+V');
    await app.page.keyboard.press('ControlOrMeta+Enter');
    await expect(editor(app)).toHaveCount(0);
    const markups = await app.markups();
    expect(markups.map((m) => m.type).sort()).toEqual(['rect', 'text']);
    expect(markups.find((m) => m.type === 'text')!.text).toBe('NOTE FROM ELSEWHERE');
  });

  test('Ctrl+V in a table cell does not type the marker', async ({ app }) => {
    await copyRectangle(app);
    await expect.poll(() => systemText(app)).toBe('redcolumn markups (1)');
    await app.tool('table');
    await app.drag([500, 450], [800, 600]);
    const dialog = app.page.locator('.modal').filter({ hasText: 'Rows' });
    await dialog.locator('button[type=submit]').click();
    await expect(dialog).toBeHidden();
    await app.cmd('tool.select');
    const cell = await app.at([520, 460]);
    await app.page.mouse.dblclick(cell.x, cell.y);
    const input = app.page.locator('textarea.text-editor');
    await expect(input).toBeFocused();
    await input.fill('');
    await app.page.keyboard.press('ControlOrMeta+V');
    await expect(input).toHaveValue('');
  });

  test('Ctrl+V creates a text box with copied text instead of pasting the old markup', async ({ app }) => {
    await copyRectangle(app);
    await expect.poll(() => systemText(app)).toBe('redcolumn markups (1)');
    await setSystemText(app, 'meeting notes');
    await pasteOnPage(app);
    const markups = await app.markups();
    expect(markups.map((m) => m.type).sort()).toEqual(['rect', 'text']);
    expect(markups.find((m) => m.type === 'text')!.text).toBe('meeting notes');
  });

  test('Ctrl+V with copied text creates a text box when no markup was copied', async ({ app }) => {
    await setSystemText(app, 'hello from clipboard');
    await pasteOnPage(app);
    const markups = await app.markups();
    expect(markups.map((m) => m.type)).toEqual(['text']);
    expect(markups[0]!.text).toBe('hello from clipboard');
  });

  test('Ctrl+V still pastes the markup when the browser refused to write the marker', async ({ app }) => {
    await setSystemText(app, 'older text');
    await app.page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
    });
    await copyRectangle(app);
    expect(await systemText(app)).toBe('older text');
    await pasteOnPage(app);
    expect(await count(app)).toBe(2);
  });
});

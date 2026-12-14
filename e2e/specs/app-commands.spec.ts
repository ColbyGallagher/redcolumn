import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// File, Help and Tools commands that open a picker, a dialog or a tool, each checked on what it
// then does: the file opened, the profile made, the columns added, the view moved.
const { room } = PLAN;

const modal = (app: App, title: string) => app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: title }) });

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

test('file.open opens the PDF picked', async ({ app }) => {
  if (app.kind === 'desktop') await app.answerOpenDialog(app.fixture('plan-rev1.pdf'));
  else {
    // The browser's Open picker (File System Access API), answered with the fixture's bytes.
    const b64 = (await import('node:fs')).readFileSync(app.fixture('plan-rev1.pdf')).toString('base64');
    await app.page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const file = new File([bytes], 'plan-rev1.pdf', { type: 'application/pdf' });
      Object.assign(window, { showOpenFilePicker: async () => [{ kind: 'file', name: file.name, getFile: async () => file }] });
    }, b64);
  }
  await app.cmd('file.open');
  await expect.poll(async () => (await app.documents()).map((d) => [d.name, d.pageCount]), { timeout: 30_000 }).toEqual([['plan-rev1.pdf', PLAN.pageCount]]);
});

test.describe('with plan.pdf open', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('file.shortcuts lists each command with its keys', async ({ app }) => {
    await app.cmd('file.shortcuts');
    const dialog = modal(app, 'Keyboard Shortcuts');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Search shortcuts').fill('Save As');
    await expect(dialog).toContainText(/Ctrl\+Shift\+S|⇧⌘S/);
  });

  test('file.manageProfiles makes a new profile and switches to it', async ({ app }) => {
    await app.cmd('file.manageProfiles');
    const dialog = modal(app, 'Profiles');
    const rows = dialog.locator('.profile-row');
    await expect(rows).toHaveCount(1);
    await dialog.getByRole('button', { name: 'New', exact: true }).click();
    // A new profile starts with its name ready to type.
    const name = dialog.getByPlaceholder('Profile name');
    await name.fill('Site walk');
    await name.press('Enter');
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: 'Site walk' }).click();
    await expect(rows.filter({ hasText: 'Site walk' })).toContainText('Active');
    const active = await app.page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('nb.profiles') ?? '{}') as { profiles: { id: string; name: string }[]; activeId: string };
      return saved.profiles.find((p) => p.id === saved.activeId)?.name;
    });
    expect(active).toBe('Site walk');
  });

  test('tools.columns adds the punch list columns to the document', async ({ app }) => {
    await app.cmd('tools.columns');
    const dialog = modal(app, 'Markup Columns & Statuses');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '+ Punch list columns' }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();
    const set = await app.page.evaluate(() =>
      (window.__nb.tools.store as unknown as { columnSet(): { columns: { name: string }[]; statuses: { name: string }[] } }).columnSet(),
    );
    // The punch list (packages/markup punch.ts): where, which trade, who and when. An item is done when
    // its status is Closed, so the punch statuses follow the five default ones (columns.ts).
    expect(set.columns.map((c) => c.name)).toEqual(['Location', 'Trade', 'Assigned To', 'Due']);
    expect(set.statuses.map((s) => s.name)).toEqual(['None', 'Accepted', 'Rejected', 'Completed', 'Cancelled', 'Open', 'In Progress', 'Ready for Review', 'Closed']);
  });

  test('help.commands finds a command by name and runs it', async ({ app }) => {
    await app.cmd('help.commands');
    const palette = app.page.getByRole('dialog', { name: 'Find tools and commands' });
    await palette.getByLabel('Search commands').fill('Rotate Pages');
    await palette.getByLabel('Search commands').press('Enter');
    await expect(palette).toBeHidden();
    // A quarter turn swaps page 1's width and height.
    await expect.poll(async () => {
      const p = await app.pageInfo(1);
      return [Math.round(p.width), Math.round(p.height)];
    }, { timeout: 20_000 }).toEqual([PLAN.page.height, PLAN.page.width]);
  });

  test('help.docs opens the help, and help.whatsNew the release notes', async ({ app }) => {
    // Record what opens instead of opening it.
    await app.page.evaluate(() => {
      const opened: string[] = [];
      Object.assign(window, { __opened: opened, open: (url: string) => (opened.push(String(url)), null) });
    });
    await app.cmd('help.docs');
    const opened = await app.page.evaluate(() => (window as unknown as { __opened: string[] }).__opened);
    expect(opened).toHaveLength(1);
    expect(new URL(opened[0]!, app.page.url()).pathname).toMatch(/\/help\/index\.html$/);

    await app.cmd('help.whatsNew');
    await expect(modal(app, 'What\'s New in redcolumn')).toBeVisible();
  });

  test('help.logs saves the log file', async ({ app }) => {
    const before = (await app.saved()).length;
    await app.cmd('help.logs');
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(before + 1);
    const file = (await app.saved()).at(-1)!;
    // Named for today (the tests run in UTC).
    expect(file.name).toBe(`redcolumn log ${new Date().toISOString().slice(0, 10)}.txt`);
    expect(file.bytes.length).toBeGreaterThan(0);
  });

  test('help.updates in the browser says updates come with the installed app', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'the desktop app asks GitHub for the latest release');
    await app.cmd('help.updates');
    await expect(app.notice()).toContainText('Updates are checked automatically when the app is installed.');
  });

  test('help.install offers the desktop app', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'only the web app has Install App');
    await app.cmd('help.install');
    const dialog = app.page.getByRole('dialog', { name: 'Install App' });
    await expect(dialog.getByRole('heading', { name: 'Install redcolumn' })).toBeVisible();
    await expect(dialog.getByRole('link', { name: 'All releases' })).toHaveAttribute('href', /\/releases\/latest$/);
  });

  test('tool.pan moves the drawing with the pointer', async ({ app }) => {
    // Zoomed in, so the page is larger than the view both ways and can move both ways.
    await app.page.evaluate(() => window.__nb.viewer.zoomToRect({ x: 250, y: 150, w: 300, h: 200 }));
    await app.tool('pan');
    expect((await app.command('tool.pan')).checked).toBe(true);
    const before = await app.at([room.x, room.y]);
    await app.page.mouse.move(before.x, before.y);
    await app.page.mouse.down();
    await app.page.mouse.move(before.x + 120, before.y + 60, { steps: 8 });
    await app.page.mouse.up();
    const after = await app.at([room.x, room.y]);
    expect(after.x - before.x).toBeCloseTo(120, 0);
    expect(after.y - before.y).toBeCloseTo(60, 0);
  });

  test('tool.zoomBox zooms to the box dragged', async ({ app }) => {
    const zoom = () => app.page.evaluate(() => window.__nb.viewer.getView().zoom);
    const fitted = await zoom();
    await app.tool('zoomBox');
    expect((await app.command('tool.zoomBox')).checked).toBe(true);
    await app.drag([room.x, room.y], [room.x + room.w, room.y + room.h]);
    // The room (200 x 100 pt) now fills the view: much closer than the whole 1224 x 792 pt page.
    await expect.poll(zoom).toBeGreaterThan(fitted * 3);
    // ...and is in the middle of it.
    const centre = await app.at([room.x + room.w / 2, room.y + room.h / 2]);
    const stage = (await app.page.locator('main.stage').first().boundingBox())!;
    expect(Math.abs(centre.x - (stage.x + stage.width / 2))).toBeLessThan(stage.width * 0.1);
    expect(Math.abs(centre.y - (stage.y + stage.height / 2))).toBeLessThan(stage.height * 0.1);
  });

  test('tool.dynamicZoom zooms in dragging up and out dragging down', async ({ app }) => {
    const zoom = () => app.page.evaluate(() => window.__nb.viewer.getView().zoom);
    await app.tool('dynamicZoom');
    expect((await app.command('tool.dynamicZoom')).checked).toBe(true);
    const start = await zoom();
    await app.drag([room.x, room.y + 50], [room.x, room.y - 50]);
    const zoomedIn = await zoom();
    expect(zoomedIn).toBeGreaterThan(start);
    await app.drag([room.x, room.y - 50], [room.x, room.y + 100]);
    expect(await zoom()).toBeLessThan(zoomedIn);
  });
});

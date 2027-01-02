// The signed-in person changing in one browser, against a real redcolumn server: an open server
// document, signing out from the side panel, one still downloading, an upload under way, and a
// second window, with and without word from the other. Nothing of one person's may be shown to,
// sent as or recorded against another.
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type BrowserContext, type Page, type Route, type WebSocketRoute } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { documentRows } from '../../support/documents';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';
const BEN_PASSWORD = 'fictional-pass-246801';

interface Person {
  email: string;
  password: string;
}

interface Markup {
  id: string;
  author: string;
}

async function drawingPdf(title: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawRectangle({ x: 30, y: 30, width: 782, height: 535, borderWidth: 1, opacity: 0 });
  page.drawText(title, { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

async function newContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
}

async function newWindow(context: BrowserContext, errors: string[], who: string): Promise<Page> {
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
  page.on('console', (message) => {
    // A signed-out visit hears 401, and a request made for someone else 409.
    if (message.type() === 'error' && !/status of (401|409)/.test(message.text())) errors.push(`${who}: ${message.text()}`);
  });
  return page;
}

const panel = (page: Page) => page.locator('.panel.side .server-projects');
const projectRow = (page: Page, project: string) => panel(page).locator('.server-project-row', { hasText: project });
/** The overview or a project's view, in the main area. */
const view = (page: Page) => page.locator('.server-view');
const documents = (page: Page, project: string) => view(page).getByRole('region', { name: `Documents in ${project}` });
const documentItem = (page: Page, project: string, number: string) => documentRows(documents(page, project), number);
const docTab = (page: Page, name: string) => page.locator('.doc-tab:not(.view-tab)', { hasText: name });
const viewTabs = (page: Page) => page.locator('.doc-tab.view-tab');
const synced = (page: Page) => page.locator('.sync-status[data-sync-state="synced"]');
/** Every open document's tab; with none, the strip shows a placeholder. */
const openTabs = (page: Page) => page.locator('.doc-tab:not(.empty):not(.view-tab)');
const signedInNote = (page: Page, email: string) => panel(page).locator('.rc-note', { hasText: email });

const markups = (page: Page): Promise<Markup[]> =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store?.all() ?? [])) as Markup[]);
const authors = async (page: Page) => (await markups(page)).map((m) => m.author).sort();

/** Forgets the view tabs kept for a reload, so a window opened next starts at the start screen. */
async function forgetViews(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('redcolumn.serverViews:')) localStorage.removeItem(key);
  });
}

/** Shows a project's view, from its row in the side panel. */
async function openProject(page: Page, project: string): Promise<void> {
  await projectRow(page, project).click();
  await expect(documents(page, project)).toBeVisible();
}

async function openDrawing(page: Page, project: string, number = 'A-101'): Promise<void> {
  await openProject(page, project);
  await documentItem(page, project, number).getByRole('button', { name: 'Open' }).click();
  await expect(docTab(page, number)).toHaveAttribute('aria-selected', 'true');
  await expect(synced(page)).toBeVisible();
  await page.waitForFunction(() => !!window.__nb.tools.store);
}

async function drawRectangle(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  await page.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 6 });
  await page.mouse.up();
}

/** The session cookie goes, and the panel finds out on Refresh. */
async function endSession(page: Page): Promise<void> {
  await page.context().clearCookies();
  await panel(page).getByRole('button', { name: 'Refresh' }).click();
  await expect(panel(page)).toContainText('Sign in to see your server projects.');
}

async function signInFromPanel(page: Page, person: Person): Promise<void> {
  await panel(page).getByRole('button', { name: 'Sign in', exact: true }).click();
  // The button is replaced by the form, which takes the focus it had.
  await expect(panel(page).getByLabel('Email')).toBeFocused();
  await panel(page).getByLabel('Email').fill(person.email);
  await panel(page).getByLabel('Password').fill(person.password);
  await panel(page).getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(signedInNote(page, person.email)).toBeVisible();
}

async function signInOnStart(page: Page, person: Person): Promise<void> {
  await page.getByRole('button', { name: 'Sign in', exact: true }).last().waitFor();
  const card = page.locator('.connect-card');
  await card.getByLabel('Email').fill(person.email);
  await card.getByLabel('Password').fill(person.password);
  await card.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(signedInNote(page, person.email)).toBeVisible();
}

/** Lets a test cut this browser's WebSockets, and let them back. */
async function cuttableSockets(context: BrowserContext) {
  let down = false;
  const open = new Set<WebSocketRoute>();
  /** Every frame a page has sent to the server, parsed. */
  const sent: { type: string; ops?: unknown[] }[] = [];
  await context.routeWebSocket(/\/ws$/, (socket) => {
    if (down) return void socket.close({ code: 4000 });
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      sent.push(JSON.parse(String(message)) as { type: string });
      server.send(message);
    });
    open.add(socket);
  });
  return {
    sent,
    cut: async (cut: boolean) => {
      down = cut;
      if (!cut) return;
      await Promise.all([...open].map((socket) => socket.close({ code: 4000 })));
      open.clear();
    },
  };
}

/** Holds the next request matching `url` until `release`, which says what becomes of it. */
async function holdNext(page: Page, url: RegExp) {
  let caught!: (route: Route) => void;
  const route = new Promise<Route>((resolve) => (caught = resolve));
  await page.route(url, (r) => caught(r), { times: 1 });
  return route;
}

/** An admin with a project holding one drawing, and a reviewer invited to it. */
async function setUp(browser: Browser, errors: string[]) {
  const project = `Slipway Sheds ${randomUUID().slice(0, 6)}`;
  const ada: Person = { email: EMAIL, password: PASSWORD };
  const ben: Person = { email: `ben.${randomUUID().slice(0, 8)}@example.test`, password: BEN_PASSWORD };

  const context = await newContext(browser);
  const page = await newWindow(context, errors, 'first window');
  const sockets = await cuttableSockets(context);
  await page.goto(`${SERVER}/`);
  await signInOnStart(page, ada);
  await panel(page).getByRole('button', { name: 'New project' }).click();
  await panel(page).getByLabel('Project name').fill(project);
  await panel(page).getByRole('button', { name: 'Create project' }).click();
  await openProject(page, project);
  await documents(page, project)
    .getByTestId('add-pdf-input')
    .setInputFiles({ name: 'A-101.pdf', mimeType: 'application/pdf', buffer: await drawingPdf('GROUND FLOOR PLAN  A-101') });
  await expect(documentItem(page, project, 'A-101').getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await view(page).getByRole('button', { name: 'Members', exact: true }).click();
  const members = page.getByRole('dialog', { name: 'Members' });
  await members.locator('.review-invite-form select').selectOption('reviewer');
  await members.getByRole('button', { name: 'Create invite link' }).click();
  const link = members.locator('.review-invite-link-field input');
  await expect(link).toHaveValue(/\/invite\//);
  const token = (await link.inputValue()).split('/').pop()!;
  await members.getByRole('button', { name: 'Close' }).click();

  const joining = await newContext(browser);
  const joinPage = await newWindow(joining, errors, 'invitation');
  await joinPage.goto(`${SERVER}/#/invite/${token}`);
  await joinPage.getByLabel('Email').fill(ben.email);
  await joinPage.getByLabel('Display name').fill('Ben Reviewer');
  await joinPage.getByLabel('Password', { exact: true }).fill(ben.password);
  await joinPage.getByLabel('Confirm password').fill(ben.password);
  await joinPage.getByRole('button', { name: 'Create account & accept' }).click();
  await expect(projectRow(joinPage, project)).toBeVisible();
  await joining.close();

  const adaName = await page.evaluate(async () => ((await (await fetch('/auth/me')).json()) as { user: { name: string } }).user.name);
  return { project, ada, adaName, ben, context, page, sockets };
}

test("an open document, and what it has not sent, stay with the person who opened it", async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, ada, adaName, ben, context, page, sockets } = await setUp(browser, errors);
  let fetched = 0;
  page.on('request', (request) => {
    if (/\/revisions\/[^/]+\/file$/.test(new URL(request.url()).pathname)) fetched += 1;
  });

  // The admin draws while offline, so the markup is unsent, and then the session ends.
  await openDrawing(page, project);
  await sockets.cut(true);
  await expect(synced(page)).toHaveCount(0);
  await drawRectangle(page, [0.3, 0.3], [0.45, 0.45]);
  await expect(page.locator('.sync-status-main')).toContainText('pending');
  await endSession(page);

  // Whoever is there now can add nothing to the admin's document.
  await expect(page.locator('.sync-status[data-sync-state="signed-out"]')).toBeVisible();
  await drawRectangle(page, [0.55, 0.55], [0.7, 0.7]);
  expect(await markups(page)).toHaveLength(1);
  await sockets.cut(false);

  // Someone else signs in: the admin's tab goes, and nothing of it was sent.
  sockets.sent.length = 0;
  await signInFromPanel(page, ben);
  await expect(docTab(page, 'A-101')).toHaveCount(0);
  await expect(page.locator('.sync-status')).toHaveCount(0);
  await expect(page.getByText('Someone else signed in, so the server documents open here were closed.')).toBeVisible();
  expect(sockets.sent.filter((frame) => frame.type === 'send')).toHaveLength(0);

  // Opening it fetches it afresh, as theirs, without the admin's unsent markup.
  await openDrawing(page, project);
  expect(fetched).toBe(2);
  expect(await markups(page)).toHaveLength(0);
  await drawRectangle(page, [0.55, 0.55], [0.7, 0.7]);
  await expect.poll(() => authors(page)).toEqual(['Ben Reviewer']);
  await expect(synced(page)).toBeVisible();
  await page.screenshot({ path: info.outputPath('account-switch-second-person.png') });

  // The admin comes back: the reviewer's tab goes, and the unsent markup is sent as the admin's.
  await endSession(page);
  await signInFromPanel(page, ada);
  await expect(docTab(page, 'A-101')).toHaveCount(0);
  await openDrawing(page, project);
  await expect.poll(() => authors(page), { timeout: 30_000 }).toEqual([adaName, 'Ben Reviewer'].sort());
  await expect(synced(page)).toBeVisible();
  await expect(page.locator('.sync-rejected-toggle')).toHaveCount(0);

  // The same person signing in again carries on in the tab they had.
  await endSession(page);
  await expect(page.locator('.sync-status[data-sync-state="signed-out"]')).toBeVisible();
  await signInFromPanel(page, ada);
  await expect(docTab(page, 'A-101')).toHaveCount(1);
  await expect(synced(page)).toBeVisible();
  await drawRectangle(page, [0.2, 0.65], [0.3, 0.75]);
  await expect.poll(() => authors(page)).toEqual([adaName, adaName, 'Ben Reviewer'].sort());
  await expect(synced(page)).toBeVisible();

  // Reloading signed in leaves a closed side panel closed.
  await page.locator('nav button[data-panel="projects"]').click();
  await expect(panel(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Server workspace' })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(panel(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Show projects' }).click();
  await expect(panel(page)).toBeVisible();

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('signing out from the side panel closes open documents, keeps what is unsent, and only its author gets it back', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, ada, adaName, ben, context, page, sockets } = await setUp(browser, errors);
  // Signing out with changes not yet sent asks first; these mean to sign out.
  page.on('dialog', (dialog) => void dialog.accept());
  const signOut = async () => {
    await panel(page).getByRole('button', { name: 'Sign out' }).click();
    await expect(panel(page)).toContainText('Sign in to see your server projects.');
  };
  const closed = async () => {
    await expect(openTabs(page)).toHaveCount(0);
    await expect(page.locator('.sync-status')).toHaveCount(0);
    await expect(page.getByText('You signed out, so the server documents open here were closed.')).toBeVisible();
  };

  // A change drawn offline is unsent when the admin signs out with the document in front.
  await openDrawing(page, project);
  await sockets.cut(true);
  await expect(synced(page)).toHaveCount(0);
  await drawRectangle(page, [0.3, 0.3], [0.45, 0.45]);
  await expect(page.locator('.sync-status-main')).toContainText('pending');
  await signOut();

  // The document closes with the project's view tab.
  await closed();
  await expect(viewTabs(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('sidebar-signed-out.png') });

  // The same person: opening the drawing again sends what was kept.
  sockets.sent.length = 0;
  await sockets.cut(false);
  await signInFromPanel(page, ada);
  await expect(openTabs(page)).toHaveCount(0);
  await openDrawing(page, project);
  await expect.poll(() => authors(page), { timeout: 30_000 }).toEqual([adaName]);
  await expect(synced(page)).toBeVisible();
  await expect.poll(() => sockets.sent.filter((frame) => frame.type === 'send').length).toBeGreaterThan(0);

  // Signed out again from behind the project's view, with another change unsent.
  await sockets.cut(true);
  await expect(synced(page)).toHaveCount(0);
  await drawRectangle(page, [0.2, 0.65], [0.3, 0.75]);
  await expect(page.locator('.sync-status-main')).toContainText('pending');
  await openProject(page, project);
  await signOut();
  await expect(view(page)).toHaveCount(0);
  await closed();

  // Someone else: nothing of the admin's is open or sent.
  sockets.sent.length = 0;
  await sockets.cut(false);
  await signInFromPanel(page, ben);
  await expect(openTabs(page)).toHaveCount(0);
  await expect(viewTabs(page)).toHaveCount(0);
  await page.waitForTimeout(1000);
  expect(sockets.sent.filter((frame) => frame.type === 'send')).toHaveLength(0);
  await openDrawing(page, project);
  await expect.poll(() => authors(page)).toEqual([adaName]);

  // What was unsent was kept for its author, and goes as theirs once they open the drawing again.
  await signOut();
  await signInFromPanel(page, ada);
  await expect(openTabs(page)).toHaveCount(0);
  await openDrawing(page, project);
  await expect.poll(() => authors(page), { timeout: 30_000 }).toEqual([adaName, adaName]);
  await expect(synced(page)).toBeVisible();
  await expect(page.locator('.sync-rejected-toggle')).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('a revision still downloading, and a PDF still uploading, do not carry over to the next person', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, ada, ben, context, page, sockets } = await setUp(browser, errors);

  // The download has answered the admin, but does not arrive until someone else is signed in.
  const download = holdNext(page, /\/revisions\/[^/]+\/file$/);
  await openProject(page, project);
  await documentItem(page, project, 'A-101').getByRole('button', { name: 'Open' }).click();
  const held = await download;
  const response = await held.fetch();
  expect(response.status()).toBe(200);
  await endSession(page);
  await signInFromPanel(page, ben);
  sockets.sent.length = 0;
  await held.fulfill({ response });
  await page.waitForTimeout(1500);
  await expect(openTabs(page)).toHaveCount(0);
  await expect(page.locator('.sync-status')).toHaveCount(0);
  expect(sockets.sent).toHaveLength(0);
  // Their own open works, and what they draw is theirs.
  await openDrawing(page, project);
  await drawRectangle(page, [0.3, 0.3], [0.45, 0.45]);
  await expect.poll(() => authors(page)).toEqual(['Ben Reviewer']);
  await expect(synced(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+w');
  await expect(openTabs(page)).toHaveCount(0);

  // An upload the admin started is held on its way out, and let go with the reviewer's cookie, as
  // one made after slow hashing or a retry would be.
  await endSession(page);
  await signInFromPanel(page, ada);
  await openProject(page, project);
  const create = holdNext(page, /\/uploads$/);
  await documents(page, project)
    .getByTestId('add-pdf-input')
    .setInputFiles({ name: 'A-900.pdf', mimeType: 'application/pdf', buffer: await drawingPdf('NOT FOR ISSUE  A-900') });
  const upload = await create;
  const asked = await upload.request().allHeaders();
  await endSession(page);
  await signInFromPanel(page, ben);
  const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
  const refused = await upload.fetch({ headers: { ...asked, cookie } });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toEqual({ error: 'user_changed' });
  const uploadRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/uploads')) uploadRequests.push(`${request.method()} ${request.url()}`);
  });
  await upload.fulfill({ response: refused });
  await page.waitForTimeout(1500);
  expect(uploadRequests).toEqual([]);
  await panel(page).getByRole('button', { name: 'Refresh' }).click();
  await openProject(page, project);
  await expect(documentItem(page, project, 'A-101')).toBeVisible();
  await expect(documentItem(page, project, 'A-900')).toHaveCount(0);
  await expect(documents(page, project).locator('.review-upload')).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

for (const told of [true, false]) {
  test(`a window ${told ? 'told' : 'not told'} that another signed someone else in gives nothing of its own away`, async ({ browser }) => {
    test.skip(!SERVER, 'E2E_SERVER_URL is not set');
    test.setTimeout(180_000);
    const errors: string[] = [];
    const { project, ada, adaName, ben, context, page: setUpPage, sockets } = await setUp(browser, errors);
    // What was open in the window it was set up in would come back in these.
    await forgetViews(setUpPage);
    await setUpPage.close();

    const first = await newWindow(context, errors, 'window that stays');
    // Without word from the other window, only what its requests and socket hear can stop it.
    if (!told) await first.addInitScript(() => Object.defineProperty(window, 'BroadcastChannel', { value: undefined }));
    await first.goto(`${SERVER}/`);
    await first.getByRole('button', { name: 'Show projects' }).click();
    await openDrawing(first, project);
    await sockets.cut(true);
    await expect(synced(first)).toHaveCount(0);
    await drawRectangle(first, [0.3, 0.3], [0.45, 0.45]);
    await expect(first.locator('.sync-status-main')).toContainText('pending');
    await first.waitForTimeout(500);

    const second = await newWindow(context, errors, 'window that switches');
    await second.goto(`${SERVER}/`);
    await second.locator('.connect-card').getByRole('button', { name: 'Sign out' }).click();
    await signInOnStart(second, ben);
    sockets.sent.length = 0;
    // Told, it closes at once, with no connection. Not told, it finds out when it reconnects.
    if (told) await expect(docTab(first, 'A-101')).toHaveCount(0);
    await sockets.cut(false);
    await expect(docTab(first, 'A-101')).toHaveCount(0, { timeout: 30_000 });
    await expect(first.locator('.sync-status')).toHaveCount(0);
    await first.waitForTimeout(1000);
    expect(sockets.sent.filter((frame) => frame.type === 'send')).toHaveLength(0);

    // The reviewer sees nothing of the admin's unsent markup.
    await openDrawing(second, project);
    expect(await markups(second)).toHaveLength(0);
    await second.keyboard.press('ControlOrMeta+w');

    // The admin signs in again: the markup is sent, as theirs.
    await panel(second).getByRole('button', { name: 'Sign out' }).click();
    await signInOnStart(second, ada);
    await openDrawing(second, project);
    await expect.poll(() => authors(second), { timeout: 30_000 }).toEqual([adaName]);

    expect(errors, errors.join('\n')).toEqual([]);
    await context.close();
  });
}

test('a window not told, and not brought back to, closes the drawings of whoever was signed in before', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, ben, context, page: setUpPage, sockets } = await setUp(browser, errors);
  await forgetViews(setUpPage);
  await setUpPage.close();

  const first = await newWindow(context, errors, 'window left in the background');
  // No word from the other window, and neither focus nor visibility to prompt a look.
  await first.addInitScript(() => {
    Object.defineProperty(window, 'BroadcastChannel', { value: undefined });
    for (const target of [window, document]) {
      const add = target.addEventListener.bind(target);
      target.addEventListener = ((type: string, ...rest: [EventListener]) => {
        if (type !== 'focus' && type !== 'visibilitychange') add(type, ...rest);
      }) as typeof target.addEventListener;
    }
  });
  await first.goto(`${SERVER}/`);
  await first.getByRole('button', { name: 'Show projects' }).click();
  await openDrawing(first, project);

  const second = await newWindow(context, errors, 'window that switches');
  await second.goto(`${SERVER}/`);
  await second.locator('.connect-card').getByRole('button', { name: 'Sign out' }).click();
  await signInOnStart(second, ben);
  sockets.sent.length = 0;

  await expect(docTab(first, 'A-101')).toHaveCount(0, { timeout: 20_000 });
  await expect(first.locator('.sync-status')).toHaveCount(0);
  expect(sockets.sent.filter((frame) => frame.type === 'send')).toHaveLength(0);
  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

/** A window that gets no word from others, and is never brought back to. */
const unTold = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(window, 'BroadcastChannel', { value: undefined });
    for (const target of [window, document]) {
      const add = target.addEventListener.bind(target);
      target.addEventListener = ((type: string, ...rest: [EventListener]) => {
        if (type !== 'focus' && type !== 'visibilitychange' && type !== 'storage') add(type, ...rest);
      }) as typeof target.addEventListener;
    }
  });

/** Opens a PDF from this computer in a tab of its own. */
const openFile = async (page: Page, name: string) => {
  await page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name, mimeType: 'application/pdf', buffer: await drawingPdf(name) });
  await expect(page.locator('.doc-tab', { hasText: name.replace(/\.pdf$/, '') })).toHaveAttribute('aria-selected', 'true');
};

test('signing out in one window closes the project drawings in the others, and keeps files open', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, ada, adaName, context, page: setUpPage, sockets } = await setUp(browser, errors);
  await forgetViews(setUpPage);
  await setUpPage.close();

  const told = await newWindow(context, errors, 'window that is told');
  await told.goto(`${SERVER}/`);
  await told.getByRole('button', { name: 'Show projects' }).click();
  await openFile(told, 'site-notes.pdf');
  await openDrawing(told, project);
  const missed = await newWindow(context, errors, 'window that is not told');
  await unTold(missed);
  await missed.goto(`${SERVER}/`);
  await openDrawing(missed, project);
  await sockets.cut(true);
  await expect(synced(told)).toHaveCount(0);
  await drawRectangle(told, [0.3, 0.3], [0.45, 0.45]);
  await expect(told.locator('.sync-status-main')).toContainText('pending');
  await told.waitForTimeout(500);

  const leaving = await newWindow(context, errors, 'window that signs out');
  await leaving.goto(`${SERVER}/`);
  await leaving.locator('.connect-card').getByRole('button', { name: 'Sign out' }).click();
  await expect(docTab(told, 'A-101')).toHaveCount(0);
  await expect(told.locator('.doc-tab', { hasText: 'site-notes' })).toHaveCount(1);
  await sockets.cut(false);
  await expect(docTab(missed, 'A-101')).toHaveCount(0, { timeout: 30_000 });

  // The same person again: what was not sent goes when they open the drawing.
  await signInOnStart(leaving, ada);
  await openDrawing(leaving, project);
  await expect.poll(() => authors(leaving), { timeout: 30_000 }).toEqual([adaName]);

  // The window that was not told hears its socket refused once the sign-in is over.
  const unexpected = errors.filter((error) => !/WebSocket connection to .+ failed: HTTP Authentication failed/.test(error));
  expect(unexpected, unexpected.join('\n')).toEqual([]);
  await context.close();
});

test('a server out of reach closes nothing, and a sign-in that expired locks the drawings in every window', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, context, page: setUpPage, sockets } = await setUp(browser, errors);
  await forgetViews(setUpPage);
  await setUpPage.close();
  const windows: Page[] = [];
  for (const who of ['one', 'two']) {
    const page = await newWindow(context, errors, who);
    await page.goto(`${SERVER}/`);
    await page.getByRole('button', { name: 'Show projects' }).click();
    await openDrawing(page, project);
    windows.push(page);
  }

  await context.route(/\/(auth|api)\//, (route) => route.abort());
  await sockets.cut(true);
  // Long enough for each window to have looked more than once.
  await windows[0]!.waitForTimeout(12_000);
  for (const page of windows) {
    await expect(docTab(page, 'A-101')).toHaveCount(1);
    await expect(page.locator('.sync-status[data-sync-state="signed-out"]')).toHaveCount(0);
  }

  await context.unroute(/\/(auth|api)\//);
  await context.clearCookies();
  await sockets.cut(false);
  for (const page of windows) {
    await expect(page.locator('.sync-status[data-sync-state="signed-out"]')).toBeVisible({ timeout: 40_000 });
    await expect(docTab(page, 'A-101')).toHaveCount(1);
  }

  await context.close();
});

test("view tabs come back after a reload for the person who had them, and are not shown to someone else", async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, ada, ben, context, page } = await setUp(browser, errors);
  const showPanel = async () => {
    if (await panel(page).count()) return;
    await page.locator('nav button[data-panel="projects"]').click();
    await expect(panel(page)).toBeVisible();
  };

  // The admin has the project open since setting up, and the overview after it, the project in front.
  await showPanel();
  await panel(page).getByRole('button', { name: 'All projects' }).click();
  await openProject(page, project);
  await expect(viewTabs(page)).toHaveCount(2);

  await page.reload();
  await expect(viewTabs(page)).toHaveCount(2);
  await expect(viewTabs(page).nth(0)).toContainText(project);
  await expect(viewTabs(page).nth(1)).toContainText('All projects');
  await expect(documents(page, project)).toBeVisible();

  // Signing out and in again as the same person, on this page, brings them back too.
  await showPanel();
  await panel(page).getByRole('button', { name: 'Sign out' }).click();
  await expect(panel(page)).toContainText('Sign in to see your server projects.');
  await expect(viewTabs(page)).toHaveCount(0);
  await signInFromPanel(page, ada);
  await expect(viewTabs(page)).toHaveCount(2);
  await expect(viewTabs(page).nth(0)).toContainText(project);
  await expect(viewTabs(page).nth(1)).toContainText('All projects');

  // Someone else signing in finds none of them, here or after a reload.
  await showPanel();
  await panel(page).getByRole('button', { name: 'Sign out' }).click();
  await expect(panel(page)).toContainText('Sign in to see your server projects.');
  await expect(viewTabs(page)).toHaveCount(0);
  await signInFromPanel(page, ben);
  await expect(viewTabs(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Server workspace' })).toBeVisible();
  await expect(viewTabs(page)).toHaveCount(0);
  await expect(page.locator('.server-view')).toHaveCount(0);

  // Theirs were kept meanwhile: the admin signing back in and reloading has them again.
  await showPanel();
  await panel(page).getByRole('button', { name: 'Sign out' }).click();
  await expect(panel(page)).toContainText('Sign in to see your server projects.');
  await signInFromPanel(page, ada);
  await page.reload();
  await expect(viewTabs(page)).toHaveCount(2);
  await expect(viewTabs(page).nth(0)).toContainText(project);
  await expect(viewTabs(page).nth(1)).toContainText('All projects');

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('signing out with changes not yet sent asks first; Cancel keeps the person signed in', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { project, ada, context, page, sockets } = await setUp(browser, errors);
  const asked: string[] = [];
  let answer: 'accept' | 'dismiss' = 'dismiss';
  page.on('dialog', (dialog) => {
    asked.push(dialog.message());
    void (answer === 'accept' ? dialog.accept() : dialog.dismiss());
  });
  const signOutButton = panel(page).getByRole('button', { name: 'Sign out' });

  // With everything sent, signing out goes straight through.
  await openDrawing(page, project);
  await drawRectangle(page, [0.3, 0.3], [0.45, 0.45]);
  await expect(synced(page)).toBeVisible();
  await expect.poll(() => markups(page).then((m) => m.length)).toBe(1);
  await signOutButton.click();
  await expect(panel(page)).toContainText('Sign in to see your server projects.');
  expect(asked).toEqual([]);
  await expect(openTabs(page)).toHaveCount(0);
  await signInFromPanel(page, ada);
  await openDrawing(page, project);

  // With a change not sent, it asks, and Cancel leaves everything as it was.
  await sockets.cut(true);
  await expect(synced(page)).toHaveCount(0);
  await drawRectangle(page, [0.55, 0.55], [0.7, 0.7]);
  await expect(page.locator('.sync-status-main')).toContainText('pending');
  await signOutButton.click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatch(/not been sent/);
  expect(asked[0]).toMatch(/kept/);
  expect(asked[0]).toMatch(/signs in here again/);
  await expect(signedInNote(page, ada.email)).toBeVisible();
  await expect(page.locator('.sync-status[data-sync-state="signed-out"]')).toHaveCount(0);
  expect(await markups(page)).toHaveLength(2);

  // Agreeing signs out, and the change is sent when the same person signs in again.
  answer = 'accept';
  await signOutButton.click();
  await expect(panel(page)).toContainText('Sign in to see your server projects.');
  expect(asked).toHaveLength(2);
  await sockets.cut(false);
  await signInFromPanel(page, ada);
  await openDrawing(page, project);
  await expect.poll(() => markups(page).then((m) => m.length), { timeout: 30_000 }).toBe(2);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

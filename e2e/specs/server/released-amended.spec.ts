// What the receiving side of a released comment sees while the sending side amends it, against a real
// redcolumn server with two sides. Skipped unless E2E_SERVER_URL names a server; see
// server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([842, 595]).drawText('PIER CAP  S-420', { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

async function newPage(browser: Browser, errors: string[], who: string, signedInAs?: Page): Promise<Page> {
  // Cookies only: a session carried over this way has nothing of the documents saved, as on another computer.
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'en-US', storageState: await signedInAs?.context().storageState() });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
  return page;
}

const comments = (page: Page): Promise<string[]> => page.evaluate(() => window.__nb.tools.store.all().map((m) => (m as { comment?: string }).comment ?? ''));
const documentsList = (page: Page) => page.getByRole('region', { name: /^Documents in / });
const synced = (page: Page) => expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });

async function openDrawing(page: Page, project: string) {
  await page.locator('.server-project-row', { hasText: project }).click();
  await documentsList(page).getByRole('button', { name: 'Open' }).click();
  await synced(page);
  await page.waitForFunction(() => !!window.__nb.tools.store);
}

test('the other side keeps the released comment while it is amended, and gets the change once that is released', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(150_000);
  const errors: string[] = [];
  const project = `Pier Cap ${randomUUID().slice(0, 6)}`;
  const ada = await newPage(browser, errors, 'sender');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  const made = ada.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await ada.getByRole('button', { name: 'Create project' }).click();
  const projectId = ((await (await made).json()) as { project: { id: string } }).project.id;
  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-420 pier.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(documentsList(ada).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });

  // A second person, alone on the other side.
  const email = `lee.${randomUUID().slice(0, 6)}@pier.example`;
  const password = 'fictional-second-pass-86420';
  const invite = await ada.context().request.post(`${SERVER}/api/projects/${projectId}/invites`, { data: { email, name: 'Lee Firm', role: 'reviewer' } });
  const { token } = (await invite.json()) as { token: string };
  const lee = await newPage(browser, errors, 'receiver');
  const accepted = await lee.context().request.post(`${SERVER}/api/invites/${encodeURIComponent(token)}/accept`, { data: { email, name: 'Lee Firm', password } });
  expect(accepted.ok()).toBe(true);
  const { user } = (await accepted.json()) as { user: { id: string } };
  await ada.evaluate(async ([id, leeId]) => {
    const url = `/api/projects/${id}/process`;
    const json = { 'content-type': 'application/json' };
    const current = (await (await fetch(url)).json()) as { version: string; settings: { lanes: { members: unknown[] }[] } };
    const two = (await (await fetch(`${url}/validate`, { method: 'POST', headers: json, body: JSON.stringify({ preset: 'two_sides' }) })).json()) as { settings: { lanes: { name: string; members: unknown[] }[]; gates: { itemKinds: string[] }[] } };
    // Both routes carry everything, so that neither side holds a comment it cannot send.
    const kinds = [...new Set(two.settings.gates.flatMap((g) => g.itemKinds))];
    for (const gate of two.settings.gates) gate.itemKinds = kinds;
    two.settings.lanes.find((l) => l.name === 'Client')!.members = current.settings.lanes[0]!.members.filter((m) => (m as { id: string }).id !== leeId);
    two.settings.lanes.find((l) => l.name === 'Firm')!.members = [{ kind: 'user', id: leeId }];
    const saved = await fetch(url, { method: 'PUT', headers: json, body: JSON.stringify({ settings: two.settings, baseVersion: current.version }) });
    if (!saved.ok) throw new Error(`save failed: ${saved.status} ${await saved.text()}`);
  }, [projectId, user.id] as const);

  await openDrawing(ada, project);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await ada.locator('.pane canvas').first().boundingBox())!;
  await ada.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
  await ada.mouse.down();
  await ada.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45, { steps: 5 });
  await ada.mouse.up();
  await expect.poll(async () => (await comments(ada)).length).toBe(1);
  const markupId = await ada.evaluate(() => window.__nb.tools.store.all()[0]!.id);
  const reword = (text: string) => ada.evaluate(([id, comment]) => window.__nb.tools.store.update(id!, { comment, status: 'open' }), [markupId, text] as const);
  await reword('Lap the bars 600');
  await synced(ada);

  // Submitted, approved and released to the other side.
  const release = () =>
    ada.evaluate(async (id) => {
      const json = { 'content-type': 'application/json' };
      const call = async (path: string, body?: unknown) => {
        const res = await fetch(`/api/projects/${id}${path}`, body === undefined ? {} : { method: 'POST', headers: json, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
        return res.json();
      };
      const { entries } = (await call('/register')) as { entries: { issueId: string }[] };
      const items = [{ kind: 'issue', id: entries[0]!.issueId }];
      const { settings } = (await call('/process')) as { settings: { gates: { id: string; fromLaneId: string; toLaneIds: string[] }[]; lanes: { id: string; name: string }[] } };
      const client = settings.lanes.find((l) => l.name === 'Client')!;
      const gate = settings.gates.find((g) => g.fromLaneId === client.id)!;
      await call('/checking/submit', { items });
      await call('/checking/approve', { items });
      const batchId = `batch_${crypto.randomUUID().replaceAll('-', '')}`;
      await call('/releases', { batchId, gateId: gate.id, targetLaneIds: gate.toLaneIds, items });
      for (let tries = 0; tries < 100; tries++) {
        const batch = (await call(`/releases/batches/${batchId}`)) as { status: string; results: { ok: boolean }[] };
        if (batch.status === 'completed') {
          if (!batch.results.every((r) => r.ok)) throw new Error(JSON.stringify(batch));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('the release did not finish');
    }, projectId);
  await release();

  await lee.goto(`${SERVER}/`);
  await lee.getByRole('button', { name: 'Show projects' }).click();
  await openDrawing(lee, project);
  await expect.poll(() => comments(lee)).toEqual(['Lap the bars 600']);

  await reword('Lap the bars 900');
  await synced(ada);
  // On another computer the drawing is asked of the server whole, and arrives as it was released.
  const elsewhere = await newPage(browser, errors, 'receiver elsewhere', lee);
  await elsewhere.goto(`${SERVER}/`);
  await elsewhere.getByRole('button', { name: 'Show projects' }).click();
  await openDrawing(elsewhere, project);
  await expect.poll(() => comments(elsewhere)).toEqual(['Lap the bars 600']);
  expect(await comments(lee)).toEqual(['Lap the bars 600']);

  // Released again, it reaches the drawing each has open.
  await release();
  for (const page of [lee, elsewhere]) await expect.poll(() => comments(page), { timeout: 30_000 }).toEqual(['Lap the bars 900']);
  expect(errors).toEqual([]);
});

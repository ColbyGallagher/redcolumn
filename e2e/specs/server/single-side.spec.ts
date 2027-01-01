// Sides are not offered: a project with one side shows nothing of them, and one that already has
// several keeps them. Skipped unless E2E_SERVER_URL names a server.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';
const SHOT_DIR = process.env.SINGLE_SIDE_SCREENSHOT_DIR?.trim() ?? '';

const SIDES = /releas|\bsides?\b|\broutes?\b/i;

async function newProject(browser: Browser, name: string): Promise<{ page: Page; id: string }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await context.newPage();
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const panel = page.locator('.panel.side .server-projects');
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill(name);
  const made = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await panel.getByRole('button', { name: 'Create project' }).click();
  const { project } = (await (await made).json()) as { project: { id: string } };
  await expect(panel.locator('.server-project-row', { hasText: name })).toBeVisible();
  return { page, id: project.id };
}

async function open(page: Page, name: string) {
  await page.locator('.panel.side .server-projects .server-project-row', { hasText: name }).click();
  return page.locator('.server-view');
}

/** Saves the project's process as the server has it, after `change`, or after a preset. */
const saveProcess = (page: Page, id: string, change: { preset?: string; defaultDraftVisibility?: string }) =>
  page.evaluate(
    async ([projectId, wanted]) => {
      const url = `/api/projects/${projectId}/process`;
      const headers = { 'content-type': 'application/json' };
      const current = (await (await fetch(url)).json()) as { version: string; settings: { lanes: { members: unknown[] }[] } };
      let settings: object = { ...current.settings, ...wanted };
      if (wanted.preset) {
        const made = (await (await fetch(`${url}/validate`, { method: 'POST', headers, body: JSON.stringify({ preset: wanted.preset }) })).json()) as { settings: { lanes: { members: unknown[] }[]; gates: { itemKinds: string[] }[] } };
        for (const lane of made.settings.lanes) lane.members = current.settings.lanes[0]!.members;
        // Every route carries everything, so that neither side holds a comment it cannot send.
        const kinds = [...new Set(made.settings.gates.flatMap((g) => g.itemKinds))];
        for (const gate of made.settings.gates) gate.itemKinds = kinds;
        settings = made.settings;
      }
      const saved = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ settings, baseVersion: current.version }) });
      if (!saved.ok) throw new Error(`save failed: ${saved.status} ${await saved.text()}`);
    },
    [id, change] as const,
  );

test('a project with one side is offered no sides and says nothing of them', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const name = `Single Team ${randomUUID().slice(0, 6)}`;
  const { page, id } = await newProject(browser, name);
  const view = await open(page, name);

  await view.getByRole('tab', { name: 'Process' }).click();
  const process = view.locator('.process-panel');
  await expect(process.getByRole('radio', { name: /Everyone sees everything/ })).toBeChecked({ timeout: 15_000 });
  await expect(process.getByRole('radiogroup', { name: 'How is this project reviewed?' }).getByRole('radio')).toHaveCount(1);
  await expect(process).not.toContainText(SIDES);
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, 'process-new.png'), fullPage: true });

  await view.getByRole('button', { name: 'Members', exact: true }).click();
  const members = page.getByRole('dialog', { name: 'Members' });
  await expect(members).toContainText('decide who may close issues');
  await expect(members).not.toContainText(SIDES);
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, 'members-new.png') });
  await members.getByRole('button', { name: 'Close' }).click();

  await view.getByRole('tab', { name: 'Help' }).click();
  await expect(view.locator('.project-help-body')).toContainText('What each role may do', { timeout: 15_000 });
  const help = await view.locator('.project-help-body').innerText();
  expect(help.replace(/side by side/gi, '')).not.toMatch(/\bsides?\b|\broutes?\b|releas/i);

  // Private drafts keep one side but leave "Everyone sees everything", which shows more of the page.
  await saveProcess(page, id, { defaultDraftVisibility: 'private' });
  await page.reload();
  await open(page, name);
  await view.getByRole('tab', { name: 'Process' }).click();
  await expect(process.getByRole('heading', { name: 'Drafts', exact: true })).toBeVisible({ timeout: 15_000 });
  await process.locator('summary', { hasText: 'Advanced' }).click();
  await expect(process).not.toContainText(SIDES);
  await expect(process.getByRole('heading', { name: 'View as' })).toHaveCount(0);
  // Closing rules and who may change comments stay.
  await expect(process.getByRole('heading', { name: 'Who can close a comment?' })).toBeVisible();
  await expect(process.getByRole('heading', { name: 'Who can change other people’s comments?' })).toBeVisible();
  // Drafts can be shared again, from the one choice.
  await process.getByRole('combobox', { name: 'Drafts are' }).selectOption('lane');
  await expect(process.getByRole('radio', { name: /Everyone sees everything/ })).toBeChecked();
  await process.getByRole('button', { name: 'Discard changes' }).click();

  await view.getByRole('tab', { name: 'Register' }).click();
  const bar = view.getByRole('region', { name: 'Checking actions' });
  await expect(bar).toContainText('Select items to submit or check.');
  await expect(bar.getByRole('button', { name: 'Submit for check' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Release…' })).toHaveCount(0);
  await page.context().close();
});

test('a project that already has two sides shows them, offers no more, and keeps them when saved', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const name = `Two Sides ${randomUUID().slice(0, 6)}`;
  const { page, id } = await newProject(browser, name);
  await saveProcess(page, id, { preset: 'two_sides' });
  const view = await open(page, name);
  await view.getByRole('tab', { name: 'Process' }).click();

  await expect(view.getByRole('heading', { name: 'Sides', exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(view.getByRole('heading', { name: 'Routes between sides' })).toBeVisible();
  await expect(view.getByRole('radio', { name: /Firm and client \(2 sides\)/ })).toBeChecked();
  await expect(view.getByRole('radio', { name: /Certified review/ })).toHaveCount(0);
  await expect(view.getByRole('button', { name: 'Add a side' })).toHaveCount(0);

  await view.locator('summary', { hasText: 'Advanced' }).click();
  await view.getByLabel('Ticking a comment off closes it').check();
  await view.getByRole('button', { name: 'Save changes' }).click();
  await expect(view.getByText(/^Saved\./)).toBeVisible({ timeout: 15_000 });
  const lanes = await page.evaluate(async (projectId) => {
    const { settings } = (await (await fetch(`/api/projects/${projectId}/process`)).json()) as { settings: { lanes: { name: string }[] } };
    return settings.lanes.map((l) => l.name);
  }, id);
  expect(lanes).toEqual(['Client', 'Firm']);
  await page.context().close();
});

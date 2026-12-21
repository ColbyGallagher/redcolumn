import { expect, test, type App } from '../support/app.ts';

// Tools › Sound and Tools › Video record from the microphone (and camera) and place the clip as a
// file attachment. Chromium's fake devices stand in for them (support/media.ts: a beep and a test
// pattern, with the permission prompt answered).
const A: [number, number] = [300, 450];

async function record(app: App, command: 'tools.sound' | 'tools.video', title: string) {
  await app.open('plan.pdf');
  await app.cmd(command);
  const dialog = app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: title }) });
  await dialog.getByRole('button', { name: /Record/ }).click();
  // Recording for a second, by the dialog's own clock.
  const stop = dialog.getByRole('button', { name: /Stop/ });
  await expect(stop).toHaveText(/0:0[1-9]|0:[1-5]d/);
  await stop.click();
  await dialog.getByRole('button', { name: 'Place on Page' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await app.toolState()).tool).toBe('attachment');
  await app.clicks([A]);
  await expect.poll(async () => (await app.raw()).length).toBe(1);
  const [m] = await app.raw();
  return m as unknown as { type: string; subject: string; attachment: { name: string; mime: string; size: number; data: string } };
}

/** The clip's bytes: a WebM (Matroska) file starts with the EBML magic 1A 45 DF A3. */
function expectWebm(a: { size: number; data: string }) {
  const bytes = Buffer.from(a.data, 'base64');
  expect(bytes.length).toBe(a.size);
  expect(bytes.length).toBeGreaterThan(0);
  expect([...bytes.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
}

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

test.describe('recorded notes', () => {
  test('tools.sound records a spoken note and places it as an attachment', async ({ app }) => {
    const m = await record(app, 'tools.sound', 'Sound');
    expect(m).toMatchObject({ type: 'attachment', subject: 'Sound' });
    expect(m.attachment.name).toMatch(/^Sound note .*\.webm$/);
    expect(m.attachment.mime).toMatch(/^audio\/webm/);
    expectWebm(m.attachment);
  });

  test('tools.video records a video note and places it as an attachment', async ({ app }) => {
    const m = await record(app, 'tools.video', 'Video');
    expect(m).toMatchObject({ type: 'attachment', subject: 'Video' });
    expect(m.attachment.name).toMatch(/^Video note .*\.webm$/);
    expect(m.attachment.mime).toMatch(/^video\/webm/);
    expectWebm(m.attachment);
  });
});

import { expect, test } from '../support/app.ts';

// A protected folder picked in one of the page's pickers: Electron raises
// `file-system-access-restricted` and waits. The picker is the system's and cannot be driven from
// here, so the event is raised by hand, with the message box stubbed.

interface Asked {
  boxes: { onOwnWindow: boolean; message: string; buttons?: string[]; cancelId?: number }[];
  answers: string[];
  press: number;
}
type Probe = typeof globalThis & { asked: Asked };

test('the desktop app answers for a protected folder or file as the person chooses', async ({ app }) => {
  test.skip(app.kind !== 'desktop', 'only the desktop app is asked');
  const electron = app.electron!;
  await electron.evaluate(({ dialog, BrowserWindow }) => {
    const asked: Asked = { boxes: [], answers: [], press: 0 };
    (globalThis as Probe).asked = asked;
    dialog.showMessageBox = (async (win: unknown, options: Asked['boxes'][number]) => {
      const { message, buttons, cancelId } = options;
      asked.boxes.push({ onOwnWindow: win === BrowserWindow.getAllWindows()[0], message, buttons, cancelId });
      return { response: asked.press, checkboxChecked: false };
    }) as unknown as typeof dialog.showMessageBox;
  });
  const raise = (press: number, isDirectory: boolean, origin?: string) =>
    electron.evaluate(
      ({ session, BrowserWindow }, [press, isDirectory, origin]) => {
        const asked = (globalThis as Probe).asked;
        asked.press = press;
        const { webContents } = BrowserWindow.getAllWindows()[0]!;
        // As Electron gives it: the origin as a URL.
        const details = { origin: origin ?? new URL('/', webContents.getURL()).href, isDirectory, path: 'protected', webContents, frame: webContents.mainFrame };
        session.defaultSession.emit('file-system-access-restricted', {}, details, (action: string) => asked.answers.push(action));
      },
      [press, isDirectory, origin ?? null] as const,
    );
  const asked = () => electron.evaluate(() => (globalThis as Probe).asked);

  await raise(0, true);
  await expect.poll(async () => (await asked()).answers).toEqual(['tryAgain']);
  await raise(1, true);
  await expect.poll(async () => (await asked()).answers).toEqual(['tryAgain', 'deny']);
  await raise(0, false);
  await expect.poll(async () => (await asked()).answers).toEqual(['tryAgain', 'deny', 'tryAgain']);
  // A page that is not the app's own is refused, and nothing is shown.
  await raise(0, true, 'https://example.com/');
  await expect.poll(async () => (await asked()).answers).toEqual(['tryAgain', 'deny', 'tryAgain', 'deny']);

  const { boxes } = await asked();
  expect(boxes).toEqual([
    { onOwnWindow: true, message: 'redcolumn cannot use that folder.', buttons: ['Choose another folder', 'Cancel'], cancelId: 1 },
    { onOwnWindow: true, message: 'redcolumn cannot use that folder.', buttons: ['Choose another folder', 'Cancel'], cancelId: 1 },
    { onOwnWindow: true, message: 'redcolumn cannot use that file.', buttons: ['Choose another file', 'Cancel'], cancelId: 1 },
  ]);
  expect(app.errors).toEqual([]);
});

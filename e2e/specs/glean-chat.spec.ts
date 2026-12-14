import type { Locator } from '@playwright/test';
import { lastUserText, startMockGlean, type MockGlean } from '../../apps/web/src/chat/mockGlean.ts';
import { expect, test } from '../support/app.ts';

// The chat (the red Chat button, the pane on the right) against a stand-in Glean
// (apps/web/src/chat/mockGlean.ts) built from Glean's published API shapes: there is no Glean
// account to test against. Sign-in is by token, since the browser sign-in opens the system browser.
// The mock's answers are scripted: each test pushes the replies Glean "writes", tool calls included.

const tool = (name: string, args: Record<string, unknown>) => '```redcolumn-tool\n' + JSON.stringify({ name, arguments: args }) + '\n```';

test.describe('Glean chat', () => {
  let glean: MockGlean;

  test.beforeEach(async ({ app }) => {
    glean = await startMockGlean({ tokens: ['test-token'], agents: [{ agent_id: 'a1', name: 'Specs Agent' }] });
    await app.open('plan.pdf');
  });

  test.afterEach(async () => {
    await glean.close();
  });

  /** Opens the chat with the red button and signs in with a token. */
  async function signIn(page: import('@playwright/test').Page, token = 'test-token'): Promise<Locator> {
    await page.locator('.status-chat').click();
    const pane = page.getByTestId('chat-pane');
    await expect(pane).toBeVisible();
    await pane.getByLabel('Glean instance').fill(glean.origin);
    // The desktop app offers browser sign-in first, with the token behind a link.
    const useToken = pane.getByRole('button', { name: 'Use a token instead' });
    if (await useToken.isVisible()) await useToken.click();
    await pane.getByLabel('Glean API token').fill(token);
    await pane.getByRole('button', { name: 'Sign in with token' }).click();
    return pane;
  }

  const send = async (pane: Locator, text: string) => {
    const box = pane.getByLabel('Message');
    await box.fill(text);
    await box.press('Enter');
  };

  test('the red Chat button and window.chat toggle the pane; sign-in errors show; tools run and the transcript reads as sentences', async ({ app }) => {
    const page = app.page;
    await app.cmd('window.chat');
    expect((await app.command('window.chat')).checked).toBe(true);
    await expect(page.getByTestId('chat-pane')).toBeVisible();
    await app.cmd('window.chat');
    await expect(page.getByTestId('chat-pane')).toBeHidden();
    expect((await app.command('window.chat')).checked).toBe(false);

    // A wrong token is refused and nothing is signed in.
    const pane = await signIn(page, 'not-the-token');
    await expect(pane.getByRole('alert')).toHaveText('Glean did not accept that token.');
    await pane.getByLabel('Glean API token').fill('test-token');
    await pane.getByRole('button', { name: 'Sign in with token' }).click();

    const model = pane.getByLabel('Model');
    await expect(model.locator('option', { hasText: 'Specs Agent' })).toHaveCount(1);
    await model.selectOption({ label: 'Fast' });

    // A read-only tool runs without asking, and its result goes back to Glean. While Glean works, the chat says it is thinking.
    let release!: () => void;
    glean.hold = new Promise((resolve) => (release = resolve));
    glean.answers.push(`Let me check.\n${tool('list_open_documents', {})}`, 'One drawing is open: plan.pdf.');
    await send(pane, 'What is open?');
    await expect(pane.getByTestId('chat-thinking')).toContainText('Thinking');
    glean.hold = null;
    release();
    await expect(pane.locator('.chat-msg.assistant .chat-sources').last().getByRole('link')).toHaveText('Glean help');
    await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText(/One drawing is open: plan\.pdf\./);
    await expect(pane.locator('.chat-tool.ok summary')).toHaveText('List the open drawings');
    await expect(pane).not.toContainText('redcolumn-tool');
    expect(glean.chats).toHaveLength(2);
    expect(glean.chats[0]!.agentConfig).toEqual({ agent: 'FAST' });
    // The message carries where the person is looking, after what they typed.
    expect(lastUserText(glean.chats[0]!)).toMatch(/### list_open_documents[\s\S]*What is open\?\n\n\[The person is looking at plan\.pdf, page 1\.\]$/);
    expect(lastUserText(glean.chats[1]!)).toMatch(/^```redcolumn-result\n\{"name":"list_open_documents","ok":true\}\n.*plan\.pdf/);

    // New Chat forgets the conversation: the next request has only the new message.
    await pane.getByRole('button', { name: 'New Chat' }).click();
    await expect(pane.locator('.chat-msg')).toHaveCount(0);
    glean.answers.push('Hello to you too.');
    await send(pane, 'Hello again');
    await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Hello to you too.');
    expect(glean.chats.at(-1)!.messages).toHaveLength(1);

    await pane.getByRole('button', { name: 'Sign Out' }).click();
    await expect(pane.getByLabel('Glean instance')).toHaveValue(glean.origin);
  });

  test('edits run at once with no prompt, glow on the page, and one click undoes exactly that message', async ({ app }) => {
    const page = app.page;
    const pane = await signIn(page);
    const before = (await app.markups(1)).length;
    const place = tool('place_markups', { page: 1, markups: [{ type: 'rect', points: [[100, 100], [200, 160]], subject: 'Glean box' }, { type: 'rect', points: [[250, 100], [320, 160]], subject: 'Glean box' }] });
    glean.answers.push(`Drawing them.\n${place}`, 'Drew two boxes.');
    await send(pane, 'Draw two boxes');
    await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Drew two boxes.');
    // No Allow dialog for an edit Undo can take back.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await app.markups(1)).filter((m) => m.subject === 'Glean box').length).toBe(2);
    await expect(page.getByTestId('chat-highlight').first()).toBeAttached();
    const bar = pane.getByTestId('chat-edits');
    await expect(bar).toContainText('Markups 2 added');

    // The person then draws their own markup; the message's Undo leaves it alone.
    await app.assistant('place_markup', { page: 1, type: 'ellipse', points: [[400, 300], [460, 340]], subject: 'Mine' });
    await bar.getByRole('button', { name: 'Undo Changes' }).click();
    await expect(bar).toContainText('Undone: 2 added');
    await expect.poll(async () => (await app.markups(1)).map((m) => m.subject).filter((s) => s === 'Glean box' || s === 'Mine')).toEqual(['Mine']);
    expect((await app.markups(1)).length).toBe(before + 1);
    // Glean hears about it with the next message.
    glean.answers.push('Noted.');
    await send(pane, 'ok');
    await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Noted.');
    expect(lastUserText(glean.chats.at(-1)!)).toContain('[The person undid the changes from one of your earlier replies.]');

    // Redo puts them back.
    await bar.getByRole('button', { name: 'Redo' }).click();
    await expect.poll(async () => (await app.markups(1)).filter((m) => m.subject === 'Glean box').length).toBe(2);

    // A delete (through tool_call) runs at once too, and its message has its own Undo.
    const ids = (await app.markups(1)).filter((m) => m.subject === 'Glean box').map((m) => m.id);
    glean.answers.push(tool('tool_call', { name: 'delete_markups', arguments: { ids } }), 'Deleted them.');
    await send(pane, 'Delete the boxes');
    await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Deleted them.');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await app.markups(1)).filter((m) => m.subject === 'Glean box').length).toBe(0);
    await pane.getByTestId('chat-edits').last().getByRole('button', { name: 'Undo Changes' }).click();
    await expect.poll(async () => (await app.markups(1)).filter((m) => m.subject === 'Glean box').length).toBe(2);
  });

  test('saving a file asks inline in the chat, with Allow and Deny, never a pop-up', async ({ app }) => {
    const pane = await signIn(app.page);
    glean.answers.push(tool('run_command', { id: 'file.save' }), 'I did not save.');
    await send(pane, 'Save it');
    const ask = pane.getByRole('group', { name: 'The assistant asks' });
    await expect(ask).toContainText('This cannot be undone from the chat.');
    await expect(app.page.getByRole('dialog')).toHaveCount(0);
    await ask.getByRole('button', { name: 'Deny' }).click();
    await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('I did not save.');
    // Save is one of the commands the dispatcher asks about itself: the chat answers its question inline.
    expect(lastUserText(glean.chats[1]!)).toMatch(/^```redcolumn-result\n\{"name":"run_command","ok":false\}\nNot confirmed\./);
  });

  test('page and markup links, @ mentions, live equations, and the view tools', async ({ app }) => {
    const page = app.page;
    const pane = await signIn(page);
    await app.assistant('place_markups', { page: 1, markups: [{ type: 'rect', points: [[100, 100], [200, 160]], subject: 'Wall' }] });
    const wall = (await app.markups(1)).find((m) => m.subject === 'Wall')!;

    // "@" offers the open document; picking it makes a chip and tells Glean which one.
    const box = pane.getByLabel('Message');
    await box.fill('Look at @pla');
    await expect(pane.getByRole('listbox', { name: 'Mention' }).getByRole('option').first()).toContainText('plan.pdf');
    await box.press('Enter');
    await expect(box).toHaveValue('Look at @plan.pdf ');
    await expect(pane.locator('.chat-chip')).toHaveText('@plan.pdf');

    // The reply names pages and a markup (links), writes live equations, and points with highlight and go_to.
    glean.answers.push(
      tool('highlight', { page: 1, markups: [wall.id], label: 'This wall' }),
      `The wall is markup #${wall.seq} on page 1; the schedule is on page 2.\n\n\`\`\`calc\nwalls = markups(subject:"Wall")\ndouble = walls * 2\n\`\`\``,
    );
    await box.press('Enter');
    const reply = pane.locator('.chat-msg.assistant .chat-text').last();
    await expect(reply).toContainText('The wall is markup');
    expect(lastUserText(glean.chats[0]!)).toContain(`- @plan.pdf: document (document id `);
    await expect(page.getByTestId('chat-highlight')).toHaveCount(1);
    await expect(page.locator('.chat-hl-label')).toHaveText('This wall');
    await expect(reply.locator('.chat-link')).toHaveText([`markup #${wall.seq}`, 'page 1', 'page 2']);
    await reply.locator('.chat-link', { hasText: 'page 2' }).click();
    await expect.poll(async () => (await app.documents())[0]!.page).toBe(2);

    // Equations show their values and follow the markups.
    const cells = reply.getByTestId('chat-equation');
    await expect(cells).toHaveCount(2);
    await expect(cells.nth(0).locator('output')).toHaveText('1');
    await expect(cells.nth(1).locator('output')).toHaveText('2');
    await app.assistant('place_markups', { page: 1, markups: [{ type: 'rect', points: [[300, 300], [360, 340]], subject: 'Wall' }] });
    await expect(cells.nth(0).locator('output')).toHaveText('2');
    await expect(cells.nth(1).locator('output')).toHaveText('4');
    // Edited in place, like a spreadsheet cell; cells that use it follow.
    await cells.nth(0).getByRole('button', { name: /walls/ }).click();
    await cells.nth(0).getByLabel('Equation').fill('walls = 10');
    await cells.nth(0).getByLabel('Equation').press('Enter');
    await expect(cells.nth(1).locator('output')).toHaveText('20');
    // A cycle is an error, not a hang.
    await cells.nth(0).getByRole('button', { name: /walls/ }).click();
    await cells.nth(0).getByLabel('Equation').fill('walls = double');
    await cells.nth(0).getByLabel('Equation').press('Enter');
    await expect(cells.nth(0).locator('output')).toHaveText('#cycle');

    // Clicking a markup link goes to it and selects it.
    await reply.locator('.chat-link.markup').click();
    await expect.poll(async () => (await app.documents())[0]!.page).toBe(1);

    // screenshot_view: the picture of the view is uploaded to Glean and named by the next message.
    glean.answers.push(tool('screenshot_view', {}), 'I see the plan.');
    await send(pane, 'What am I looking at?');
    await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('I see the plan.');
    expect(glean.uploads).toHaveLength(1);
    expect(glean.uploads[0]![0]!.type).toBe('image/png');
    const results = glean.chats.at(-1)!.messages[0] as unknown as { uploadedFileIds?: string[] };
    expect(results.uploadedFileIds).toEqual(['FILE_1_1']);
    expect(lastUserText(glean.chats.at(-1)!)).toMatch(/"markupsInView":\[.*"subject":"Wall"/);
  });

  test('document.checkpoints lists automatic checkpoints, and restoring one is a single undo step', async ({ app }) => {
    const page = app.page;
    await app.assistant('place_markups', { page: 1, markups: [{ type: 'rect', points: [[100, 100], [200, 160]], subject: 'Keep' }] });
    await app.cmd('document.checkpoints');
    const pane = page.getByTestId('chat-pane');
    await expect(pane.getByRole('tab', { name: 'Checkpoints' })).toHaveAttribute('aria-selected', 'true');
    await pane.getByRole('button', { name: 'Take Checkpoint' }).click();
    const list = pane.getByRole('list', { name: 'Checkpoints' });
    await expect(list.locator('li').first()).toContainText('1 markup');
    // Ten more markups at once is a bulk change: a checkpoint is taken on its own.
    await app.assistant('place_markups', { page: 1, markups: Array.from({ length: 20 }, (_, i) => ({ type: 'rect', points: [[20 + i * 20, 400], [30 + i * 20, 410]], subject: 'Bulk' })) });
    await expect(list.locator('li').first()).toContainText('21 markups');
    // The earlier one says what restoring would do, then does it.
    const earlier = list.locator('li', { hasText: /^Your edits.*1 markup\b/ }).first();
    await expect(earlier).toContainText('−20 removed');
    await earlier.getByRole('button', { name: 'Restore' }).click();
    await expect.poll(async () => (await app.markups(1)).map((m) => m.subject)).toEqual(['Keep']);
    await app.cmd('edit.undo');
    await expect.poll(async () => (await app.markups(1)).length).toBe(21);
  });
});

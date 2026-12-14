import { lastUserText, startMockGlean, type MockGlean } from '../../apps/web/src/chat/mockGlean.ts';
import { expect, test } from '../support/app.ts';

// The Glean Chat panel against a stand-in Glean (apps/web/src/chat/mockGlean.ts) built from Glean's
// published API shapes: there is no Glean account to test against. Sign-in is by token, since the
// browser sign-in opens the system browser.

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

  test('window.chat signs in with a token, picks a model, and Glean reads and marks up the drawing', async ({ app }) => {
    await app.cmd('window.chat');
    expect((await app.command('window.chat')).checked).toBe(true);
    const panel = app.page.locator('.chat-panel');
    await panel.getByLabel('Glean instance').fill(glean.origin);

    // A wrong token is refused and nothing is signed in.
    await panel.getByLabel(/Glean API token/).fill('not-the-token');
    await panel.getByRole('button', { name: 'Use Token' }).click();
    await expect(panel.getByRole('alert')).toHaveText('Glean did not accept that token.');

    await panel.getByLabel(/Glean API token/).fill('test-token');
    await panel.getByRole('button', { name: 'Use Token' }).click();
    const model = panel.getByLabel('Model');
    await expect(model.locator('option', { hasText: 'Specs Agent' })).toHaveCount(1);
    await model.selectOption({ label: 'Fast' });

    // A read-only tool runs without asking, and its result goes back to Glean.
    glean.answers.push(`Let me check.\n${tool('list_open_documents', {})}`, 'One drawing is open: plan.pdf.');
    const box = panel.getByLabel('Message');
    await box.fill('What is open?');
    await box.press('Enter');
    await expect(panel.locator('.chat-msg.assistant .chat-sources').last()).toHaveText('Glean help');
    await expect(panel.locator('.chat-msg.assistant .chat-text').last()).toHaveText(/One drawing is open: plan\.pdf\./);
    await expect(panel.locator('.chat-tool.ok summary')).toHaveText('Used list_open_documents');
    expect(glean.chats).toHaveLength(2);
    expect(glean.chats[0]!.agentConfig).toEqual({ agent: 'FAST' });
    expect(lastUserText(glean.chats[0]!)).toMatch(/### list_open_documents[\s\S]*What is open\?$/);
    expect(lastUserText(glean.chats[1]!)).toMatch(/^```redcolumn-result\n\{"name":"list_open_documents","ok":true\}\n.*plan\.pdf/);

    // A tool that draws waits for Allow; denied, nothing is drawn and Glean is told.
    const before = (await app.markups(1)).length;
    const place = tool('place_markups', { page: 1, markups: [{ type: 'rect', points: [[100, 100], [200, 160]], subject: 'Glean box' }] });
    glean.answers.push(place, 'Understood, I did not draw it.');
    await box.fill('Draw a box');
    await box.press('Enter');
    const dialog = app.page.getByRole('dialog', { name: 'Allow the assistant?' });
    await expect(dialog).toContainText('Glean wants to use place_markups');
    await dialog.getByRole('button', { name: 'Deny' }).click();
    await expect(panel.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Understood, I did not draw it.');
    await expect(panel.locator('.chat-tool.failed summary')).toHaveText('place_markups did not run');
    expect((await app.markups(1)).length).toBe(before);
    expect(lastUserText(glean.chats[3]!)).toMatch(/"ok":false\}\nThe person did not allow this/);

    // Allowed, the markup is drawn.
    glean.answers.push(place, 'Drew the box.');
    await box.fill('Draw it now');
    await box.press('Enter');
    await dialog.getByRole('button', { name: 'Allow' }).click();
    await expect(panel.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Drew the box.');
    const after = await app.markups(1);
    expect(after.length).toBe(before + 1);
    expect(after.some((m) => m.subject === 'Glean box')).toBe(true);

    // New Chat forgets the conversation: the next request has only the new message.
    await panel.getByRole('button', { name: 'New Chat' }).click();
    await expect(panel.locator('.chat-msg')).toHaveCount(0);
    glean.answers.push('Hello to you too.');
    await box.fill('Hello again');
    await box.press('Enter');
    await expect(panel.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Hello to you too.');
    expect(glean.chats.at(-1)!.messages).toHaveLength(1);

    await panel.getByRole('button', { name: 'Sign Out' }).click();
    await expect(panel.getByLabel('Glean instance')).toHaveValue(glean.origin);
  });
});

import type { Locator, Page } from '@playwright/test';
import { lastClaudeUserText, startMockClaude, type MockClaude } from '../../apps/web/src/chat/providers/claude/mockClaude.ts';
import { startMockOpenAI, type MockOpenAI } from '../../apps/web/src/chat/providers/openai/mockOpenAI.ts';
import { expect, test, type App } from '../support/app.ts';

// The chat (the red Chat button, the pane on the right) with each built-in service, against
// stand-ins built from each API's documented request and response shapes (mockClaude.ts,
// mockOpenAI.ts): Claude (Anthropic Messages API), ChatGPT (OpenAI Chat Completions) and an
// OpenAI-compatible server (Ollama-style: no key; one variant refuses tool definitions). Each
// service is pointed at its stand-in through the sign-in's address field.

const CLAUDE_KEY = 'sk-ant-test-key';
const OPENAI_KEY = 'sk-test-openai-key';

/** Opens the chat with the red button, picks the service and fills its form. */
async function connect(page: Page, service: string, fields: Record<string, string>): Promise<Locator> {
  await page.locator('.status-chat').click();
  const pane = page.getByTestId('chat-pane');
  await expect(pane).toBeVisible();
  await pane.getByLabel('Service').selectOption({ label: service });
  for (const [label, value] of Object.entries(fields)) await pane.getByLabel(label, { exact: true }).fill(value);
  await pane.getByRole('button', { name: 'Connect' }).click();
  await expect(pane.getByLabel('Message')).toBeVisible();
  return pane;
}

const send = async (pane: Locator, text: string) => {
  const box = pane.getByLabel('Message');
  await box.fill(text);
  await box.press('Enter');
};

const BOXES = { page: 1, markups: [{ type: 'rect', points: [[100, 100], [200, 160]], subject: 'Chat box' }, { type: 'rect', points: [[250, 100], [320, 160]], subject: 'Chat box' }] };

/**
 * The same conversation with any service: a read-only tool runs without asking, then an edit
 * runs at once with no prompt and one click undoes exactly it.
 */
async function readAndEdit(app: App, pane: Locator) {
  await send(pane, 'What is open?');
  await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('One drawing is open: plan.pdf.');
  await expect(pane.locator('.chat-tool.ok summary').first()).toHaveText('List the open drawings');

  const before = (await app.markups(1)).length;
  await send(pane, 'Draw two boxes');
  await expect(pane.locator('.chat-msg.assistant .chat-text').last()).toHaveText('Drew two boxes.');
  await expect(app.page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(async () => (await app.markups(1)).filter((m) => m.subject === 'Chat box').length).toBe(2);
  const bar = pane.getByTestId('chat-edits');
  await expect(bar).toContainText('Markups 2 added');
  await bar.getByRole('button', { name: 'Undo Changes' }).click();
  await expect(bar).toContainText('Undone: 2 added');
  await expect.poll(async () => (await app.markups(1)).length).toBe(before);
}

test.describe('Chat services', () => {
  let claude: MockClaude;
  let openai: MockOpenAI;

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async () => {
    await claude?.close();
    await openai?.close();
  });

  test('the red Chat button and window.chat toggle the pane; Claude reads with a tool, edits with Undo, and gets the tools natively', async ({ app }) => {
    const page = app.page;
    await app.cmd('window.chat');
    expect((await app.command('window.chat')).checked).toBe(true);
    await expect(page.getByTestId('chat-pane')).toBeVisible();
    await app.cmd('window.chat');
    await expect(page.getByTestId('chat-pane')).toBeHidden();
    expect((await app.command('window.chat')).checked).toBe(false);

    claude = await startMockClaude({
      keys: [CLAUDE_KEY],
      answers: [
        { text: 'Let me check.', toolUse: [{ name: 'list_open_documents', input: {} }] },
        'One drawing is open: plan.pdf.',
        { toolUse: [{ name: 'place_markups', input: BOXES }] },
        'Drew two boxes.',
      ],
    });
    // A wrong key is refused and nothing is signed in.
    await page.locator('.status-chat').click();
    const pane = page.getByTestId('chat-pane');
    await pane.getByLabel('Service').selectOption({ label: 'Claude' });
    await pane.getByLabel('Anthropic API key').fill('sk-ant-wrong-key');
    await pane.getByLabel('API address (optional)').fill(claude.base);
    await pane.getByRole('button', { name: 'Connect' }).click();
    await expect(pane.getByRole('alert')).toHaveText('Claude did not accept that key.');
    await pane.getByLabel('Anthropic API key').fill(CLAUDE_KEY);
    await pane.getByRole('button', { name: 'Connect' }).click();
    await expect(pane.getByLabel('Message')).toBeVisible();

    const model = pane.getByLabel('Model');
    await expect(model).toHaveValue('claude-sonnet-5');
    await expect(model.locator('option', { hasText: 'Claude Test 1' })).toHaveCount(1);
    await model.selectOption({ label: 'Claude Opus 5.5' });

    await readAndEdit(app, pane);
    const first = claude.requests[0]!;
    expect(first.model).toBe('claude-opus-5-5');
    expect((first.tools as { name: string }[]).some((t) => t.name === 'list_open_documents')).toBe(true);
    expect(String(first.system)).toMatch(/^You are chatting inside redcolumn/);
    expect(lastClaudeUserText(first)).toMatch(/^What is open\?\n\n\[The person is looking at plan\.pdf, page 1\.\]$/);
    // The tool's result went back as a tool_result for Claude's tool_use.
    const results = (claude.requests[1]!.messages as { role: string; content: { type: string; tool_use_id?: string }[] }[]).at(-1)!;
    expect(results.content[0]!.type).toBe('tool_result');
    expect(results.content[0]!.tool_use_id).toBe('toolu_1');

    // Sign Out forgets the key; the address is remembered for next time.
    await pane.getByRole('button', { name: 'Sign Out' }).click();
    await expect(pane.getByLabel('Anthropic API key')).toHaveValue('');
    await expect(pane.getByLabel('API address (optional)')).toHaveValue(claude.base);
  });

  test('ChatGPT reads with a tool and edits with Undo', async ({ app }) => {
    openai = await startMockOpenAI({
      keys: [OPENAI_KEY],
      answers: [{ toolCalls: [{ name: 'list_open_documents', arguments: {} }] }, 'One drawing is open: plan.pdf.', { text: 'Drawing.', toolCalls: [{ name: 'place_markups', arguments: BOXES }] }, 'Drew two boxes.'],
    });
    const pane = await connect(app.page, 'ChatGPT', { 'OpenAI API key': OPENAI_KEY, 'API address (optional)': openai.base });
    // The menu lists chat models only (not whisper or embeddings).
    await expect(pane.getByLabel('Model').locator('option')).toHaveText(['gpt-4o', 'gpt-5']);
    await expect(pane.getByLabel('Model')).toHaveValue('gpt-5');
    await readAndEdit(app, pane);
    const second = openai.requests[1]!.messages as { role: string; tool_call_id?: string }[];
    expect(second.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(openai.headers[0]!.authorization).toBe(`Bearer ${OPENAI_KEY}`);
  });

  test('an OpenAI-compatible server without a key reads and edits; one that refuses tools gets the text tool loop', async ({ app }) => {
    openai = await startMockOpenAI({
      tools: false,
      models: false,
      answers: [
        'Let me check.\n```redcolumn-tool\n{"name": "list_open_documents", "arguments": {}}\n```',
        'One drawing is open: plan.pdf.',
        '```redcolumn-tool\n' + JSON.stringify({ name: 'place_markups', arguments: BOXES }) + '\n```',
        'Drew two boxes.',
      ],
    });
    const pane = await connect(app.page, 'OpenAI-compatible server', { 'Server address': openai.base, Model: 'hermes-4' });
    await expect(pane.getByLabel('Model')).toHaveValue('hermes-4');
    await readAndEdit(app, pane);
    await expect(pane).not.toContainText('redcolumn-tool');
    // The first request offered tools and was refused; the rest describe them in the message.
    expect(openai.requests[0]!.tools).toBeDefined();
    expect(openai.requests.slice(1).every((r) => r.tools === undefined)).toBe(true);
    expect(openai.headers[0]!.authorization).toBeUndefined();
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

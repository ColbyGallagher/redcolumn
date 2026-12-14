import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatAuthError, ChatBusyError } from '../../provider';
import { runChatTurn, type ChatEntry, type ToolHost, type ToolSpec } from '../../toolLoop';
import { browserKeyTransport } from '../keyConnector';
import { ClaudeProvider, claudeRequest, CLAUDE_MODELS } from './claude';
import { claudeConnector } from './connector';
import { startMockClaude } from './mockClaude';

const KEY = 'sk-ant-test-key';
const TOOLS: ToolSpec[] = [
  { name: 'list_markups', description: 'Lists markups.', inputSchema: { type: 'object', properties: { page: { type: 'integer', minimum: 1 } } } },
  { name: 'place_markups', description: 'Places markups.', inputSchema: { type: 'object', properties: { page: { type: 'integer' } }, required: ['page'] } },
];

function host(log: { name: string; args: Record<string, unknown> }[], images = false): ToolHost {
  return {
    tools: async () => TOOLS,
    run: async (name, args) => {
      log.push({ name, args });
      return { ok: true, text: '{"markups":[]}', ...(images ? { images: [{ mimeType: 'image/png', data: 'UE5H' }] } : {}) };
    },
  };
}

test('the request carries the system prompt, the tools as input_schema, and tool results as tool_result blocks', () => {
  const request = claudeRequest(
    [
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: '', toolCalls: [{ id: 'toolu_1', name: 'list_markups', arguments: { page: 1 } }] },
      { role: 'user', text: '', toolResults: [{ callId: 'toolu_1', name: 'list_markups', ok: false, text: 'denied', images: [{ mimeType: 'image/png', data: 'AAA=' }] }] },
    ],
    'claude-sonnet-5',
    { system: 'Be brief.', tools: TOOLS },
  );
  assert.equal(request.system, 'Be brief.');
  assert.deepEqual(request.tools, TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })));
  assert.deepEqual(request.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_markups', input: { page: 1 } }] },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          is_error: true,
          content: [
            { type: 'text', text: 'denied' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA=' } },
          ],
        },
      ],
    },
  ]);
});

test('a streamed reply arrives as text deltas; a reply that is not streamed reads the same', async () => {
  const claude = await startMockClaude({ answers: ['Hello there, how can I help?', 'Not streamed.'] });
  try {
    const deltas: string[] = [];
    const streamed = await new ClaudeProvider(browserKeyTransport('claude', claude.base, KEY)).send([{ role: 'user', text: 'Hi' }], 'claude-sonnet-5', { onText: (d) => deltas.push(d) });
    assert.equal(streamed.text, 'Hello there, how can I help?');
    // The mock streams five characters at a time.
    assert.equal(deltas.length, Math.ceil('Hello there, how can I help?'.length / 5));
    assert.equal(claude.requests[0]!.stream, true);
    assert.equal(claude.headers[0]!['anthropic-version'], '2023-06-01');
    assert.equal(claude.headers[0]!['x-api-key'], KEY);
    assert.equal(claude.headers[0]!['anthropic-dangerous-direct-browser-access'], 'true');
    const whole = await new ClaudeProvider(browserKeyTransport('claude', claude.base, KEY), { stream: false }).send([{ role: 'user', text: 'Hi' }], 'claude-sonnet-5', {});
    assert.equal(whole.text, 'Not streamed.');
    assert.equal(claude.requests[1]!.stream, false);
  } finally {
    await claude.close();
  }
});

test('a tool call round trip: tool_use runs the tool, its result (with the picture) goes back as tool_result', async () => {
  for (const stream of [true, false]) {
    const claude = await startMockClaude({ answers: [{ text: 'Checking.', toolUse: [{ name: 'list_markups', input: { page: 2 } }] }, 'Page 2 has no markups.'] });
    try {
      const log: { name: string; args: Record<string, unknown> }[] = [];
      const entries: ChatEntry[] = [];
      const turns = await runChatTurn({ provider: new ClaudeProvider(browserKeyTransport('claude', claude.base, KEY), { stream }), modelId: 'claude-sonnet-5', host: host(log, true), turns: [], userText: 'What is on page 2?', guide: 'GUIDE', events: { onEntry: (e) => entries.push(e) } });
      assert.deepEqual(log, [{ name: 'list_markups', args: { page: 2 } }]);
      assert.equal(claude.requests.length, 2);
      assert.match(String(claude.requests[0]!.system), /redcolumn[\s\S]*GUIDE$/);
      assert.equal((claude.requests[0]!.tools as unknown[]).length, 2);
      const second = claude.requests[1]!.messages as { role: string; content: Record<string, unknown>[] }[];
      assert.deepEqual(second[1], { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'toolu_1', name: 'list_markups', input: { page: 2 } }] });
      assert.deepEqual(second[2], {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'text', text: '{"markups":[]}' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'UE5H' } },
            ],
          },
        ],
      });
      assert.deepEqual(
        entries.map((e) => e.kind),
        ['user', 'assistant', 'tool', 'assistant'],
      );
      assert.deepEqual(
        turns.map((t) => t.role),
        ['user', 'assistant', 'user', 'assistant'],
      );
    } finally {
      await claude.close();
    }
  }
});

test('arguments that break the schema are not run; Claude gets the problem back as an error result', async () => {
  const claude = await startMockClaude({ answers: [{ toolUse: [{ name: 'place_markups', input: {} }] }, 'Sorry.'] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    await runChatTurn({ provider: new ClaudeProvider(browserKeyTransport('claude', claude.base, KEY)), modelId: 'claude-sonnet-5', host: host(log), turns: [], userText: 'Place' });
    assert.deepEqual(log, []);
    const result = (claude.requests[1]!.messages as { content: { type: string; is_error?: boolean; content?: { text: string }[] }[] }[])[2]!.content[0]!;
    assert.equal(result.type, 'tool_result');
    assert.equal(result.is_error, true);
    assert.equal(result.content![0]!.text, 'place_markups: arguments.page is required.');
  } finally {
    await claude.close();
  }
});

test('errors: a wrong key asks to sign in, 529 is busy, a stream error stops the reply', async () => {
  const claude = await startMockClaude({ answers: [{ status: 529, type: 'overloaded_error', message: 'Overloaded', retryAfter: '7' }, { status: 400, message: 'max_tokens is too large' }, { text: 'Half', streamError: 'Overloaded' }] });
  try {
    await assert.rejects(new ClaudeProvider(browserKeyTransport('claude', claude.base, 'sk-ant-wrong-key')).send([{ role: 'user', text: 'Hi' }], 'm', {}), ChatAuthError);
    const provider = new ClaudeProvider(browserKeyTransport('claude', claude.base, KEY));
    await assert.rejects(provider.send([{ role: 'user', text: 'Hi' }], 'm', {}), (err: unknown) => err instanceof ChatBusyError && err.retryAfterSeconds === 7);
    await assert.rejects(provider.send([{ role: 'user', text: 'Hi' }], 'm', {}), /Claude answered 400: max_tokens is too large/);
    await assert.rejects(provider.send([{ role: 'user', text: 'Hi' }], 'm', {}), /Claude stopped: Overloaded/);
  } finally {
    await claude.close();
  }
});

test('the model menu has the three current models, then the others the account lists', async () => {
  const claude = await startMockClaude();
  try {
    const models = await new ClaudeProvider(browserKeyTransport('claude', claude.base, KEY)).models();
    assert.deepEqual(
      models.map((m) => m.id),
      [...CLAUDE_MODELS.map((m) => m.id), 'claude-test-1'],
    );
    assert.equal(models.at(-1)!.label, 'Claude Test 1');
  } finally {
    await claude.close();
  }
  // No model list at all: the three are still offered.
  const offline = await new ClaudeProvider(async () => ({ status: 404, retryAfter: null })).models();
  assert.deepEqual(
    offline.map((m) => m.id),
    CLAUDE_MODELS.map((m) => m.id),
  );
});

test('the browser sign-in checks the key on the model list and keeps it in memory only', async () => {
  const claude = await startMockClaude();
  try {
    const connector = claudeConnector({ desktop: null });
    await assert.rejects(connector.signIn('key', { key: 'sk-ant-wrong-key', address: claude.base }), /Claude did not accept that key/);
    assert.equal(await connector.account(), null);
    const account = await connector.signIn('key', { key: KEY, address: claude.base });
    assert.deepEqual(account, { provider: 'claude', address: claude.base, method: 'key' });
    await connector.signOut();
    assert.equal(await connector.account(), null);
    await assert.rejects(connector.signIn('key', { key: KEY, address: 'http://example.com/v1' }), /not an https address/);
  } finally {
    await claude.close();
  }
});

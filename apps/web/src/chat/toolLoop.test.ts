import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatProvider, ChatReply, ChatTurn, SendOptions } from './provider';
import { runChatTurn, type ChatEntry, type ToolHost, type ToolSpec } from './toolLoop';

// The loop for services with tool calls of their own, with a scripted provider.

const TOOLS: ToolSpec[] = [{ name: 'list_markups', description: 'Lists markups.', inputSchema: { type: 'object', properties: { page: { type: 'integer', minimum: 1 } }, additionalProperties: false } }];

function scripted(replies: ChatReply[], images = false) {
  const sent: { turns: ChatTurn[]; options?: SendOptions }[] = [];
  const provider: ChatProvider = {
    id: 'scripted',
    toolMode: 'native',
    nativeImages: images,
    models: async () => [],
    send: async (turns, _model, _events, _signal, options) => {
      sent.push({ turns: turns.map((t) => ({ ...t })), ...(options ? { options } : {}) });
      return replies.shift() ?? { text: 'Done.', sources: [] };
    },
  };
  return { provider, sent };
}

const host = (log: string[]): ToolHost => ({
  tools: async () => TOOLS,
  run: async (name) => {
    log.push(name);
    return { ok: true, text: 'x'.repeat(10), images: [{ mimeType: 'image/png', data: 'AAA=' }] };
  },
});

test('calls with unknown tools or bad arguments are not run; the reasons go back as failed results', async () => {
  const { provider, sent } = scripted([
    {
      text: '',
      sources: [],
      toolCalls: [
        { id: 'a', name: 'erase_everything', arguments: {} },
        { id: 'b', name: 'list_markups', arguments: { page: 0 } },
        { id: 'c', name: 'list_markups', arguments: {}, argumentsError: 'the arguments are not a JSON object: {' },
        { id: 'd', name: 'list_markups', arguments: { page: 2 } },
      ],
    },
  ]);
  const log: string[] = [];
  const entries: ChatEntry[] = [];
  await runChatTurn({ provider, modelId: 'm', host: host(log), turns: [], userText: 'Go', events: { onEntry: (e) => entries.push(e) } });
  assert.deepEqual(log, ['list_markups']);
  const results = sent[1]!.turns.at(-1)!.toolResults!;
  assert.deepEqual(
    results.map((r) => [r.callId, r.ok, r.text]),
    [
      ['a', false, 'erase_everything: there is no tool called erase_everything; use tool_search to find tools.'],
      ['b', false, 'list_markups: arguments.page must be at least 1.'],
      ['c', false, 'list_markups: the arguments are not a JSON object: {.'],
      ['d', true, 'xxxxxxxxxx\n[A picture could not be passed on: this chat service takes no pictures. Use the text.]'],
    ],
  );
  // Only the call that ran shows as a tool row.
  assert.deepEqual(
    entries.map((e) => e.kind),
    ['user', 'tool', 'assistant'],
  );
  // The tools and the instructions go with every request.
  assert.equal(sent[0]!.options!.tools, TOOLS);
  assert.match(sent[0]!.options!.system!, /^You are chatting inside redcolumn/);
});

test('pictures go back with the result where the service takes them', async () => {
  const { provider, sent } = scripted([{ text: '', sources: [], toolCalls: [{ id: 'a', name: 'list_markups', arguments: {} }] }], true);
  await runChatTurn({ provider, modelId: 'm', host: host([]), turns: [], userText: 'Look' });
  assert.deepEqual(sent[1]!.turns.at(-1)!.toolResults![0]!.images, [{ mimeType: 'image/png', data: 'AAA=' }]);
});

test('at the step limit the calls are answered as not run, so the conversation stays valid', async () => {
  const call = (id: string): ChatReply => ({ text: '', sources: [], toolCalls: [{ id, name: 'list_markups', arguments: {} }] });
  const { provider } = scripted([call('1'), call('2'), call('3')]);
  const log: string[] = [];
  const entries: ChatEntry[] = [];
  const turns = await runChatTurn({ provider, modelId: 'm', host: host(log), turns: [], userText: 'Loop', maxSteps: 2, events: { onEntry: (e) => entries.push(e) } });
  assert.equal(log.length, 2);
  assert.deepEqual(entries.at(-1), { kind: 'notice', code: 'stepLimit', detail: '2' });
  const last = turns.at(-1)!;
  assert.deepEqual(
    last.toolResults!.map((r) => [r.callId, r.ok]),
    [['3', false]],
  );
  // Every tool call in the conversation has its result.
  const calls = turns.flatMap((t) => t.toolCalls ?? []).map((c) => c.id);
  const answered = turns.flatMap((t) => t.toolResults ?? []).map((r) => r.callId);
  assert.deepEqual(answered, calls);
});

test('Longest Tool Result and the picture limits from Preferences apply to services with tool calls of their own', async () => {
  const call: ChatReply = { text: '', sources: [], toolCalls: [{ id: 'a', name: 'list_markups', arguments: {} }] };
  // The host returns 10 characters and a 3-byte picture ('AAA=').
  let { provider, sent } = scripted([{ ...call }], true);
  await runChatTurn({ provider, modelId: 'm', host: host([]), turns: [], userText: 'Look', maxResultChars: 4, pictures: { count: 4, maxBytes: 3 } });
  let result = sent[1]!.turns.at(-1)!.toolResults![0]!;
  assert.equal(result.text, 'xxxx\n[cut: 6 more characters]');
  assert.deepEqual(result.images, [{ mimeType: 'image/png', data: 'AAA=' }], '3 bytes fits a 3-byte limit');
  ({ provider, sent } = scripted([{ ...call }], true));
  await runChatTurn({ provider, modelId: 'm', host: host([]), turns: [], userText: 'Look', pictures: { count: 4, maxBytes: 2 } });
  result = sent[1]!.turns.at(-1)!.toolResults![0]!;
  assert.equal(result.images, undefined, 'too big for a 2-byte limit');
  assert.match(result.text, /not passed on \(Preferences limit/);
  ({ provider, sent } = scripted([{ ...call }], true));
  await runChatTurn({ provider, modelId: 'm', host: host([]), turns: [], userText: 'Look', pictures: { count: 0, maxBytes: 1000 } });
  assert.equal(sent[1]!.turns.at(-1)!.toolResults![0]!.images, undefined, 'none at a count of 0');
});

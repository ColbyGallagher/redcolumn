import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatImage, ChatProvider } from './provider';
import { displayText, flattenTurns, MAX_CALLS_PER_REPLY, parseReply, passPictures, resultMessage, toolPreamble, withPreamble } from './textToolLoop';
import { runChatTurn, schemaError, type ToolHost, type ToolSpec } from './toolLoop';

const TOOLS: ToolSpec[] = [
  {
    name: 'list_markups',
    description: 'Lists markups.',
    inputSchema: { type: 'object', properties: { document: { type: 'string' }, page: { type: 'integer', minimum: 1 } } },
  },
  {
    name: 'delete_markups',
    description: 'Deletes markups.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'], additionalProperties: false },
  },
];

const block = (value: unknown) => '```redcolumn-tool\n' + JSON.stringify(value) + '\n```';

test('schemaError checks types, required, enums, bounds and unknown keys', () => {
  const schema = TOOLS[1]!.inputSchema;
  assert.equal(schemaError(schema, { ids: ['a'] }), null);
  assert.equal(schemaError(schema, {}), 'arguments.ids is required');
  assert.equal(schemaError(schema, { ids: [1] }), 'arguments.ids[0] must be string');
  assert.equal(schemaError(schema, { ids: [], extra: 1 }), 'arguments.extra is not a known argument');
  assert.equal(schemaError(TOOLS[0]!.inputSchema, { page: 0 }), 'arguments.page must be at least 1');
  assert.equal(schemaError(TOOLS[0]!.inputSchema, { page: 1.5 }), 'arguments.page must be integer');
  assert.equal(schemaError({ enum: ['a', 'b'] }, 'c'), 'arguments must be one of "a", "b"');
  assert.equal(schemaError({ anyOf: [{ type: 'string' }, { type: 'number' }] }, true), 'arguments does not match any of the allowed forms');
});

test('parseReply takes the blocks out and keeps the prose', () => {
  const text = `Let me look.\n\n${block({ name: 'list_markups', arguments: { page: 2 } })}`;
  const parsed = parseReply(text, TOOLS);
  assert.deepEqual(parsed.calls, [{ name: 'list_markups', arguments: { page: 2 } }]);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.prose, 'Let me look.');
});

test('parseReply reports bad JSON, unknown tools, bad arguments and unclosed blocks', () => {
  assert.match(parseReply('```redcolumn-tool\n{name: list_markups}\n```', TOOLS).errors[0]!, /not valid JSON/);
  assert.match(parseReply(block({ name: 'erase_everything', arguments: {} }), TOOLS).errors[0]!, /no tool called erase_everything/);
  assert.match(parseReply(block({ name: 'delete_markups', arguments: { ids: 'a' } }), TOOLS).errors[0]!, /delete_markups: arguments\.ids must be array/);
  assert.match(parseReply('```redcolumn-tool\n{"name":"list_markups"}', TOOLS).errors[0]!, /not closed/);
  assert.match(parseReply('I will call redcolumn-tool list_markups now', TOOLS).errors[0]!, /fenced block/);
  const many = Array.from({ length: MAX_CALLS_PER_REPLY + 1 }, () => block({ name: 'list_markups', arguments: {} })).join('\n');
  assert.match(parseReply(many, TOOLS).errors[0]!, /at most/);
});

test('a reply with no block is plain prose and no calls', () => {
  assert.deepEqual(parseReply('Hello there.', TOOLS), { prose: 'Hello there.', calls: [], errors: [] });
});

test('the instructions go in front of the first user turn only', () => {
  const preamble = toolPreamble(TOOLS);
  assert.match(preamble, /### list_markups/);
  assert.match(preamble, /### delete_markups/);
  const sent = withPreamble(
    [
      { role: 'user', text: 'one' },
      { role: 'assistant', text: 'two' },
      { role: 'user', text: 'three' },
    ],
    'PRE',
  );
  assert.deepEqual(
    sent.map((t) => t.text),
    ['PRE\n\none', 'two', 'three'],
  );
});

test('stopping aborts the request in flight', async () => {
  const controller = new AbortController();
  const host: ToolHost = { tools: async () => TOOLS, run: async () => ({ ok: true, text: '' }) };
  const provider = {
    id: 'slow',
    toolMode: 'text' as const,
    models: async () => [],
    send: (_turns: unknown, _model: string, _events: unknown, signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        sent();
        signal?.addEventListener('abort', () => reject(signal.reason));
      }),
  };
  let sent!: () => void;
  const started = new Promise<void>((resolve) => (sent = resolve));
  const run = runChatTurn({ provider, modelId: 'AUTO', host, turns: [], userText: 'hi', signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(run, { name: 'AbortError' });
});

test('displayText hides tool blocks, finished, half-arrived, or only just started', () => {
  const call = block({ name: 'list_markups', arguments: { page: 1 } });
  assert.equal(displayText(`Let me look.\n\n${call}\n\nDone.`), 'Let me look.\n\nDone.');
  // Streaming: the block has started but not closed.
  assert.equal(displayText('Let me look.\n```redcolumn-tool\n{"name": "list_mar'), 'Let me look.');
  // Streaming: only the start of the fence has arrived.
  for (const tail of ['`', '``', '```', '```redcol', '```redcolumn-to']) assert.equal(displayText(`Checking.\n${tail}`), 'Checking.', tail);
  // A result block echoed back by the service is hidden too; other code fences stay.
  assert.equal(displayText('```redcolumn-result\n{"ok":true}\nx\n```\nOK'), 'OK');
  assert.equal(displayText('Use:\n```js\nx()\n```'), 'Use:\n```js\nx()\n```');
});

test('native tool calls and results become the text loop blocks', () => {
  const flat = flattenTurns([
    { role: 'user', text: 'Hi' },
    { role: 'assistant', text: 'Looking.', toolCalls: [{ id: 'c1', name: 'list_markups', arguments: { page: 2 } }] },
    { role: 'user', text: '', toolResults: [{ callId: 'c1', name: 'list_markups', ok: true, text: '[]' }] },
  ]);
  assert.deepEqual(
    flat.map((t) => t.text),
    ['Hi', 'Looking.\n\n```redcolumn-tool\n{"name":"list_markups","arguments":{"page":2}}\n```', '```redcolumn-result\n{"name":"list_markups","ok":true}\n[]\n```'],
  );
  assert.ok(flat.every((t) => !t.toolCalls && !t.toolResults));
});

/** A text-tools chat service that gives `answers` in turn and keeps what it was sent and uploaded. */
function textService(answers: string[]) {
  const sent: string[] = [];
  const uploaded: ChatImage[][] = [];
  const provider: ChatProvider = {
    id: 'scripted-text',
    toolMode: 'text',
    models: async () => [],
    send: async (turns) => {
      sent.push(turns.at(-1)!.text);
      return { text: answers[sent.length - 1] ?? 'done', sources: [] };
    },
    upload: async (images) => {
      uploaded.push([...images]);
      return images.map((_, i) => `F${i + 1}`);
    },
  };
  return { provider, sent, uploaded };
}

const quietHost = (log: string[]): ToolHost => ({
  tools: async () => TOOLS,
  run: async (name) => {
    log.push(name);
    return { ok: true, text: 'ok' };
  },
});

test('Re-asks after a Bad Reply: 0 gives up at the first malformed reply, 2 sends it back twice', async () => {
  const bad = block({ name: 'delete_markups', arguments: {} });
  for (const [reasks, sends] of [[0, 1], [1, 2], [2, 3]] as const) {
    const chat = textService([bad, bad, bad, 'never sent']);
    const log: string[] = [];
    await runChatTurn({ provider: chat.provider, modelId: 'm', host: quietHost(log), turns: [], userText: 'Delete', reasks });
    assert.equal(chat.sent.length, sends, `reasks ${reasks}`);
    assert.deepEqual(log, []);
  }
});

test('Tool Calls per Reply: two calls in one reply are refused at 1 and run at 2', async () => {
  const two = `${block({ name: 'list_markups', arguments: {} })}\n${block({ name: 'list_markups', arguments: { page: 2 } })}`;
  assert.match(parseReply(two, TOOLS, 1).errors[0]!, /at most 1 tools/);
  assert.deepEqual(parseReply(two, TOOLS, 2).errors, []);
  const chat = textService([two, 'OK.']);
  const log: string[] = [];
  await runChatTurn({ provider: chat.provider, modelId: 'm', host: quietHost(log), turns: [], userText: 'List', maxCallsPerReply: 2 });
  assert.equal(log.length, 2);
});

test('Longest Tool Result: a result over the limit is cut there and says how much was left out', () => {
  const results = [{ call: { name: 'list_markups', arguments: {} }, outcome: { ok: true, text: 'abcdefghij' } }];
  assert.match(resultMessage(results, 4), /\nabcd\n\[cut: 6 more characters\]\n/);
  assert.match(resultMessage(results, 10), /\nabcdefghij\n```$/);
});

test('Pictures per Message and Largest Picture limit what is uploaded', async () => {
  const picture = (bytes: number) => ({ mimeType: 'image/png' as const, data: Buffer.alloc(bytes, 1).toString('base64') });
  const results = [{ call: { name: 'snap', arguments: {} }, outcome: { ok: true, text: '', images: [picture(300), picture(30), picture(30)] } }];
  let chat = textService([]);
  await passPictures(chat.provider, results, undefined, { count: 2, maxBytes: 1000 });
  assert.deepEqual(chat.uploaded.map((u) => u.map((i) => i.name)), [['snap-1-1.png', 'snap-1-2.png']], 'the first two');
  chat = textService([]);
  await passPictures(chat.provider, results, undefined, { count: 4, maxBytes: 100 });
  assert.deepEqual(chat.uploaded.map((u) => u.map((i) => i.name)), [['snap-1-2.png', 'snap-1-3.png']], 'the 300-byte one is too big');
  chat = textService([]);
  const none = await passPictures(chat.provider, results, undefined, { count: 0, maxBytes: 1000 });
  assert.deepEqual(chat.uploaded, []);
  assert.match(none.note, /not passed on/);
});

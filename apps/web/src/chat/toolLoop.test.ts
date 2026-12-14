import assert from 'node:assert/strict';
import test from 'node:test';
import { browserTransport } from './browserTransport';
import { GleanProvider } from './glean';
import { lastUserText, startMockGlean } from './mockGlean';
import type { ChatImage, ChatProvider } from './provider';
import { displayText, MAX_CALLS_PER_REPLY, MAX_RESULT_CHARS, parseReply, passPictures, resultMessage, runChatTurn, schemaError, toolPreamble, withPreamble, type ChatEntry, type ToolHost, type ToolSpec } from './toolLoop';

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
const labels = { agentType: (type: string) => ({ label: type, description: '' }) };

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

function fakeHost(log: { name: string; args: Record<string, unknown> }[], fail?: string): ToolHost {
  return {
    tools: async () => TOOLS,
    run: async (name, args) => {
      log.push({ name, args });
      if (name === fail) return { ok: false, text: 'The person did not allow this.' };
      return { ok: true, text: JSON.stringify({ markups: [{ id: 'm1', type: 'cloud' }] }) };
    },
  };
}

test('the loop runs a tool Glean asks for and sends the result back (mock Glean server)', async () => {
  const glean = await startMockGlean({ answers: [`Checking.\n${block({ name: 'list_markups', arguments: { page: 1 } })}`, 'There is one cloud on page 1.'] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const entries: ChatEntry[] = [];
    const turns = await runChatTurn({
      provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels),
      modelId: 'AUTO',
      host: fakeHost(log),
      turns: [],
      userText: 'What is on page 1?',
      events: { onEntry: (e) => entries.push(e) },
    });
    assert.deepEqual(log, [{ name: 'list_markups', args: { page: 1 } }]);
    assert.equal(glean.chats.length, 2);
    // First request: the instructions, then the question, in the only message.
    assert.match(lastUserText(glean.chats[0]!), /### list_markups[\s\S]*What is on page 1\?$/);
    // Second request: the tool result is the most recent message, the question the oldest.
    const second = glean.chats[1]!.messages;
    assert.equal(second.length, 3);
    assert.match(second[0]!.fragments[0]!.text!, /^```redcolumn-result\n\{"name":"list_markups","ok":true\}\n\{"markups":\[\{"id":"m1","type":"cloud"\}\]\}\n```$/);
    assert.equal(second[1]!.author, 'GLEAN_AI');
    assert.match(second[2]!.fragments[0]!.text!, /What is on page 1\?$/);
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['user', 'assistant', 'tool', 'assistant'],
    );
    assert.deepEqual(entries[3], { kind: 'assistant', text: 'There is one cloud on page 1.', sources: [{ title: 'Glean help', url: 'https://example.com/glean-help' }] });
    // What to send next time: question, reply with the call, result, final reply.
    assert.deepEqual(
      turns.map((t) => t.role),
      ['user', 'assistant', 'user', 'assistant'],
    );
  } finally {
    await glean.close();
  }
});

test('a malformed call gets one re-ask, and the corrected call runs', async () => {
  const glean = await startMockGlean({ answers: [block({ name: 'delete_markups', arguments: {} }), block({ name: 'delete_markups', arguments: { ids: ['m1'] } }), 'Deleted.'] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost(log), turns: [], userText: 'Delete m1' });
    assert.deepEqual(log, [{ name: 'delete_markups', args: { ids: ['m1'] } }]);
    assert.match(lastUserText(glean.chats[1]!), /could not be used:\n- delete_markups: arguments\.ids is required\./);
  } finally {
    await glean.close();
  }
});

test('two malformed replies in a row stop the loop without running anything', async () => {
  const bad = block({ name: 'delete_markups', arguments: {} });
  const glean = await startMockGlean({ answers: [bad, bad, 'never sent'] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const entries: ChatEntry[] = [];
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost(log), turns: [], userText: 'Delete', events: { onEntry: (e) => entries.push(e) } });
    assert.equal(glean.chats.length, 2);
    assert.deepEqual(log, []);
    assert.equal(entries.at(-1)?.kind, 'notice');
  } finally {
    await glean.close();
  }
});

test('the loop stops at the step limit', async () => {
  const call = block({ name: 'list_markups', arguments: {} });
  const glean = await startMockGlean({ answers: [call, call, call, call] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const entries: ChatEntry[] = [];
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost(log), turns: [], userText: 'loop', maxSteps: 2, events: { onEntry: (e) => entries.push(e) } });
    // Two rounds of tools run; the third reply still asks for one and the loop stops instead.
    assert.equal(log.length, 2);
    assert.equal(glean.chats.length, 3);
    assert.deepEqual(entries.at(-1), { kind: 'notice', code: 'stepLimit', detail: '2' });
  } finally {
    await glean.close();
  }
});

test('a denied tool goes back to Glean as a failed result', async () => {
  const glean = await startMockGlean({ answers: [block({ name: 'delete_markups', arguments: { ids: ['m1'] } }), 'Understood.'] });
  try {
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost([], 'delete_markups'), turns: [], userText: 'Delete m1' });
    assert.match(lastUserText(glean.chats[1]!), /\{"name":"delete_markups","ok":false\}\nThe person did not allow this\./);
  } finally {
    await glean.close();
  }
});

test('stopping aborts the request in flight', async () => {
  const controller = new AbortController();
  const host = fakeHost([]);
  const provider = {
    id: 'slow',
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

const pictureHost: ToolHost = {
  tools: async () => TOOLS,
  run: async () => ({ ok: true, text: '{"page":1}\n[A picture was returned here.]', images: [{ mimeType: 'image/png', data: Buffer.from('PNGBYTES').toString('base64') }] }),
};

test('a picture a tool returns is uploaded to Glean and named by the results message', async () => {
  const glean = await startMockGlean({ answers: [block({ name: 'list_markups', arguments: {} }), 'I see it.'] });
  try {
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: pictureHost, turns: [], userText: 'Look' });
    assert.equal(glean.uploads.length, 1);
    assert.deepEqual(
      glean.uploads[0]!.map((f) => [f.name, f.type, f.bytes]),
      [['list_markups-1-1.png', 'image/png', 'PNGBYTES'.length]],
    );
    // Most recent message first: the results message carries the uploaded file's id.
    const results = glean.chats[1]!.messages[0] as { uploadedFileIds?: string[]; fragments: { text?: string }[] };
    assert.deepEqual(results.uploadedFileIds, ['FILE_1_1']);
    assert.match(results.fragments[0]!.text!, /\[The picture is attached to this message\.\]$/);
  } finally {
    await glean.close();
  }
});

test('when Glean takes no pictures, the AI is told to use the text', async () => {
  const glean = await startMockGlean({ uploads: false, answers: [block({ name: 'list_markups', arguments: {} }), 'OK.'] });
  try {
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: pictureHost, turns: [], userText: 'Look' });
    const results = glean.chats[1]!.messages[0] as { uploadedFileIds?: string[]; fragments: { text?: string }[] };
    assert.equal(results.uploadedFileIds, undefined);
    assert.match(results.fragments[0]!.text!, /could not be passed on \(Glean answered 403: Chat files are turned off\)\. Use the text in the results\.\]$/);
  } finally {
    await glean.close();
  }
});

/** A chat service that gives `answers` in turn and keeps what it was sent and uploaded. */
function scripted(answers: string[]) {
  const sent: string[] = [];
  const uploaded: ChatImage[][] = [];
  const provider: ChatProvider = {
    id: 'scripted',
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

test('Re-ask After a Bad Reply: 0 gives up at the first malformed reply, 2 sends it back twice', async () => {
  const bad = block({ name: 'delete_markups', arguments: {} });
  for (const [reasks, sends] of [[0, 1], [1, 2], [2, 3]] as const) {
    const chat = scripted([bad, bad, bad, 'never sent']);
    const log: { name: string; args: Record<string, unknown> }[] = [];
    await runChatTurn({ provider: chat.provider, modelId: 'm', host: fakeHost(log), turns: [], userText: 'Delete', reasks });
    assert.equal(chat.sent.length, sends, `reasks ${reasks}`);
    assert.deepEqual(log, []);
  }
});

test('Tool Calls per Reply: two calls in one reply are refused at 1 and run at 2', async () => {
  const two = `${block({ name: 'list_markups', arguments: {} })}\n${block({ name: 'list_markups', arguments: { page: 2 } })}`;
  assert.match(parseReply(two, TOOLS, 1).errors[0]!, /at most 1 tools/);
  assert.deepEqual(parseReply(two, TOOLS, 2).errors, []);
  const chat = scripted([two, 'OK.']);
  const log: { name: string; args: Record<string, unknown> }[] = [];
  await runChatTurn({ provider: chat.provider, modelId: 'm', host: fakeHost(log), turns: [], userText: 'List', maxCallsPerReply: 2 });
  assert.equal(log.length, 2);
});

test('Longest Tool Result: a result over the limit is cut there and says how much was left out', () => {
  const results = [{ call: { name: 'list_markups', arguments: {} }, outcome: { ok: true, text: 'abcdefghij' } }];
  assert.match(resultMessage(results, 4), /\nabcd\n\[cut: 6 more characters\]\n/);
  assert.match(resultMessage(results, 10), /\nabcdefghij\n```$/);
  assert.equal(MAX_RESULT_CHARS, 30_000);
});

test('Pictures per Message and Largest Picture limit what is uploaded', async () => {
  const picture = (bytes: number) => ({ mimeType: 'image/png' as const, data: Buffer.alloc(bytes, 1).toString('base64') });
  const results = [{ call: { name: 'snap', arguments: {} }, outcome: { ok: true, text: '', images: [picture(300), picture(30), picture(30)] } }];
  let chat = scripted([]);
  await passPictures(chat.provider, results, undefined, { count: 2, maxBytes: 1000 });
  assert.deepEqual(chat.uploaded.map((u) => u.map((i) => i.name)), [['snap-1-1.png', 'snap-1-2.png']], 'the first two');
  chat = scripted([]);
  await passPictures(chat.provider, results, undefined, { count: 4, maxBytes: 100 });
  assert.deepEqual(chat.uploaded.map((u) => u.map((i) => i.name)), [['snap-1-2.png', 'snap-1-3.png']], 'the 300-byte one is too big');
  chat = scripted([]);
  const none = await passPictures(chat.provider, results, undefined, { count: 0, maxBytes: 1000 });
  assert.deepEqual(chat.uploaded, []);
  assert.match(none.note, /not passed on/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { DENIED, IMAGE_NOTE, mcpToolHost } from './mcpTools';

function host(answer: boolean, result: unknown = { ok: true }) {
  const runs: { method: string; args: Record<string, unknown> }[] = [];
  const asked: string[] = [];
  const titles: (string | undefined)[] = [];
  const tools = mcpToolHost({
    run: async (method, args) => {
      runs.push({ method, args });
      return result;
    },
    approve: async (method, _args, title) => {
      asked.push(method);
      titles.push(title);
      return answer;
    },
  });
  return { tools, runs, asked, titles };
}

test('the chat gets the MCP server compact tool list, with tool_search and tool_call', async () => {
  const { tools } = host(true);
  const list = await tools.tools();
  const names = list.map((t) => t.name);
  for (const name of ['list_open_documents', 'list_markups', 'place_markups', 'run_command', 'tool_search', 'tool_call']) assert.ok(names.includes(name), name);
  // Tools outside the compact core are reached through tool_search, as an MCP client reaches them.
  assert.ok(!names.includes('delete_markups'));
  for (const tool of list) assert.equal((tool.inputSchema as { type?: string }).type, 'object', tool.name);
});

test('reads run without asking; changes wait for Allow', async () => {
  const { tools, runs, asked } = host(true);
  await tools.tools();
  assert.deepEqual(await tools.run('list_markups', { page: 1 }), { ok: true, text: '{"ok":true}' });
  assert.deepEqual(asked, []);
  await tools.run('update_markups', { items: [] });
  assert.deepEqual(asked, ['update_markups']);
  assert.deepEqual(
    runs.map((r) => r.method),
    ['list_markups', 'update_markups'],
  );
});

test('a denied change does not run and tells the AI so', async () => {
  const { tools, runs } = host(false);
  await tools.tools();
  assert.deepEqual(await tools.run('place_markups', { items: [] }), { ok: false, text: DENIED });
  assert.deepEqual(runs, []);
});

test('tool_call is gated by the tool it calls; deletes ask in the dispatcher, not twice', async () => {
  const { tools, runs, asked } = host(true);
  await tools.tools();
  await tools.run('tool_call', { name: 'delete_markups', arguments: { ids: ['a'] } });
  await tools.run('tool_call', { name: 'propose_takeoff', arguments: {} });
  await tools.run('tool_call', { name: 'get_sheet_info', arguments: {} });
  assert.deepEqual(asked, ['propose_takeoff']);
  assert.deepEqual(
    runs.map((r) => r.method),
    ['delete_markups', 'propose_takeoff', 'get_sheet_info'],
  );
});

test('run_command asks unless the command is one the dispatcher asks about', async () => {
  const { tools, asked } = host(true);
  await tools.tools();
  await tools.run('run_command', { id: 'edit.delete' });
  await tools.run('run_command', { id: 'view.zoomIn' });
  assert.deepEqual(asked, ['run_command']);
});

test('a picture comes back as a note in the text, and as the picture for the chat to upload', async () => {
  const { tools } = host(true, { width: 10, image: { mimeType: 'image/png', data: 'AAAA' } });
  await tools.tools();
  assert.deepEqual(await tools.run('get_page_image', {}), { ok: true, text: `{"width":10}\n${IMAGE_NOTE}`, images: [{ mimeType: 'image/png', data: 'AAAA' }] });
});

test("the prompt gets the tool's title, and the host names every tool", async () => {
  const { tools, titles } = host(true);
  await tools.tools();
  await tools.run('tool_call', { name: 'propose_takeoff', arguments: {} });
  assert.equal(typeof titles[0], 'string');
  assert.ok(titles[0]!.length > 0);
  assert.equal(tools.title('delete_markups'), 'Delete markups');
});

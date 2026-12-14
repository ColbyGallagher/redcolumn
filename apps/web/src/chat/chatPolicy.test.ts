import assert from 'node:assert/strict';
import test from 'node:test';
import { chatNeedsConfirm, commandNeedsConfirm } from './chatPolicy';

test('reading and moving the view never ask', () => {
  for (const method of ['list_markups', 'get_page_image', 'screenshot_view', 'go_to', 'highlight']) assert.equal(chatNeedsConfirm(method, {}, true), false, method);
});

test('markup edits run at once: the message gets an Undo button instead', () => {
  for (const method of ['place_markups', 'update_markups', 'set_markups', 'delete_markups', 'propose_takeoff', 'place_match_lines', 'set_stitch_region']) assert.equal(chatNeedsConfirm(method, { ids: ['a'] }, false), false, method);
});

test('what cannot be undone in the app asks: changing pages, saving, exporting, closing', () => {
  assert.equal(chatNeedsConfirm('stitch_to_page', {}, false), true);
  for (const id of ['file.save', 'file.saveAll', 'file.close', 'file.revert', 'file.exportXfdf', 'file.print', 'document.deletePages', 'document.flatten', 'document.insertPages']) assert.equal(chatNeedsConfirm('run_command', { id }, false), true, id);
  // A run_command without an id cannot be judged, so it asks.
  assert.equal(chatNeedsConfirm('run_command', {}, false), true);
});

test('menu commands that only view, arm a tool, or edit markups do not ask', () => {
  for (const id of ['view.zoomIn', 'tool.rect', 'edit.delete', 'edit.cut', 'window.chat']) assert.equal(commandNeedsConfirm(id), false, id);
});

test('tool_call is judged by the tool it calls', () => {
  assert.equal(chatNeedsConfirm('tool_call', { name: 'delete_markups', arguments: { ids: ['a'] } }, false), false);
  assert.equal(chatNeedsConfirm('tool_call', { name: 'run_command', arguments: { id: 'file.save' } }, false), true);
});

test('the everyChange setting asks before every change, as the MCP server does', () => {
  assert.equal(chatNeedsConfirm('place_markups', {}, false, 'everyChange'), true);
  assert.equal(chatNeedsConfirm('list_markups', {}, true, 'everyChange'), false);
});

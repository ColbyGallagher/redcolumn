import assert from 'node:assert/strict';
import test from 'node:test';
import { errorDetail, lastEvent, parseArguments, takeEvents } from './shared';

test('takeEvents keeps an event split across chunks until its blank line', () => {
  const state = { buf: '' };
  assert.deepEqual(takeEvents(state, 'event: content_block_delta\nda'), []);
  assert.deepEqual(takeEvents(state, 'ta: {"a":1}\n\ndata: [DO'), [{ event: 'content_block_delta', data: '{"a":1}' }]);
  assert.deepEqual(takeEvents(state, 'NE]\r\n\r\n: a comment\n\n'), [{ event: '', data: '[DONE]' }]);
  assert.deepEqual(takeEvents(state, 'data: line one\ndata: line two'), []);
  assert.deepEqual(lastEvent(state), { event: '', data: 'line one\nline two' });
});

test('errorDetail reads the error shapes services send', () => {
  assert.equal(errorDetail('{"type":"error","error":{"type":"x","message":"Bad key"}}'), 'Bad key');
  assert.equal(errorDetail('{"error":"model not found"}'), 'model not found');
  assert.equal(errorDetail('{"message":"nope"}'), 'nope');
  assert.equal(errorDetail('Bad Gateway'), 'Bad Gateway');
});

test('parseArguments takes a JSON string or an object, and says when it is neither', () => {
  assert.deepEqual(parseArguments('{"page":1}'), { arguments: { page: 1 } });
  assert.deepEqual(parseArguments({ page: 1 }), { arguments: { page: 1 } });
  assert.deepEqual(parseArguments(''), { arguments: {} });
  assert.match(parseArguments('{"page":').argumentsError!, /not a JSON object/);
});

// The words in a refused change, and what is copied for it. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InboxEntry } from '@nb/sync';
import { inboxCopyText, inboxWords } from './inboxText.ts';

const op = (type: string, payload: unknown) => ({ opId: 'o1', schemaVersion: 1, streamId: 's', type, entityId: 'e1', payload }) as never;
const entry = (ops: unknown[], reason: InboxEntry['reason']): InboxEntry => ({ id: 'i1', ops: ops as never, reason, rejectedAt: 1_780_000_000_000, label: 'x' });

test('a refused reply copies its words, why it was refused and when', () => {
  const e = entry([op('response.create', { parent: { kind: 'markup', id: 'm1' }, kind: 'reply', body: 'Grade 8.8 confirmed' })], { code: 'forbidden' });
  assert.deepEqual(inboxWords(e), ['Reply: Grade 8.8 confirmed']);
  const text = inboxCopyText(e);
  assert.match(text, /Reply: Grade 8\.8 confirmed/);
  assert.match(text, /permission/);
});

test('a change with no words is copied as its data, so nothing is lost', () => {
  const e = entry([op('placement.patch', { geometry: { points: [[1, 2]] } })], { code: 'deleted', kind: 'markup', id: 'm1' });
  assert.deepEqual(inboxWords(e), []);
  assert.match(inboxCopyText(e), /"points"/);
});

test('a new markup copies its comment and its custom column text, like a changed one', () => {
  const created = entry([op('markup.create', { content: { comment: 'Check lap', subject: 'ignored', fields: { c1: 'Grade 8.8' } } })], { code: 'forbidden' });
  assert.deepEqual(inboxWords(created), ['Comment: Check lap', 'Column: Grade 8.8']);
  const changed = entry([op('markup.patch', { set: { comment: 'Check lap' }, fields: { c1: 'Grade 8.8' } })], { code: 'forbidden' });
  assert.deepEqual(inboxWords(changed), ['Comment: Check lap', 'Column: Grade 8.8']);
});

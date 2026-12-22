import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shareFile, type ShareWays } from './shareFile.ts';

/** Ways that note what was done. */
function ways(extra: Partial<ShareWays> = {}) {
  const done: string[] = [];
  const all: ShareWays = {
    save: async () => (done.push('save'), 'plan (page 2).pdf'),
    mail: () => void done.push('mail'),
    ...extra,
  };
  return { done, all };
}

test('the share sheet, where there is one, is all that happens', async () => {
  const { done, all } = ways({ sheet: async () => void done.push('sheet'), draft: async () => void done.push('draft') });
  assert.deepEqual(await shareFile(all), { by: 'sheet' });
  assert.deepEqual(done, ['sheet']);
});

test('a draft with the file attached saves nothing and opens no second email', async () => {
  const { done, all } = ways({ draft: async () => void done.push('draft') });
  assert.deepEqual(await shareFile(all), { by: 'draft' });
  assert.deepEqual(done, ['draft']);
});

test('when the draft cannot be made, the file is saved and an empty email opened, and says so', async () => {
  const { done, all } = ways({ draft: async () => Promise.reject(new Error('No program opens .eml files.')) });
  assert.deepEqual(await shareFile(all), { by: 'saved', name: 'plan (page 2).pdf', draftFailed: true });
  assert.deepEqual(done, ['save', 'mail']);
});

test('without drafts (web, macOS, Linux) the file is saved and an empty email opened', async () => {
  const { done, all } = ways();
  assert.deepEqual(await shareFile(all), { by: 'saved', name: 'plan (page 2).pdf', draftFailed: false });
  assert.deepEqual(done, ['save', 'mail']);
});

test('cancelling the save opens no email', async () => {
  const { done, all } = ways({ save: async () => null });
  assert.deepEqual(await shareFile(all), { by: 'cancelled' });
  assert.deepEqual(done, []);
});

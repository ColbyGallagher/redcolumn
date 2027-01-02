import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ServerClientError } from '../connect/client.ts';
import {
  canCheckerDelete,
  canCheckerEdit,
  checkerBadgeLabel,
  checkerChangeOf,
  checkerOfflineMessage,
  describeCheckerError,
  describeHistoryEntry,
  editFieldOf,
  formatChangeDate,
  isCheckerItemKind,
  patchFor,
  removedByChecker,
  showsCheckerDelete,
  showsCheckerEdit,
  wordingIn,
} from './checkerEditDelete.ts';
import type { FetchLike } from './documentsApi.ts';
import {
  checkDeleteItem,
  checkEditItem,
  getCheckerHistory,
  type CheckerHistoryEntry,
  type WorkflowItemSummary,
} from './releaseApi.ts';

function mockResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function item(overrides: Partial<WorkflowItemSummary> = {}): WorkflowItemSummary {
  return {
    kind: 'issue',
    id: 'iss-1',
    title: 'Check rebar cover',
    issueNumber: 1,
    rev: 1,
    originLaneId: 'lane-a',
    checkingState: 'submitted',
    approvedRev: null,
    returnNote: null,
    releasedToLaneIds: [],
    actions: { canSubmit: false, canApprove: true, canReturn: true, canRelease: false },
    ...overrides,
  };
}

describe('checker edit and delete helpers', () => {
  it('names the field a checker rewords for each kind of item', () => {
    assert.equal(editFieldOf('issue'), 'title');
    assert.equal(editFieldOf('markup'), 'text');
    assert.equal(editFieldOf('response'), 'body');
    assert.deepEqual(patchFor('issue', 'New'), { title: 'New' });
    assert.deepEqual(patchFor('markup', 'New'), { text: 'New' });
    assert.deepEqual(patchFor('response', 'New'), { body: 'New' });
    assert.equal(isCheckerItemKind('issue'), true);
    assert.equal(isCheckerItemKind('statusEvent'), false);
    assert.equal(wordingIn({ title: 'T' }), 'T');
    assert.equal(wordingIn({ body: 'B' }), 'B');
    assert.equal(wordingIn(undefined), '');
  });

  it('offers Edit and Delete only to a checker, and disables them offline', () => {
    const plain = item();
    assert.equal(showsCheckerEdit(plain), false);
    assert.equal(showsCheckerDelete(plain), false);

    const checker = item({ canCheckEdit: true, canCheckDelete: true });
    assert.equal(showsCheckerEdit(checker), true);
    assert.equal(showsCheckerDelete(checker), true);
    assert.equal(canCheckerEdit(checker, false), true);
    assert.equal(canCheckerDelete(checker, false), true);
    assert.equal(canCheckerEdit(checker, true), false);
    assert.equal(canCheckerDelete(checker, true), false);

    const gone = item({ canCheckEdit: true, canCheckDelete: true, deletedAt: '2026-12-01T10:00:00.000Z' });
    assert.equal(showsCheckerEdit(gone), false);
    assert.equal(showsCheckerDelete(gone), false);

    assert.equal(checkerOfflineMessage(false), null);
    assert.equal(checkerOfflineMessage(true), 'Editing or deleting as a checker requires a connection to the server.');
  });

  it('tells the author what a checker did, and nothing for an item left alone', () => {
    assert.equal(checkerChangeOf(item()), null);
    assert.equal(checkerBadgeLabel(item()), null);
    assert.equal(checkerChangeOf(item({ checkerEditCount: 0, deletedAt: null })), null);

    const once = item({ checkerEditCount: 1 });
    assert.equal(checkerChangeOf(once), 'edited');
    assert.equal(checkerBadgeLabel(once), 'Edited by a checker');
    assert.equal(checkerBadgeLabel(item({ checkerEditCount: 3 })), 'Edited by a checker 3 times');

    const removed = item({ deletedAt: '2026-12-01T10:00:00.000Z', deletedByCheckerName: 'Bob Checker', checkerEditCount: 2 });
    assert.equal(checkerChangeOf(removed), 'deleted');
    assert.equal(checkerBadgeLabel(removed), 'Removed by Bob Checker before release');
    assert.equal(
      checkerBadgeLabel(item({ deletedAt: '2026-12-01T10:00:00.000Z', deletedByCheckerName: null })),
      'Removed by a checker before release',
    );
  });

  it('lists the items a checker removed', () => {
    const items = [item({ id: 'a' }), item({ id: 'b', deletedAt: '2026-12-01T10:00:00.000Z' }), item({ id: 'c', checkerEditCount: 1 })];
    assert.deepEqual(removedByChecker(items).map((i) => i.id), ['b']);
  });

  it('shows each change as the original, the edit and who made it', () => {
    const edit: CheckerHistoryEntry = {
      id: 'op-1',
      type: 'check.edit',
      at: '2026-12-01T10:30:00.000Z',
      actor: { id: 'u-1', name: 'Bob Checker' },
      prevRev: 1,
      newRev: 2,
      before: { title: 'Old wording' },
      after: { title: 'New wording' },
      note: 'Clearer',
    };
    assert.deepEqual(describeHistoryEntry(edit), {
      id: 'op-1',
      kind: 'edit',
      summary: 'Reworded by Bob Checker before release',
      date: '2026-12-01',
      original: 'Old wording',
      changed: 'New wording',
      note: 'Clearer',
    });

    const del: CheckerHistoryEntry = {
      id: 'op-2',
      type: 'check.delete',
      at: '2026-12-02T08:00:00.000Z',
      actor: { id: 'u-1', name: '' },
      prevRev: 2,
      before: { title: 'New wording' },
    };
    assert.deepEqual(describeHistoryEntry(del), {
      id: 'op-2',
      kind: 'delete',
      summary: 'Removed by a checker before release',
      date: '2026-12-02',
      original: 'New wording',
      changed: null,
      note: null,
    });

    assert.equal(formatChangeDate('not a time'), '');
  });

  it('describes failures for the person who tried', () => {
    assert.equal(describeCheckerError(new ServerClientError(401, 'unauthenticated')), 'Your session has expired. Please sign in again.');
    assert.equal(describeCheckerError(new ServerClientError(404, 'not_found')), 'This item is no longer available to you.');
    assert.equal(describeCheckerError(new ServerClientError(403, 'forbidden')), 'You are not a checker for this item.');
    // The project leaves comments to their authors: a checker is told so, not that they are none.
    assert.equal(describeCheckerError(new ServerClientError(403, 'only_author')), 'Only the author can edit this.');
    assert.equal(
      describeCheckerError(new ServerClientError(409, 'rev_mismatch')),
      'The item changed since you opened it. Close this and try again.',
    );
    assert.match(describeCheckerError(new ServerClientError(409, 'invalid_state')), /already be released or deleted/);
    assert.match(describeCheckerError(new ServerClientError(400, 'invalid_request')), /not accepted/);
    assert.equal(describeCheckerError(new ServerClientError(500, 'boom')), 'Request failed (boom).');
    assert.match(describeCheckerError(new TypeError('fetch failed')), /Could not reach the server/);
  });
});

describe('checker API calls', () => {
  it('sends edit, delete and history requests to the expected endpoints', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    const fakeFetch: FetchLike = async (input, init) => {
      calls.push({ url: input, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (input.endsWith('/checking/edit')) {
        return mockResponse(200, { ok: true, itemKind: 'issue', itemId: 'iss-1', prevRev: 1, newRev: 2, checkingState: 'submitted' });
      }
      if (input.endsWith('/checking/delete')) {
        return mockResponse(200, { ok: true, itemKind: 'issue', itemId: 'iss-1', deleted: true });
      }
      return mockResponse(200, {
        itemKind: 'issue',
        itemId: 'iss-1',
        entries: [
          {
            id: 'op-1',
            type: 'check.edit',
            at: '2026-12-01T10:00:00.000Z',
            actor: { id: 'u-1', name: 'Bob Checker' },
            prevRev: 1,
            newRev: 2,
            before: { title: 'A' },
            after: { title: 'B' },
          },
        ],
      });
    };

    const edited = await checkEditItem(
      'proj-1',
      { scopeId: 'scope-1', itemKind: 'issue', itemId: 'iss-1', patch: { title: 'B' }, note: 'Clearer', expectedRev: 1 },
      fakeFetch,
    );
    assert.equal(edited.newRev, 2);
    const deleted = await checkDeleteItem('proj-1', { itemKind: 'issue', itemId: 'iss-1', note: 'Duplicate' }, fakeFetch);
    assert.equal(deleted.deleted, true);
    const history = await getCheckerHistory('proj-1', { itemKind: 'issue', itemId: 'iss-1', scopeId: 'scope 1' }, fakeFetch);
    assert.equal(history.entries[0]?.actor.name, 'Bob Checker');

    assert.deepEqual(calls[0], {
      url: '/api/projects/proj-1/checking/edit',
      method: 'POST',
      body: { scopeId: 'scope-1', itemKind: 'issue', itemId: 'iss-1', patch: { title: 'B' }, note: 'Clearer', expectedRev: 1 },
    });
    assert.deepEqual(calls[1], {
      url: '/api/projects/proj-1/checking/delete',
      method: 'POST',
      body: { itemKind: 'issue', itemId: 'iss-1', note: 'Duplicate' },
    });
    assert.equal(calls[2]?.url, '/api/projects/proj-1/checking/history/issue/iss-1?scopeId=scope%201');
    assert.equal(calls[2]?.method, undefined);
  });

  it('raises the server’s refusal with its status and code', async () => {
    const refuse = (status: number, error: string): FetchLike => async () => mockResponse(status, { error });
    await assert.rejects(
      checkEditItem('p', { itemKind: 'issue', itemId: 'i', patch: { title: 'x' } }, refuse(403, 'forbidden')),
      (err: unknown) => err instanceof ServerClientError && err.status === 403 && err.code === 'forbidden',
    );
    await assert.rejects(
      checkDeleteItem('p', { itemKind: 'issue', itemId: 'i' }, refuse(409, 'invalid_state')),
      (err: unknown) => err instanceof ServerClientError && err.status === 409 && err.code === 'invalid_state',
    );
    await assert.rejects(
      getCheckerHistory('p', { itemKind: 'issue', itemId: 'i' }, refuse(404, 'not_found')),
      (err: unknown) => err instanceof ServerClientError && err.status === 404,
    );
  });
});

describe('a project without sides says nothing of release', () => {
  const gone = { deletedAt: '2026-12-01T10:00:00.000Z', checkerEditCount: 1 };
  const entry = (type: 'check.edit' | 'check.delete'): CheckerHistoryEntry => ({
    id: 'op-9',
    type,
    at: '2026-12-01T10:30:00.000Z',
    actor: { id: 'u-1', name: 'Bob Checker' },
    prevRev: 1,
    newRev: 2,
    before: { title: 'Old wording' },
  });

  it('in the badge, the history and the refusal', () => {
    assert.equal(checkerBadgeLabel({ ...gone, deletedByCheckerName: 'Bob Checker' }, false), 'Removed by Bob Checker as checker');
    assert.equal(checkerBadgeLabel({ ...gone, deletedByCheckerName: null }, false), 'Removed by a checker');
    assert.equal(describeHistoryEntry(entry('check.delete'), false).summary, 'Removed by Bob Checker as checker');
    assert.equal(describeHistoryEntry(entry('check.edit'), false).summary, 'Reworded by Bob Checker as checker');
    assert.equal(
      describeCheckerError(new ServerClientError(409, 'invalid_state'), false),
      'This item can no longer be changed by a checker; it may already be approved or deleted.',
    );
  });
});

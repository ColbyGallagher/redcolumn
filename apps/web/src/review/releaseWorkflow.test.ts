import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ServerClientError } from '../connect/client.ts';
import type { FetchLike } from './documentsApi.ts';
import {
  approveCheckingItems,
  pollReleaseBatch,
  previewReleaseItems,
  returnCheckingItems,
  startReleaseBatchRequest,
  submitCheckingItems,
  type ReleaseBatchView,
  type WorkflowItemSummary,
} from './releaseApi.ts';
import {
  canRunWorkflowAction,
  checkingStateLabel,
  countBatchOutcomes,
  describeReleaseReason,
  formatPreviewSummary,
  generateBatchId,
  offlineGuardMessage,
  summarizeSelectionActions,
} from './releaseWorkflow.ts';

function mockResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('releaseWorkflow helpers', () => {
  it('formats checking-state labels and release reasons', () => {
    assert.equal(checkingStateLabel('draft'), 'Draft');
    assert.equal(checkingStateLabel('submitted'), 'Submitted for check');
    assert.equal(checkingStateLabel('approved'), 'Approved');
    assert.equal(checkingStateLabel('returned'), 'Returned');
    assert.equal(checkingStateLabel('released'), 'Released');
    assert.equal(checkingStateLabel('withdrawn'), 'Withdrawn');
    assert.equal(checkingStateLabel('stopped'), 'Stopped');

    assert.equal(describeReleaseReason('not_found'), 'Not found or not visible');
    assert.equal(describeReleaseReason('rev_mismatch'), 'Item changed since preview; refresh and try again');
    assert.equal(describeReleaseReason('invalid_state', 'Gate requires check'), 'Gate requires check');
  });

  it('enforces offline guard helpers', () => {
    assert.equal(offlineGuardMessage(false), null);
    assert.equal(offlineGuardMessage(true), 'Releasing requires a connection to the server.');
    assert.equal(canRunWorkflowAction(true, 3), false);
    assert.equal(canRunWorkflowAction(false, 0), false);
    assert.equal(canRunWorkflowAction(false, 2), true);
  });

  it('formats preview summaries and counts batch outcomes', () => {
    assert.equal(formatPreviewSummary({ summary: { releasableCount: 1, blockedCount: 0 } }), '1 item ready to release');
    assert.equal(formatPreviewSummary({ summary: { releasableCount: 3, blockedCount: 0 } }), '3 items ready to release');
    assert.equal(formatPreviewSummary({ summary: { releasableCount: 0, blockedCount: 2 } }), '2 items blocked');
    assert.equal(formatPreviewSummary({ summary: { releasableCount: 2, blockedCount: 1 } }), '2 ready, 1 blocked');

    assert.deepEqual(
      countBatchOutcomes([
        { kind: 'issue', id: 'a', ok: true },
        { kind: 'issue', id: 'b', ok: false, error: 'invalid_state' },
        { kind: 'issue', id: 'c', ok: true },
      ]),
      { succeeded: 2, failed: 1 },
    );
  });

  it('groups selected items by available workflow actions and generates safe batch ids', () => {
    const items: WorkflowItemSummary[] = [
      {
        kind: 'issue',
        id: 'iss-1',
        title: 'First',
        issueNumber: 1,
        rev: 1,
        originLaneId: 'lane-a',
        checkingState: 'draft',
        approvedRev: null,
        returnNote: null,
        releasedToLaneIds: [],
        actions: { canSubmit: true, canApprove: false, canReturn: false, canRelease: false },
      },
      {
        kind: 'issue',
        id: 'iss-2',
        title: 'Second',
        issueNumber: 2,
        rev: 1,
        originLaneId: 'lane-a',
        checkingState: 'approved',
        approvedRev: 1,
        returnNote: null,
        releasedToLaneIds: [],
        actions: { canSubmit: false, canApprove: true, canReturn: true, canRelease: true },
      },
    ];
    const summary = summarizeSelectionActions(items);
    assert.deepEqual(summary.submittable.map((i) => i.id), ['iss-1']);
    assert.deepEqual(summary.approvable.map((i) => i.id), ['iss-2']);
    assert.deepEqual(summary.returnable.map((i) => i.id), ['iss-2']);
    assert.deepEqual(summary.releasable.map((i) => i.id), ['iss-2']);

    const b1 = generateBatchId();
    const b2 = generateBatchId();
    assert.match(b1, /^batch_[A-Za-z0-9_]+$/);
    assert.notEqual(b1, b2);
  });
});

describe('releaseApi client calls', () => {
  it('sends submit, approve, return, and preview requests to expected endpoints', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    const fakeFetch: FetchLike = async (input, init) => {
      calls.push({
        url: input,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (input.endsWith('/releases/preview')) {
        return mockResponse(200, {
          gate: { id: 'g1', name: 'Route', fromLaneId: 'l1', toLaneIds: ['l2'], requiresCheck: true },
          targetLanes: [{ id: 'l2', name: 'Contractor' }],
          items: [{ kind: 'issue', id: 'i1', title: 'Test', currentRev: 1, canRelease: true, alreadyReleasedTo: [] }],
          summary: { releasableCount: 1, blockedCount: 0 },
        });
      }
      return mockResponse(200, { results: [{ kind: 'issue', id: 'i1', ok: true }] });
    };

    await submitCheckingItems('proj-1', { items: [{ kind: 'issue', id: 'i1' }] }, fakeFetch);
    await approveCheckingItems('proj-1', { items: [{ kind: 'issue', id: 'i1' }] }, fakeFetch);
    await returnCheckingItems('proj-1', { items: [{ kind: 'issue', id: 'i1' }], note: 'Fix callout' }, fakeFetch);
    const preview = await previewReleaseItems(
      'proj-1',
      { gateId: 'g1', targetLaneIds: ['l2'], items: [{ kind: 'issue', id: 'i1' }] },
      fakeFetch,
    );

    assert.equal(calls.length, 4);
    assert.equal(calls[0]?.url, '/api/projects/proj-1/checking/submit');
    assert.equal(calls[1]?.url, '/api/projects/proj-1/checking/approve');
    assert.equal(calls[2]?.url, '/api/projects/proj-1/checking/return');
    assert.deepEqual(calls[2]?.body, { items: [{ kind: 'issue', id: 'i1' }], note: 'Fix callout' });
    assert.equal(calls[3]?.url, '/api/projects/proj-1/releases/preview');
    assert.equal(preview.summary.releasableCount, 1);
  });

  it('polls release batches until completed and surfaces 409 batch_conflict on retry mismatch', async () => {
    let pollCount = 0;
    const states: ReleaseBatchView['status'][] = ['queued', 'running', 'completed'];
    const fakeFetch: FetchLike = async (input, init) => {
      if (init?.method === 'POST' && input.endsWith('/releases')) {
        const body = JSON.parse(String(init.body)) as { batchId: string; retryFailed?: boolean };
        if (body.batchId === 'conflict-batch') {
          return mockResponse(409, { error: 'batch_conflict' });
        }
        return mockResponse(202, {
          batchId: body.batchId,
          projectId: 'proj-1',
          scopeId: 'scope-1',
          gateId: 'g1',
          targetLaneIds: ['l2'],
          status: 'queued',
          results: [],
          createdAt: '2026-12-06T00:00:00.000Z',
          completedAt: null,
        });
      }
      const status = states[Math.min(pollCount, states.length - 1)]!;
      pollCount += 1;
      return mockResponse(200, {
        batchId: 'b1',
        projectId: 'proj-1',
        scopeId: 'scope-1',
        gateId: 'g1',
        targetLaneIds: ['l2'],
        status,
        results: status === 'completed' ? [{ kind: 'issue', id: 'i1', ok: true, rev: 1 }] : [],
        createdAt: '2026-12-06T00:00:00.000Z',
        completedAt: status === 'completed' ? '2026-12-06T00:00:01.000Z' : null,
      });
    };

    const started = await startReleaseBatchRequest(
      'proj-1',
      { batchId: 'b1', gateId: 'g1', items: [{ kind: 'issue', id: 'i1', expectedRev: 1 }] },
      fakeFetch,
    );
    assert.equal(started.status, 'queued');

    const seen: string[] = [];
    const finalBatch = await pollReleaseBatch('proj-1', 'b1', {
      fetchImpl: fakeFetch,
      sleep: async () => {},
      onUpdate: (b) => seen.push(b.status),
    });
    assert.deepEqual(seen, ['queued', 'running', 'completed']);
    assert.equal(finalBatch.status, 'completed');
    assert.equal(finalBatch.results[0]?.ok, true);

    await assert.rejects(
      startReleaseBatchRequest(
        'proj-1',
        { batchId: 'conflict-batch', gateId: 'g1', items: [{ kind: 'issue', id: 'i1' }] },
        fakeFetch,
      ),
      (err: unknown) => err instanceof ServerClientError && err.status === 409 && err.code === 'batch_conflict',
    );
  });

  it('aborts pollReleaseBatch immediately when signal is aborted', async () => {
    const controller = new AbortController();
    let calls = 0;
    const fakeFetch: FetchLike = async () => {
      calls += 1;
      return mockResponse(200, {
        batchId: 'b-abort',
        projectId: 'proj-1',
        scopeId: 'scope-1',
        gateId: 'g1',
        targetLaneIds: ['l2'],
        status: 'running',
        results: [],
        createdAt: '2026-12-06T00:00:00.000Z',
        completedAt: null,
      });
    };

    const promise = pollReleaseBatch('proj-1', 'b-abort', {
      fetchImpl: fakeFetch,
      intervalMs: 60_000,
      signal: controller.signal,
      onUpdate: () => {
        controller.abort();
      },
    });

    await assert.rejects(promise, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(calls, 1);
  });
});

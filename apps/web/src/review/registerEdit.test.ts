import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import type { Operation, StatusDef } from '@nb/ops';
import { EMPTY_REGISTER_FILTER } from './projectRegister.ts';
import type { ProjectRegisterData, ProjectRegisterEntry, ProjectRegisterReply } from './registerApi.ts';
import {
  applyConfirmedEditToRegister,
  applyViaOpenReviewDocument,
  buildAddReplyOps,
  buildDeleteReplyOp,
  buildEditReplyOp,
  buildMarkupFieldOp,
  buildStatusOps,
  buildTickOps,
  classifyStreamOpsFailure,
  commentFieldForEntry,
  denyCodeMessage,
  executeRegisterEdit,
  filterRegisterEntriesWithPinned,
  runBulkRegisterAction,
  type RegisterEditContext,
} from './registerEdit.ts';
import type { ReviewDocument } from './ReviewDocument.ts';

const STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'answered', name: 'Answered', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
  { id: 'void', name: 'Void', category: 'void' },
];

const CTX: RegisterEditContext = {
  projectId: 'proj-1',
  scopeId: 'scope-1',
  statuses: STATUSES,
  actorId: 'u-admin',
  actorName: 'Sam Admin',
};

function makeEntry(overrides: Partial<ProjectRegisterEntry> = {}): ProjectRegisterEntry {
  return {
    markupId: 'm-1',
    issueId: 'iss-1',
    issueNumber: 1,
    statusId: 'open',
    checked: false,
    documentId: 'doc-1',
    documentNumber: 'S-101',
    documentTitle: 'Roof Plan',
    discipline: 'Structural',
    revisionId: 'rev-1',
    revisionLabel: 'A',
    pageIndex: 0,
    sheetNumber: 'S-101',
    markupType: 'cloud',
    subject: 'Framing',
    label: '',
    comment: 'Check beam depth',
    text: '',
    color: '#dc2626',
    authorId: 'u-rev',
    authorName: 'Ben Reviewer',
    createdAt: 1_700_000_000_000,
    modifiedAt: 1_700_000_000_000,
    replies: [],
    closedById: null,
    closedByName: null,
    closedAt: null,
    versions: { comment: 2, text: 0, subject: 1, checked: 3 },
    permissions: {
      editMarkup: true,
      changeStatus: true,
      allowedStatuses: ['open', 'answered', 'closed', 'void'],
      tick: true,
      reply: true,
    },
    ...overrides,
  };
}

function makeIds() {
  let n = 0;
  return () => `id-${++n}`;
}

describe('registerEdit operation builders', () => {
  it('builds markup.patch with basedOn for subject and comment/text', () => {
    const entry = makeEntry();
    const subj = buildMarkupFieldOp(entry, 'subject', '  Roof Steel  ', { newId: makeIds(), now: () => 100 });
    assert.equal(subj.streamId, 'doc-1');
    assert.equal(subj.ops.length, 1);
    assert.deepEqual(subj.ops[0], {
      opId: 'id-1',
      schemaVersion: 1,
      streamId: 'doc-1',
      type: 'markup.patch',
      entityId: 'm-1',
      basedOn: { subject: 1 },
      payload: { set: { subject: 'Roof Steel' } },
      clientTime: 100,
    });

    const cleared = buildMarkupFieldOp(entry, 'comment', '', { newId: makeIds(), now: () => 200 });
    assert.equal(cleared.ops[0]!.type, 'markup.patch');
    if (cleared.ops[0]!.type === 'markup.patch') {
      assert.deepEqual(cleared.ops[0]!.basedOn, { comment: 2 });
      assert.deepEqual(cleared.ops[0]!.payload, { set: { comment: null } });
    }
  });

  it('picks text field for text-only markups and comment otherwise', () => {
    assert.equal(commentFieldForEntry({ comment: '', text: 'Callout note' }), 'text');
    assert.equal(commentFieldForEntry({ comment: 'Main note', text: 'Callout note' }), 'comment');
    assert.equal(commentFieldForEntry({ comment: '', text: '' }), 'comment');
  });

  it('builds status.transition for an existing issue with from and revisionSeenId', () => {
    const entry = makeEntry({ issueId: 'iss-1', statusId: 'open', revisionId: 'rev-2' });
    const built = buildStatusOps(CTX, entry, 'closed', { newId: makeIds(), now: () => 300 });
    assert.equal(built.streamId, 'proj-1');
    assert.equal(built.createdIssueId, undefined);
    assert.equal(built.ops.length, 1);
    assert.equal(built.ops[0]!.type, 'status.transition');
    if (built.ops[0]!.type === 'status.transition') {
      assert.deepEqual(built.ops[0]!.payload, {
        issueId: 'iss-1',
        from: 'open',
        to: 'closed',
        revisionSeenId: 'rev-2',
      });
    }
  });

  it('raises an issue atomically when setting status on a markup without one', () => {
    const entry = makeEntry({ issueId: null, issueNumber: null, statusId: 'none' });
    // Target is 'closed' -> batch of [issue.create(open), status.transition(open -> closed)]
    const built = buildStatusOps(CTX, entry, 'closed', { newId: makeIds(), now: () => 400 });
    assert.equal(built.streamId, 'proj-1');
    assert.ok(built.createdIssueId);
    assert.equal(built.ops.length, 2);
    assert.equal(built.ops[0]!.type, 'issue.create');
    assert.equal(built.ops[1]!.type, 'status.transition');
    assert.equal(built.ops[0]!.batchId, built.ops[1]!.batchId);
    assert.equal(built.ops[0]!.batchSize, 2);
    if (built.ops[0]!.type === 'issue.create') {
      assert.equal(built.ops[0]!.payload.status, 'open');
      assert.deepEqual(built.ops[0]!.payload.markupIds, ['m-1']);
    }
    if (built.ops[1]!.type === 'status.transition') {
      assert.equal(built.ops[1]!.payload.issueId, built.createdIssueId);
      assert.equal(built.ops[1]!.payload.from, 'open');
      assert.equal(built.ops[1]!.payload.to, 'closed');
    }

    // Target is the first open status -> single issue.create op is enough
    const openOnly = buildStatusOps(CTX, entry, 'open', { newId: makeIds(), now: () => 400 });
    assert.equal(openOnly.ops.length, 1);
    assert.equal(openOnly.ops[0]!.type, 'issue.create');
    assert.equal(openOnly.ops[0]!.batchId, undefined);
  });

  it('raises an issue atomically when ticking or replying to a markup without one', () => {
    const entry = makeEntry({ issueId: null, issueNumber: null, statusId: 'none' });
    const tick = buildTickOps(CTX, entry, true, { newId: makeIds(), now: () => 500 });
    assert.equal(tick.ops.length, 2);
    assert.equal(tick.ops[0]!.type, 'issue.create');
    assert.equal(tick.ops[1]!.type, 'issue.patch');
    assert.equal(tick.ops[0]!.batchId, tick.ops[1]!.batchId);
    if (tick.ops[1]!.type === 'issue.patch') {
      assert.deepEqual(tick.ops[1]!.basedOn, { checked: 0 });
      assert.deepEqual(tick.ops[1]!.payload, { checked: true });
    }

    const reply = buildAddReplyOps(CTX, entry, 'rep-1', 'Looks good', null, { newId: makeIds(), now: () => 600 });
    assert.equal(reply.ops.length, 2);
    assert.equal(reply.ops[0]!.type, 'issue.create');
    assert.equal(reply.ops[1]!.type, 'response.create');
    if (reply.ops[1]!.type === 'response.create') {
      assert.deepEqual(reply.ops[1]!.payload.parent, { kind: 'issue', id: reply.createdIssueId });
      assert.equal(reply.ops[1]!.payload.body, 'Looks good');
    }
  });

  it('builds response.patch with basedOn and response.delete', () => {
    const reply: ProjectRegisterReply = {
      id: 'rep-9',
      authorId: 'u-rev',
      authorName: 'Ben',
      text: 'Old reply',
      createdAt: 100,
      parentId: null,
      kind: 'reply',
      bodyVersion: 4,
      canEdit: true,
      canDelete: true,
    };
    const edit = buildEditReplyOp('proj-1', reply, 'New reply', { newId: makeIds(), now: () => 700 });
    assert.equal(edit.ops[0]!.type, 'response.patch');
    if (edit.ops[0]!.type === 'response.patch') {
      assert.deepEqual(edit.ops[0]!.basedOn, { body: 4 });
      assert.deepEqual(edit.ops[0]!.payload, { body: 'New reply' });
    }

    const del = buildDeleteReplyOp('proj-1', 'rep-9', { newId: makeIds(), now: () => 800 });
    assert.equal(del.ops[0]!.type, 'response.delete');
    assert.equal(del.ops[0]!.entityId, 'rep-9');
  });
});

describe('registerEdit execution, conflicts, offline and open-document delegation', () => {
  it('refuses edits when offline without calling fetch', async () => {
    let called = false;
    const res = await executeRegisterEdit({
      ctx: CTX,
      entry: makeEntry(),
      action: { kind: 'comment', value: 'Offline edit' },
      offline: true,
      fetchImpl: async () => {
        called = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.kind, 'offline');
  });

  it('classifies HTTP 409 conflict, 403 forbidden, and 401 auth errors distinctly', () => {
    const conflict = classifyStreamOpsFailure({
      ok: false,
      status: 409,
      code: 'conflict',
      rejection: { code: 'conflict', conflicts: [{ kind: 'markup', id: 'm-1', groups: ['comment'] }] },
    });
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.kind, 'conflict');

    const forbidden = classifyStreamOpsFailure({
      ok: false,
      status: 403,
      code: 'forbidden',
      rejection: { code: 'forbidden', message: 'locked' },
    });
    assert.equal(forbidden.ok, false);
    if (!forbidden.ok) {
      assert.equal(forbidden.kind, 'forbidden');
      assert.match(forbidden.message, /locked/i);
    }

    const auth = classifyStreamOpsFailure({ ok: false, status: 401, code: 'unauthenticated' });
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.kind, 'auth');
  });

  it('delegates to an open connected ReviewDocument instead of HTTP when the markup is open', async () => {
    let httpCalled = false;
    let updatedPatch: Record<string, unknown> | null = null;
    let editCount = 0;
    const listeners = new Set<() => void>();
    const fakeDoc = {
      closing: false,
      sessionEnded: false,
      readOnly: false,
      problem: null,
      get editCount() {
        return editCount;
      },
      get: (id: string) => (id === 'm-1' ? { id: 'm-1', comment: 'Check beam depth' } : undefined),
      update: (_id: string, patch: Record<string, unknown>) => {
        updatedPatch = patch;
        editCount += 1;
        setTimeout(() => {
          for (const l of listeners) l();
        }, 5);
      },
      sync: {
        connection: 'connected',
        pendingCount: 0,
        inbox: [],
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    } as unknown as ReviewDocument;

    const res = await executeRegisterEdit({
      ctx: CTX,
      entry: makeEntry(),
      action: { kind: 'comment', value: 'Updated via open tab' },
      offline: false,
      fetchImpl: async () => {
        httpCalled = true;
        return new Response('{}', { status: 200 });
      },
      openDocument: fakeDoc,
    });
    assert.equal(httpCalled, false);
    assert.deepEqual(updatedPatch, { comment: 'Updated via open tab' });
    assert.deepEqual(res, { ok: true });
  });

  it('applies confirmed edits locally so immediate exports have the new values', () => {
    const reg: ProjectRegisterData = {
      project: { id: 'proj-1', name: 'Bridge', number: 'P-1', description: null },
      statuses: STATUSES,
      documents: [],
      entries: [makeEntry()],
      generatedAt: '2026-01-01T00:00:00.000Z',
    };
    const next = applyConfirmedEditToRegister(reg, 'm-1', { kind: 'comment', value: 'Fresh comment' }, { now: 999 });
    assert.equal(next.entries[0]!.comment, 'Fresh comment');
    assert.equal(next.entries[0]!.versions?.comment, 3);

    const closed = applyConfirmedEditToRegister(next, 'm-1', { kind: 'status', statusId: 'closed' }, { actorId: 'u-admin', actorName: 'Sam Admin', now: 1000 });
    assert.equal(closed.entries[0]!.statusId, 'closed');
    assert.equal(closed.entries[0]!.closedByName, 'Sam Admin');
    assert.equal(closed.entries[0]!.revisionCheckedLabel, 'A');
  });

  it('offers a project admin only where an admin may edit', () => {
    assert.equal(denyCodeMessage('not_author', false), 'Only the author or a project admin can edit this.');
    assert.equal(denyCodeMessage('only_author', false), 'Only the author can edit this.');
  });

  it('returns clear translated messages for every deny code', () => {
    for (const code of [
      'viewer',
      'session_locked',
      'session_closed',
      'record_locked',
      'not_author',
      'cannot_close',
      'other_lane',
      'released',
    ] as const) {
      assert.ok(denyCodeMessage(code, false).length > 5);
    }
    assert.match(denyCodeMessage(undefined, true), /offline/i);
  });

  it('says why Closed is disabled in the words the drawing uses', () => {
    assert.equal(
      denyCodeMessage('cannot_close', false, false, { changeStatus: true, tick: true, close: 'none', closers: [{ kind: 'role', role: 'project_admin' }] }),
      'Only project admins can close comments. A project admin can change this in Process settings.',
    );
    assert.equal(
      denyCodeMessage('cannot_close', false, false, { changeStatus: true, tick: true, close: 'own', closers: [] }),
      'You can only close comments you raised. A project admin can change this in Process settings.',
    );
  });
});

describe('pinned rows during live refresh and bulk actions', () => {
  it('keeps a row being edited visible and in place even when it no longer matches the filter', () => {
    const entries = [
      makeEntry({ markupId: 'm-1', statusId: 'open' }),
      makeEntry({ markupId: 'm-2', statusId: 'closed' }),
      makeEntry({ markupId: 'm-3', statusId: 'open' }),
    ];
    const filter = { ...EMPTY_REGISTER_FILTER, statusId: '__open__' };
    const pinned = new Set(['m-2']);
    const visible = filterRegisterEntriesWithPinned(entries, filter, STATUSES, pinned, ['m-1', 'm-2', 'm-3']);
    assert.deepEqual(
      visible.map((e) => e.markupId),
      ['m-1', 'm-2', 'm-3'],
    );
  });

  it('runs bulk status updates and reports changed, unchanged, and per-item failures with reasons', async () => {
    const submitted: Operation[][] = [];
    const entries = [
      makeEntry({ markupId: 'm-1', issueId: 'iss-1', issueNumber: 1, statusId: 'open' }),
      makeEntry({ markupId: 'm-2', issueId: 'iss-2', issueNumber: 2, statusId: 'closed' }),
      makeEntry({
        markupId: 'm-3',
        issueId: 'iss-3',
        issueNumber: 3,
        statusId: 'open',
        permissions: {
          editMarkup: false,
          changeStatus: true,
          allowedStatuses: ['open', 'answered'],
          closeReason: 'cannot_close',
          tick: true,
          reply: true,
        },
      }),
    ];
    const summary = await runBulkRegisterAction({
      ctx: CTX,
      entries,
      action: { kind: 'status', statusId: 'closed' },
      offline: false,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { ops: Operation[] };
        submitted.push(body.ops);
        return new Response(JSON.stringify({ ok: true, streamId: 'proj-1', results: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(submitted.length, 1);
    assert.equal(summary.changed, 1);
    assert.equal(summary.unchanged, 1);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0]!.markupId, 'm-3');
    assert.match(summary.failed[0]!.reason, /close/i);
  });

  it('filters and patches 2,000 register rows quickly', () => {
    const entries: ProjectRegisterEntry[] = Array.from({ length: 2000 }, (_, i) =>
      makeEntry({
        markupId: `m-${i}`,
        issueId: `iss-${i}`,
        issueNumber: i + 1,
        statusId: i % 3 === 0 ? 'closed' : 'open',
        subject: `Subject ${i}`,
        comment: `Detailed structural comment number ${i} regarding beam connection and plate thickness.`,
      }),
    );
    const reg: ProjectRegisterData = {
      project: { id: 'proj-1', name: 'Tower', number: 'T-1', description: null },
      statuses: STATUSES,
      documents: [],
      entries,
      generatedAt: '2026-01-01T00:00:00.000Z',
    };
    const pinned = new Set(['m-500']);
    const t0 = performance.now();
    const filtered = filterRegisterEntriesWithPinned(
      reg.entries,
      { ...EMPTY_REGISTER_FILTER, statusId: '__open__', search: 'connection' },
      STATUSES,
      pinned,
    );
    const t1 = performance.now();
    const patched = applyConfirmedEditToRegister(reg, 'm-500', { kind: 'comment', value: 'Updated' });
    const t2 = performance.now();
    assert.ok(filtered.length > 1000);
    assert.equal(patched.entries[500]!.comment, 'Updated');
    assert.ok(t1 - t0 < 250, `Expected 2,000-row filter < 250ms, got ${(t1 - t0).toFixed(1)}ms`);
    assert.ok(t2 - t1 < 50, `Expected 2,000-row patch < 50ms, got ${(t2 - t1).toFixed(1)}ms`);
  });
});

describe('review fixes: snapshot conflicts, open-doc op tracking, idempotent retry, grouped markups, older server', () => {
  it('Point 1: uses edit-start baseEntry version rather than refreshed entry version', async () => {
    const sent: Operation[] = [];
    const startEntry = makeEntry({ comment: 'Original', versions: { comment: 2, text: 0, subject: 1, checked: 0 } });
    // Simulate a live refresh that bumped comment to version 3 while the user was typing.
    const refreshedEntry = makeEntry({ comment: 'Remote edit', versions: { comment: 3, text: 0, subject: 1, checked: 0 } });
    await executeRegisterEdit({
      ctx: CTX,
      entry: refreshedEntry,
      baseEntry: startEntry,
      action: { kind: 'comment', value: 'My edit' },
      offline: false,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { ops: Operation[] };
        sent.push(...body.ops);
        return new Response(JSON.stringify({ ok: false, error: 'conflict', rejection: { code: 'conflict', conflicts: [] } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      },
    } as Parameters<typeof executeRegisterEdit>[0] & { baseEntry?: ProjectRegisterEntry });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.basedOn, { comment: 2 });
  });

  it('Point 2: detects conflict against open ReviewDocument when open tab already holds newer text', async () => {
    let updateCalled = false;
    const baseEntry = makeEntry({ comment: 'Original' });
    const fakeDoc = {
      closing: false,
      sessionEnded: false,
      readOnly: false,
      problem: null,
      editCount: 0,
      pendingOpIds: () => [],
      get: (id: string) => (id === 'm-1' ? { id: 'm-1', comment: 'Someone else changed this in tab', status: 'open' } : undefined),
      isTicked: () => false,
      update: () => {
        updateCalled = true;
      },
      sync: {
        connection: 'connected',
        pendingCount: 0,
        inbox: [],
        subscribe: () => () => {},
      },
    } as unknown as ReviewDocument;

    const res = await executeRegisterEdit({
      ctx: CTX,
      entry: baseEntry,
      action: { kind: 'comment', value: 'My register edit' },
      offline: false,
      fetchImpl: async () => new Response('{}', { status: 200 }),
      openDocument: fakeDoc,
    });
    assert.equal(updateCalled, false);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.kind, 'conflict');
  });

  it('Point 3 & 4: tracks only this edit’s own opIds in open ReviewDocument and ignores unrelated pending/inbox ops', async () => {
    let editCount = 0;
    let pending: string[] = ['unrelated-op-1'];
    const inbox: { id: string; ops: { opId: string }[]; reason: { code: string } }[] = [];
    const listeners = new Set<() => void>();
    const fakeDoc = {
      closing: false,
      sessionEnded: false,
      readOnly: false,
      problem: null,
      get editCount() {
        return editCount;
      },
      pendingOpIds: () => pending,
      get: (id: string) => (id === 'm-1' ? { id: 'm-1', comment: 'Check beam depth', status: 'open' } : undefined),
      isTicked: () => false,
      update: () => {
        editCount += 1;
        pending = [...pending, 'my-op-1'];
        // Unrelated inbox rejection arrives, while my-op-1 confirms and unrelated-op-1 stays pending!
        setTimeout(() => {
          inbox.push({ id: 'unrelated-inbox', ops: [{ opId: 'unrelated-op-1' }], reason: { code: 'forbidden' } });
          pending = ['unrelated-op-1'];
          for (const l of listeners) l();
        }, 5);
      },
      sync: {
        connection: 'connected',
        get pendingCount() {
          return pending.length;
        },
        get inbox() {
          return inbox;
        },
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    } as unknown as ReviewDocument;

    const res = await executeRegisterEdit({
      ctx: CTX,
      entry: makeEntry(),
      action: { kind: 'comment', value: 'Updated' },
      offline: false,
      fetchImpl: async () => new Response('{}', { status: 200 }),
      openDocument: fakeDoc,
    });
    assert.deepEqual(res, { ok: true });
  });

  it('Point 3 (HTTP): returns retryOps on lost network answer so retry reuses identical opIds', async () => {
    const sentBatches: Operation[][] = [];
    let attempt = 0;
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { ops: Operation[] };
      sentBatches.push(body.ops);
      attempt += 1;
      if (attempt === 1) throw new TypeError('network lost');
      return new Response(JSON.stringify({ ok: true, streamId: 'proj-1', results: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const first = await executeRegisterEdit({
      ctx: CTX,
      entry: makeEntry({ issueId: null, statusId: 'none' }),
      action: { kind: 'replyAdd', replyId: 'rep-once', text: 'Do not duplicate' },
      offline: false,
      fetchImpl,
    });
    assert.equal(first.ok, false);
    const retryOps = !first.ok ? (first as { retryOps?: { streamId: string; ops: Operation[] } }).retryOps : undefined;
    assert.ok(retryOps && retryOps.ops.length === 2, 'Expected retryOps to be returned on lost network answer');
    const second = await executeRegisterEdit({
      ctx: CTX,
      entry: makeEntry({ issueId: null, statusId: 'none' }),
      action: { kind: 'replyAdd', replyId: 'rep-once', text: 'Do not duplicate' },
      offline: false,
      fetchImpl,
      retryOps,
    } as Parameters<typeof executeRegisterEdit>[0] & { retryOps?: { streamId: string; ops: Operation[] } });
    assert.equal(second.ok, true);
    assert.deepEqual(
      sentBatches[0]!.map((o) => o.opId),
      sentBatches[1]!.map((o) => o.opId),
    );
  });

  it('Point 5: grouped markups share one issue on status/tick/reply and in bulk actions', async () => {
    const g1 = makeEntry({ markupId: 'm-g1', issueId: null, issueNumber: null, statusId: 'none', groupId: 'grp-1' } as Partial<ProjectRegisterEntry>);
    const g2 = makeEntry({ markupId: 'm-g2', issueId: null, issueNumber: null, statusId: 'none', groupId: 'grp-1' } as Partial<ProjectRegisterEntry>);
    const built = buildStatusOps(CTX, g1, 'closed', { newId: makeIds(), now: () => 100 }, [g1, g2] as never);
    assert.equal(built.ops[0]!.type, 'issue.create');
    if (built.ops[0]!.type === 'issue.create') {
      assert.deepEqual(built.ops[0]!.payload.markupIds, ['m-g1', 'm-g2']);
    }

    const submitted: Operation[][] = [];
    const bulk = await runBulkRegisterAction({
      ctx: CTX,
      entries: [g1, g2],
      action: { kind: 'status', statusId: 'closed' },
      offline: false,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { ops: Operation[] };
        submitted.push(body.ops);
        return new Response(JSON.stringify({ ok: true, streamId: 'proj-1', results: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const issueCreates = submitted.flat().filter((o) => o.type === 'issue.create');
    assert.equal(issueCreates.length, 1, 'Bulk action over grouped markups must raise only ONE issue');
    assert.equal(bulk.failed.length, 0);
  });

  it('Point 8: older server without scopeId refuses edits cleanly instead of sending empty scopeId', async () => {
    let called = false;
    const res = await executeRegisterEdit({
      ctx: { ...CTX, scopeId: '' },
      entry: makeEntry({ issueId: null, statusId: 'none', permissions: undefined }),
      action: { kind: 'status', statusId: 'open' },
      offline: false,
      fetchImpl: async () => {
        called = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(called, false);
    assert.equal(res.ok, false);
  });
});

describe('ticking where a tick closes', () => {
  const ctx: RegisterEditContext = { ...CTX, rules: { changeStatus: true, tick: true, close: 'any', tickCloses: true } };
  const transition = (ops: ReturnType<typeof buildTickOps>['ops']) =>
    ops.flatMap((op) => (op.type === 'status.transition' ? [[op.payload.from, op.payload.to, op.payload.revisionSeenId]] : []));

  it('closes an open comment in the same batch, and shows it closed once saved', () => {
    const entry = makeEntry({ statusId: 'answered', checked: false });
    const built = buildTickOps(ctx, entry, true, { newId: makeIds(), now: () => 500 });
    assert.deepEqual(transition(built.ops), [['answered', 'closed', entry.revisionId]]);
    assert.equal(new Set(built.ops.map((op) => op.batchId)).size, 1);

    const register = { entries: [entry], statuses: STATUSES, rules: ctx.rules } as unknown as ProjectRegisterData;
    const next = applyConfirmedEditToRegister(register, entry.markupId, { kind: 'tick', checked: true }, { actorName: 'Ada', now: 900 }).entries[0]!;
    assert.deepEqual([next.checked, next.statusId, next.closedByName, next.closedAt], [true, 'closed', 'Ada', 900]);
  });

  it('leaves a closed comment, an untick and a project without the option alone', () => {
    const closed = makeEntry({ statusId: 'closed', checked: false });
    assert.deepEqual(transition(buildTickOps(ctx, closed, true, { newId: makeIds() }).ops), []);
    assert.deepEqual(transition(buildTickOps(ctx, makeEntry({ statusId: 'closed', checked: true }), false, { newId: makeIds() }).ops), []);
    assert.deepEqual(transition(buildTickOps(CTX, makeEntry({ statusId: 'open' }), true, { newId: makeIds() }).ops), []);
  });
});

describe('a change made through an open document', () => {
  it('says it is queued as soon as the document holds it, before the server has answered', async () => {
    let pending: string[] = [];
    let listener = () => {};
    let edits = 0;
    const doc = {
      readOnly: false,
      sessionEnded: false,
      problem: null,
      get editCount() {
        return edits;
      },
      get: () => ({ subject: 'Sill' }),
      pendingOpIds: () => pending,
      update: () => {
        edits++;
        pending = ['op-1'];
      },
      sync: {
        inbox: [],
        connection: 'connected',
        pendingCount: 1,
        subscribe: (next: () => void) => {
          listener = next;
          return () => {};
        },
      },
    } as unknown as ReviewDocument;
    let queued = false;
    const done = applyViaOpenReviewDocument(doc, { markupId: 'm1', subject: 'Sill' } as ProjectRegisterEntry, { kind: 'subject', value: 'Sill plate' }, 'Ada', [], {
      onQueued: () => {
        queued = true;
      },
    });
    assert.equal(queued, true);
    pending = [];
    listener();
    assert.deepEqual(await done, { ok: true });
  });
});

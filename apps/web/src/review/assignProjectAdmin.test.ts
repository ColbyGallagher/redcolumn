import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServerClient, ServerClientError, type ServerProjectSummary } from '../connect/client.ts';
import {
  assignAdminConfirmText,
  canSubmitAssignAdmin,
  describeAssignAdminError,
  formatCandidateOption,
  shouldRefreshOnAssignAdminError,
} from './assignProjectAdmin.ts';
import { notificationKindLabel } from './notifications.ts';
import {
  askForProjectAdmin,
  canAssignProjectAdmin,
  needsSideNotice,
  projectHasNoAdmin,
  projectNeedsSide,
} from './serverText.ts';

const baseProject: ServerProjectSummary = {
  id: 'proj-1',
  name: 'Harbour Bridge',
  number: 'NB-101',
  description: null,
  role: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('project admin rescue UI helpers', () => {
  it('offers assigning an admin only when the server explicitly says so', () => {
    assert.equal(canAssignProjectAdmin({ ...baseProject, hasActiveAdmin: false, canAssignAdmin: true }), true);
    assert.equal(canAssignProjectAdmin({ ...baseProject, hasActiveAdmin: false, canAssignAdmin: false }), false);
    assert.equal(canAssignProjectAdmin({ ...baseProject, hasActiveAdmin: false }), false);
    assert.equal(canAssignProjectAdmin({ ...baseProject, hasActiveAdmin: true }), false);
    // Older server omits both fields: button never shown and no-admin notice never shown
    assert.equal(canAssignProjectAdmin(baseProject), false);
    assert.equal(projectHasNoAdmin(baseProject), false);
    assert.equal(projectHasNoAdmin({ ...baseProject, hasActiveAdmin: false }), true);
    assert.equal(projectHasNoAdmin({ ...baseProject, hasActiveAdmin: true }), false);
  });

  it('tells members whom to ask when a project has no admin', () => {
    assert.equal(
      askForProjectAdmin({ projects: [], sessions: [], serverAdminName: 'Sasha Example' }),
      'This project has no admin. Ask Sasha Example or a server admin to assign one.',
    );
    assert.equal(
      askForProjectAdmin({ projects: [], sessions: [] }),
      'This project has no admin. Ask a server admin to assign one.',
    );
  });

  it('explains that everyone active on the project will be notified and mentions Process on multi-sided projects', () => {
    assert.equal(
      assignAdminConfirmText('Harbour Bridge', null),
      'Choose an active account on this server. Everyone active on Harbour Bridge will be notified when you make them an admin. On a project with more than one side, a new member will still have to be added to a side in Process to see documents and comments.',
    );
    assert.equal(
      assignAdminConfirmText('Harbour Bridge', 'Ben Example'),
      'Everyone active on Harbour Bridge will be notified that you made Ben Example an admin. If they are not on the project yet, they will be added as an admin. On a project with more than one side, they will still have to be added to a side in Process to see documents and comments.',
    );
  });

  it('reports when a member is not on any side yet and locks submit after refusal', () => {
    assert.equal(projectNeedsSide(baseProject), false);
    assert.equal(projectNeedsSide({ ...baseProject, needsSide: false }), false);
    assert.equal(projectNeedsSide({ ...baseProject, needsSide: true }), true);
    assert.equal(
      needsSideNotice({ ...baseProject, role: 'project_admin', needsSide: true }),
      'You are not on a side in this project yet. Open Process and add yourself to a side to see its documents and comments.',
    );
    assert.equal(
      needsSideNotice({ ...baseProject, role: 'reviewer', needsSide: true }),
      'You are not on a side in this project yet. Ask a project Admin to add you to a side in Process so you can see its documents and comments.',
    );

    assert.equal(canSubmitAssignAdmin({ submitting: false, refused: false, selectedUserId: 'u-1' }), true);
    assert.equal(canSubmitAssignAdmin({ submitting: false, refused: false, selectedUserId: '  ' }), false);
    assert.equal(canSubmitAssignAdmin({ submitting: true, refused: false, selectedUserId: 'u-1' }), false);
    assert.equal(canSubmitAssignAdmin({ submitting: false, refused: true, selectedUserId: 'u-1' }), false);
  });

  it('formats candidate options and notification labels including unknown fallback', () => {
    assert.equal(
      formatCandidateOption({ id: 'u1', name: 'Ben Example', email: 'ben@northbridge.example' }),
      'Ben Example (ben@northbridge.example)',
    );
    assert.equal(notificationKindLabel('project_admin_assigned'), 'Project admin');
    assert.equal(notificationKindLabel('unknown_future_kind'), 'Notification');
  });

  it('maps refusal errors to plain language and flags stale-list errors for refresh', () => {
    assert.equal(
      describeAssignAdminError(new ServerClientError(409, 'has_active_admin')),
      'This project already has an active admin.',
    );
    assert.equal(
      describeAssignAdminError(new ServerClientError(403, 'forbidden')),
      'Only server admins can assign an admin to a project that has none.',
    );
    assert.equal(
      describeAssignAdminError(new ServerClientError(409, 'user_inactive')),
      'That account is no longer active. Choose an active account.',
    );
    assert.equal(
      describeAssignAdminError(new ServerClientError(404, 'user_not_found')),
      'That account could not be found.',
    );
    assert.equal(
      describeAssignAdminError(new ServerClientError(404, 'not_found')),
      'This project is no longer available.',
    );
    assert.equal(
      describeAssignAdminError(new ServerClientError(400, 'invalid_request')),
      'Please choose a person to make admin.',
    );
    assert.equal(
      describeAssignAdminError(new ServerClientError(401, 'unauthenticated')),
      'Your session has expired. Please sign in again.',
    );
    assert.equal(
      describeAssignAdminError(new TypeError('network')),
      'Could not reach the server. Check your connection and try again.',
    );

    assert.equal(shouldRefreshOnAssignAdminError(new ServerClientError(409, 'has_active_admin')), true);
    assert.equal(shouldRefreshOnAssignAdminError(new ServerClientError(403, 'forbidden')), true);
    assert.equal(shouldRefreshOnAssignAdminError(new ServerClientError(404, 'not_found')), true);
    assert.equal(shouldRefreshOnAssignAdminError(new ServerClientError(409, 'user_inactive')), false);
    assert.equal(shouldRefreshOnAssignAdminError(new TypeError('network')), false);
  });

  it('calls GET and POST /api/projects/:id/assign-admin through the typed client', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const client = createServerClient(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, assigned: { userId: 'u-2', name: 'Ben Example' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ accounts: [{ id: 'u-2', name: 'Ben Example', email: 'ben@northbridge.example' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const accounts = await client.listAssignAdminCandidates('proj/1');
    assert.deepEqual(accounts, [{ id: 'u-2', name: 'Ben Example', email: 'ben@northbridge.example' }]);

    const assigned = await client.assignProjectAdmin('proj/1', 'u-2');
    assert.deepEqual(assigned, { ok: true, assigned: { userId: 'u-2', name: 'Ben Example' } });

    assert.deepEqual(calls, [
      { url: '/api/projects/proj%2F1/assign-admin', method: 'GET', body: undefined },
      { url: '/api/projects/proj%2F1/assign-admin', method: 'POST', body: JSON.stringify({ userId: 'u-2' }) },
    ]);
  });
});

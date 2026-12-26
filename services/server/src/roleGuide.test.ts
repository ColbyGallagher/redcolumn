/**
 * The help page's table of what each project role may do, held against the server's own checks.
 * A cell says "Yes", "No", or "Only if …" for what a role may not do until the project's Process
 * settings give it: those last two both mean "not by default".
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { DEFAULT_STATUSES, expandRoleAssignment, type ActionKind, type Grant, type ProjectConfig } from '@nb/policy';
import { DEFAULT_CLOSING, policyConfig, statusRules, type ProjectAccess } from './documentAccess.ts';
import { projectConfigFor } from './processSettings.ts';
import { mayCreateProjects } from './projectCreation.ts';
import { canManageProcess } from './processStore.ts';
import { PROJECT_ROLES } from './projects.ts';
import type { ProjectRole } from './schema.ts';
import { REVISION_MANAGER_ROLES } from './scopeRevisions.ts';
import { DOCUMENT_CONTROL_ROLES as SHEET_CONTROL_ROLES } from './sheetMatchRoutes.ts';
import { DOCUMENT_CONTROL_ROLES, UPLOADER_ROLES } from './uploadRoutes.ts';

const page = await readFile(new URL('../../../apps/web/public/help/pages/review-projects.md', import.meta.url), 'utf8');

/** The rows of the table headed "What you can do", by their first cell. */
function roleTable(): Map<string, Record<ProjectRole, string>> {
  const lines = page.split(/\r?\n/);
  const head = lines.findIndex((line) => line.startsWith('| What you can do |'));
  assert.notEqual(head, -1, 'the help page has no table of what each role may do');
  assert.deepEqual(cells(lines[head]!), ['What you can do', 'Admin', 'Reviewer', 'Viewer']);
  const rows = new Map<string, Record<ProjectRole, string>>();
  for (let i = head + 2; lines[i]?.startsWith('|'); i++) {
    const [what, project_admin, reviewer, viewer] = cells(lines[i]!) as [string, string, string, string];
    rows.set(what, { project_admin, reviewer, viewer });
  }
  return rows;
}

function cells(line: string): string[] {
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

const access = (role: ProjectRole): ProjectAccess => ({
  userId: 'u1',
  projectId: 'p1',
  role,
  scopeId: 's1',
  scopeKind: 'review',
  scopeName: 'Review',
  laneId: 'l1',
  laneName: 'Team',
  draftVisibility: 'lane',
  autoRelease: true,
  numberingMode: 'on_create',
  tickClosesIssue: false,
  allowAmendmentWhileOpen: false,
  sessionState: null,
  closing: DEFAULT_CLOSING,
});

/** Every grant a configuration gives the one member `u1`. */
function grantsOf(config: ProjectConfig): Grant[] {
  return [...config.roles!.flatMap(expandRoleAssignment), ...(config.grants ?? [])];
}

/** On a document: what `POST …/streams/:streamId/ops` asks `@nb/policy` with. */
const onDocument = (role: ProjectRole) => grantsOf(policyConfig(access(role), DEFAULT_STATUSES).project);

/** Under the Process settings: what the checking and release routes ask `@nb/policy` with. */
const inProcess = (role: ProjectRole) =>
  grantsOf(
    projectConfigFor('p1', {
      people: [{ userId: 'u1', name: 'A', email: 'a@example.test', role, state: 'active', partyId: null, groupIds: [] }],
      parties: [],
      groups: [],
      statuses: DEFAULT_STATUSES,
    }),
  );

const has = (grants: Grant[], action: ActionKind) => grants.some((g) => g.action === action);

const RULES: Record<string, (role: ProjectRole) => boolean> = {
  'Add markups and comments': (role) => has(onDocument(role), 'comment.create'),
  'Change or delete your own comments': (role) => has(onDocument(role), 'comment.edit') && has(onDocument(role), 'comment.delete'),
  "Change or delete other people's comments": (role) =>
    ['comment.edit', 'comment.delete'].every((action) => onDocument(role).some((g) => g.action === action && g.scope === 'any')),
  'Reply, change a status and tick': (role) =>
    ['response.create', 'status.change', 'issue.tick'].every((action) => has(onDocument(role), action as ActionKind)),
  'Close an issue': (role) => statusRules(access(role)).close !== 'none',
  'Add PDFs and new revisions': (role) => UPLOADER_ROLES.has(role),
  'Issue an edited copy of a revision as a new revision': (role) => DOCUMENT_CONTROL_ROLES.has(role),
  'Confirm which sheets of a new revision match the old ones': (role) => SHEET_CONTROL_ROLES.has(role),
  'Add document revisions to a review session': (role) => REVISION_MANAGER_ROLES.has(role),
  "Approve or return other people's comments in a check": (role) => has(inProcess(role), 'check.review'),
  'Send comments to another side': (role) => has(inProcess(role), 'release'),
  'Change the Process settings': canManageProcess,
  // The server's own setting, which no project role changes: `projectCreation.test.ts` has both values.
  'Create a new project (unless the server keeps that to server admins)': () => mayCreateProjects('everyone', { isAdmin: false }),
};

/** Checked where the request arrives, against a database: `projects.test.ts`, `register.test.ts`. */
const NOT_TIED = ['Read documents, comments, history and the register, and export them', 'Invite people, set roles and remove members'];

describe('the help table of project roles', () => {
  it('has a row for every rule and no row nothing accounts for', () => {
    assert.deepEqual([...roleTable().keys()].sort(), [...Object.keys(RULES), ...NOT_TIED].sort());
  });

  for (const [what, allowed] of Object.entries(RULES)) {
    it(`agrees with the server: ${what}`, () => {
      const row = roleTable().get(what);
      assert.ok(row, `no row "${what}"`);
      for (const role of PROJECT_ROLES) {
        assert.match(row[role], /^(Yes|No|Only if .+)$/, `${role}: ${row[role]}`);
        assert.equal(row[role] === 'Yes', allowed(role), `${role} may${allowed(role) ? '' : ' not'}, the table says "${row[role]}"`);
      }
    });
  }
});

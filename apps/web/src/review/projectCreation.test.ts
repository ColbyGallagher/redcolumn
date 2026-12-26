import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { askForProject, mayCreateProjects } from './serverText.ts';

const list = { projects: [], sessions: [] };

describe('offering to create a project', () => {
  it('follows what the server says with the list', () => {
    assert.equal(mayCreateProjects({ ...list, canCreateProjects: true }), true);
    assert.equal(mayCreateProjects({ ...list, canCreateProjects: false }), false);
  });

  it('takes an older server, which does not say, to mean yes', () => {
    assert.equal(mayCreateProjects(list), true);
  });

  it('offers nothing before the list is known', () => {
    assert.equal(mayCreateProjects(null), false);
  });

  it('names the server admin to ask when the server does', () => {
    assert.equal(
      askForProject({ ...list, canCreateProjects: false, serverAdminName: 'Ada Example' }),
      "Ask a project's Admin to invite you, or ask Ada Example or a server admin to create a project.",
    );
    assert.equal(askForProject({ ...list, canCreateProjects: false }), "Ask a project's Admin to invite you, or ask a server admin to create a project.");
  });
});

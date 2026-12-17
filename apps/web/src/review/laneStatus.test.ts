import assert from 'node:assert/strict';
import test from 'node:test';
import type { StatusDef } from '@nb/ops';
import { canSharePendingStatus, sharedStatusIndicator } from './laneStatus.ts';
import type { WorkflowGateSummary } from './releaseApi.ts';

const STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'actioned', name: 'Actioned', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
];

const STATUS_GATE: WorkflowGateSummary = {
  id: 'gate-status',
  name: 'Release to Client',
  fromLaneId: 'lane-firm',
  toLaneIds: ['lane-client'],
  itemKinds: ['comment', 'response', 'status'],
  requiresCheck: false,
};

const COMMENT_ONLY_GATE: WorkflowGateSummary = {
  id: 'gate-comments',
  name: 'Comments only',
  fromLaneId: 'lane-firm',
  toLaneIds: ['lane-client'],
  itemKinds: ['comment', 'response'],
  requiresCheck: false,
};

test('sharedStatusIndicator formats pill and hint when lane status diverges from shared state', () => {
  const indicator = sharedStatusIndicator(
    {
      statusId: 'actioned',
      sharedStatus: 'open',
      statusDivergesFromShared: true,
      pendingStatusEventId: 'se-1',
    },
    STATUSES,
  );
  assert.deepEqual(indicator, {
    label: 'Shared: Open',
    hint: 'Other sides still see Open until this status change is released.',
    sharedLabel: 'Open',
  });
});

test('sharedStatusIndicator returns null when synced, unreleased draft, or S1 single-lane', () => {
  // Synced across wall
  assert.equal(
    sharedStatusIndicator(
      {
        statusId: 'actioned',
        sharedStatus: 'actioned',
        statusDivergesFromShared: false,
        pendingStatusEventId: null,
      },
      STATUSES,
    ),
    null,
  );

  // Unreleased draft
  assert.equal(
    sharedStatusIndicator(
      {
        statusId: 'open',
        sharedStatus: null,
        statusDivergesFromShared: false,
        pendingStatusEventId: null,
      },
      STATUSES,
    ),
    null,
  );

  // S1 single-lane (optional fields omitted)
  assert.equal(sharedStatusIndicator({ statusId: 'open' }, STATUSES), null);
});

test('sharedStatusIndicator falls back to raw status id when status definition is unknown', () => {
  const indicator = sharedStatusIndicator(
    {
      statusId: 'actioned',
      sharedStatus: 'custom_review',
      statusDivergesFromShared: true,
      pendingStatusEventId: 'se-2',
    },
    STATUSES,
  );
  assert.equal(indicator?.label, 'Shared: custom_review');
  assert.equal(indicator?.sharedLabel, 'custom_review');
});

test('canSharePendingStatus requires online, diverged pending event, and a status gate', () => {
  const diverged = { statusDivergesFromShared: true, pendingStatusEventId: 'se-1' };

  assert.equal(canSharePendingStatus(diverged, [STATUS_GATE], false), true);
  assert.equal(canSharePendingStatus(diverged, [STATUS_GATE], true), false);
  assert.equal(canSharePendingStatus(diverged, [COMMENT_ONLY_GATE], false), false);
  assert.equal(canSharePendingStatus(diverged, [], false), false);
  assert.equal(
    canSharePendingStatus({ statusDivergesFromShared: false, pendingStatusEventId: 'se-1' }, [STATUS_GATE], false),
    false,
  );
  assert.equal(
    canSharePendingStatus({ statusDivergesFromShared: true, pendingStatusEventId: null }, [STATUS_GATE], false),
    false,
  );
});

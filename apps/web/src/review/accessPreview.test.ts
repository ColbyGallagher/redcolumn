import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatDraftVisibilityWidened,
  formatGainSummary,
  formatLaneJoinNotice,
  formatLossSummary,
  needsAccessConfirmation,
  type AccessChangePreview,
} from './accessPreview.ts';

describe('accessPreview web helpers', () => {
  it('gates confirmation strictly on hasAccessChanges', () => {
    const noChange: AccessChangePreview = {
      hasAccessChanges: false,
      gains: [],
      losses: [],
      confirmationToken: 'abc',
    };
    assert.equal(needsAccessConfirmation(noChange), false);

    const withGain: AccessChangePreview = {
      hasAccessChanges: true,
      gains: [
        {
          userId: 'u1',
          displayName: 'Rey Reviewer',
          laneId: 'lane-a',
          laneName: 'Design Team',
          reason: 'added_to_lane',
          existingSharedItemCount: 2,
        },
      ],
      losses: [],
      confirmationToken: 'def',
    };
    assert.equal(needsAccessConfirmation(withGain), true);
  });

  it('names no side or firm to a project that is shown no sides', () => {
    const gain = { userId: 'u1', displayName: 'Rey Reviewer', laneId: 'lane-a', laneName: 'Team' } as const;
    assert.equal(formatGainSummary({ ...gain, reason: 'added_to_lane', existingSharedItemCount: 0 }, false), 'Rey Reviewer joins the project');
    assert.equal(
      formatGainSummary({ ...gain, reason: 'added_to_lane', existingSharedItemCount: 2 }, false),
      'Rey Reviewer joins the project (2 existing shared items become visible)',
    );
    assert.equal(formatGainSummary({ ...gain, reason: 'party_visibility_widened', existingSharedItemCount: 0 }, false), 'Rey Reviewer sees more comments');
    assert.equal(
      formatGainSummary({ ...gain, reason: 'party_visibility_widened', existingSharedItemCount: 1 }, false),
      'Rey Reviewer sees more comments (1 existing shared item becomes visible)',
    );
    assert.equal(formatLossSummary({ ...gain, reason: 'removed_from_lane' }, false), 'Rey Reviewer loses access to the project');
    assert.equal(formatLossSummary({ ...gain, reason: 'party_visibility_narrowed' }, false), 'Rey Reviewer sees fewer comments');
  });

  it('formats gain summaries for lane additions, party widening, and role upgrades', () => {
    assert.equal(
      formatGainSummary({
        userId: 'u1',
        displayName: 'Rey Reviewer',
        laneId: 'lane-a',
        laneName: 'Design Team',
        reason: 'added_to_lane',
        existingSharedItemCount: 0,
      }),
      'Rey Reviewer joins Design Team',
    );

    assert.equal(
      formatGainSummary({
        userId: 'u1',
        displayName: 'Rey Reviewer',
        laneId: 'lane-a',
        laneName: 'Design Team',
        reason: 'added_to_lane',
        existingSharedItemCount: 1,
      }),
      'Rey Reviewer joins Design Team (1 existing shared item becomes visible)',
    );

    assert.equal(
      formatGainSummary({
        userId: 'u1',
        displayName: 'Rey Reviewer',
        laneId: 'lane-a',
        laneName: 'Design Team',
        reason: 'added_to_lane',
        existingSharedItemCount: 3,
      }),
      'Rey Reviewer joins Design Team (3 existing shared items become visible)',
    );

    assert.equal(
      formatGainSummary({
        partyId: 'p1',
        displayName: 'Northbridge Firm',
        laneId: 'lane-a',
        laneName: 'Design Team',
        reason: 'party_visibility_widened',
        existingSharedItemCount: 2,
      }),
      'Northbridge Firm sees more firms on Design Team (2 existing shared items become visible)',
    );

    assert.equal(
      formatGainSummary({
        userId: 'u2',
        displayName: 'Vic Viewer',
        laneId: 'role:reviewer',
        laneName: 'Reviewer capabilities',
        reason: 'role_upgraded',
        existingSharedItemCount: 0,
      }),
      'Vic Viewer gains Reviewer capabilities',
    );
  });

  it('formats loss summaries for lane removals, party narrowing, and role downgrades', () => {
    assert.equal(
      formatLossSummary({
        userId: 'u1',
        displayName: 'Rey Reviewer',
        laneId: 'lane-a',
        laneName: 'Design Team',
        reason: 'removed_from_lane',
      }),
      'Rey Reviewer loses access to Design Team',
    );

    assert.equal(
      formatLossSummary({
        partyId: 'p1',
        displayName: 'Northbridge Firm',
        laneId: 'lane-a',
        laneName: 'Design Team',
        reason: 'party_visibility_narrowed',
      }),
      'Northbridge Firm sees fewer firms on Design Team',
    );

    assert.equal(
      formatLossSummary({
        userId: 'u2',
        displayName: 'Ada Admin',
        laneId: 'role:project_admin',
        laneName: 'Admin capabilities',
        reason: 'role_downgraded',
      }),
      'Ada Admin loses Admin capabilities',
    );
  });

  it('formats draft visibility widening and lane join notices', () => {
    assert.equal(
      formatDraftVisibilityWidened('Design Team'),
      'New drafts on Design Team will be shared with the whole side by default',
    );
    assert.equal(
      formatLaneJoinNotice({ displayName: 'Rey Reviewer', laneName: 'Design Team' }),
      'Rey Reviewer joined your side (Design Team)',
    );
  });
});

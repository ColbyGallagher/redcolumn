import { msg } from '@nb/i18n';
import type { ExportPreviewCounts, ExportPreviewSampleIssue } from './registerApi.ts';

export type AudienceExportFormat = 'xlsx' | 'pdf' | 'annotatedPdf';

/** Returns true when the project has more than one side so exports should offer an audience preview. */
export function shouldPromptForAudience(lanes: readonly { id: string; name: string }[] | null | undefined): boolean {
  return Boolean(lanes && lanes.length > 1);
}

/** Localized label for the export format shown in the audience export dialog. */
export function exportFormatLabel(format: AudienceExportFormat): string {
  switch (format) {
    case 'xlsx':
      return msg('Excel register (.xlsx)');
    case 'pdf':
      return msg('PDF register (.pdf)');
    case 'annotatedPdf':
      return msg('Annotated PDF (.pdf)');
  }
}

/** True when any caller-visible item, reply, or status change will be withheld for the chosen audience. */
export function hasWithheldItems(excluded: ExportPreviewCounts): boolean {
  return excluded.issues > 0 || excluded.markups > 0 || excluded.replies > 0 || excluded.statusEvents > 0;
}

/** Localized summary of what will be included in the export. */
export function formatIncludedSummary(included: ExportPreviewCounts): string {
  return msg(
    '{issues, plural, one {# issue} other {# issues}}, {markups, plural, one {# markup} other {# markups}}, {replies, plural, one {# reply} other {# replies}}, {statusEvents, plural, one {# status change} other {# status changes}}',
    {
      issues: included.issues,
      markups: included.markups,
      replies: included.replies,
      statusEvents: included.statusEvents,
    },
  );
}

/** Localized summary of what will be withheld from the caller's view for the chosen audience. */
export function formatExcludedSummary(excluded: ExportPreviewCounts): string {
  if (!hasWithheldItems(excluded)) {
    return msg('Nothing from your view is withheld.');
  }
  return msg(
    '{issues, plural, one {# issue} other {# issues}}, {markups, plural, one {# markup} other {# markups}}, {replies, plural, one {# reply} other {# replies}}, {statusEvents, plural, one {# status change} other {# status changes}} withheld',
    {
      issues: excluded.issues,
      markups: excluded.markups,
      replies: excluded.replies,
      statusEvents: excluded.statusEvents,
    },
  );
}

/** Says how many open comments an export of one revision leaves out, or null when none. */
export function formatUnconfirmedNotice(count: number): string | null {
  if (!count) return null;
  return msg(
    '{count, plural, one {# open comment not confirmed on this revision is not included.} other {# open comments not confirmed on this revision are not included.}}',
    { count },
  );
}

/** Display identifier for a sample issue in the export preview table. */
export function sampleIssueLabel(issue: Pick<ExportPreviewSampleIssue, 'issueNumber' | 'tempLabel' | 'issueId'>): string {
  if (issue.issueNumber !== null) return `#${issue.issueNumber}`;
  if (issue.tempLabel) return issue.tempLabel;
  return issue.issueId;
}

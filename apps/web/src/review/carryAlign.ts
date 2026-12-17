import { alignPages, suggestPlacement, type CommentGeometry, type PageAlignInput, type PlacementSuggestion } from '@nb/align';
import { MIN_SUGGESTION_CONFIDENCE } from './carry.ts';

/** Lines two pages up once, then says where each comment on the old one falls on the new one, if anywhere. */
export function alignComments(pages: PageAlignInput, comments: readonly CommentGeometry[]): PlacementSuggestion[] {
  const alignment = alignPages(pages, { retainEvidence: true });
  return comments.map((geometry) => suggestPlacement(alignment, geometry, { minConfidence: MIN_SUGGESTION_CONFIDENCE }));
}

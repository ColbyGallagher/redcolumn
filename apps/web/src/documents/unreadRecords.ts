import { msg } from '@nb/i18n';
import type { UnreadRecord } from '@nb/markup';

/** The records the file holds that could not be read, named for a person. */
export function unreadRecordsText(unread: readonly UnreadRecord[]): string {
  return unread
    .map((k) => (k === 'assemblies' ? msg('assemblies') : k === 'estimating' ? msg('catalogue items, product lists and takeoff templates') : k === 'portals' ? msg('portals') : msg('AI review proposals')))
    .join(', ');
}

/** The same in English, for what goes to an AI assistant (its reply is not translated). */
export function unreadRecordsEnglish(unread: readonly UnreadRecord[]): string {
  const names: Record<UnreadRecord, string> = {
    assemblies: 'assemblies',
    estimating: 'catalogue items, product lists and takeoff templates',
    portals: 'portals',
    aiReview: 'AI review proposals',
  };
  return unread.map((k) => names[k]).join(', ');
}

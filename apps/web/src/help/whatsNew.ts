import { CHANGELOG } from './changelog';

export interface WhatsNewSection {
  title: string;
  items: string[];
}

/** One release. Version and date are required, so every entry shown in the dialog carries both. */
export interface WhatsNewRelease {
  /** Version number, e.g. '1.0.0'. */
  version: string;
  /** Release date as YYYY-MM-DD. */
  date: string;
  sections: WhatsNewSection[];
}

/**
 * Help › Learn What's New: the desktop release notes, newest first. They are the start screen's
 * changelog, so a release is written up once, in changelog.ts.
 */
export const WHATS_NEW: WhatsNewRelease[] = CHANGELOG.map((e) => ({ version: e.version, date: e.date, sections: [{ title: '', items: [...e.items] }] }));

/** Formats a release's YYYY-MM-DD date for display, e.g. "3 October 2026". Falls back to the raw string. */
export function formatReleaseDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Where the documentation, discussion and issues live. */
export const PROJECT_URL = 'https://github.com/ColbyGallagher/redcolumn';

/** The public website: the home page at /home and the downloads page at /downloads. */
export const SITE_URL = 'https://redcolumn-web.vercel.app';

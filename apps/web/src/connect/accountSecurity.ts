// Plain logic for the Account security panel and the second sign-in step, kept out of the React
// components so it can be tested without a browser.
import { msg } from '@nb/i18n';
import type { AccountSession } from './client.ts';

/** `ABCDEFGHIJKLMNOP` as `ABCD EFGH IJKL MNOP`, which is easier to read out and to type. */
export function groupTotpSecret(secret: string): string {
  return secret.replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ');
}

/** What the person typed, as the server wants it: no spaces in a numeric code. */
export function normalizeMfaCode(input: string, mode: 'authenticator' | 'recovery'): string {
  const trimmed = input.trim();
  return mode === 'authenticator' ? trimmed.replace(/\s+/g, '') : trimmed.toUpperCase();
}

/** A code from an authenticator app is six digits. */
export function isAuthenticatorCode(input: string): boolean {
  return /^\d{6}$/.test(input.replace(/\s+/g, ''));
}

/** The recovery codes as one block of text for the clipboard or a file, a code to a line. */
export function recoveryCodesText(codes: readonly string[]): string {
  return codes.join('\n');
}

const BROWSERS: readonly [RegExp, string][] = [
  [/Edg(?:e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

const SYSTEMS: readonly [RegExp, string][] = [
  [/Windows/, 'Windows'],
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux|X11/, 'Linux'],
];

/** A short description of where a session is: `Firefox on Windows`, or a desktop device's name. */
export function describeSessionDevice(session: Pick<AccountSession, 'kind' | 'userAgent'>): string {
  if (session.kind === 'desktop') {
    return session.userAgent
      ? msg('Desktop app on {device}', { device: session.userAgent })
      : msg('Desktop app');
  }
  const agent = session.userAgent ?? '';
  const browser = BROWSERS.find(([pattern]) => pattern.test(agent))?.[1] ?? null;
  const system = SYSTEMS.find(([pattern]) => pattern.test(agent))?.[1] ?? null;
  if (browser && system) return msg('{browser} on {system}', { browser, system });
  if (browser) return browser;
  if (system) return msg('Browser on {system}', { system });
  return msg('Unknown browser');
}

/** When a session was last used, in the reader's language and time zone. */
export function formatSessionTime(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** The current session first, then the most recently used. */
export function sortSessions(sessions: readonly AccountSession[]): AccountSession[] {
  return [...sessions].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });
}

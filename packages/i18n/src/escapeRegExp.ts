/**
 * The text with every character that is special in a regular expression escaped, so
 * `new RegExp(escapeRegExp(s))` matches exactly `s`. The copy for @nb/i18n and everything that may
 * import it (scripts/check-unsafe.mjs allows a definition only in its HELPERS.regexp files).
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

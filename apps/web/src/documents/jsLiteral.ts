/** Characters JSON leaves as they are that a script reader may not: < > / could close a script element, and U+2028/2029 end a line in older JavaScript. */
const UNSAFE: Record<string, string> = { '<': '\\u003C', '>': '\\u003E', '/': '\\u002F', '\u2028': '\\u2028', '\u2029': '\\u2029' };

/** A value as a JavaScript literal, for scripts this app writes from a form's names and values. */
export function jsLiteral(value: string | number | null): string {
  return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (c) => UNSAFE[c]!);
}

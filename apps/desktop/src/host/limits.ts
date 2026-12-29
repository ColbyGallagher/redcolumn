// What a person's details may be, for the controller and the bridge. The page holds the same rules
// (apps/web/src/hosting/model.ts) so as to say them beside the field, and a test there compares them.

export const LIMITS = { computerName: 64, name: 200, email: 254, passwordMin: 8, passwordMax: 1000 } as const;
/** Control characters, such as a pasted tab or line break. */
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
/** Those and anything else that does not show: refused in the computer's name, which other people read. */
export const HIDDEN_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

export function computerNameOk(value: string): boolean {
  const name = value.trim();
  return name.length > 0 && name.length <= LIMITS.computerName && !HIDDEN_CHARACTERS.test(name);
}

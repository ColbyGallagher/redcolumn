/**
 * The decisions of a field editor that takes typed text through a keystroke script, apart from React:
 * what a key does while an IME composes, how the editor finishes (so composed text is never dropped), and
 * which late replies may still close the editor.
 */
import type { KeystrokeFilter } from './keystrokeFilter.ts';

export interface KeyInfo {
  key: string;
  ctrlKey: boolean;
  /** The key event's `isComposing`. */
  isComposing: boolean;
  /** Browsers report 229 for keys an IME handles. */
  keyCode: number;
}

/** What a key in the editor does: nothing (the IME has it), cancel, keep the value, or is left to the box. */
export type KeyAction = 'ignore' | 'cancel' | 'commit' | 'pass';

/** The IME owns every key while it composes: its own Enter confirms the composition, its Escape drops it. */
export function isImeKey(k: Pick<KeyInfo, 'isComposing' | 'keyCode'>, composing: boolean): boolean {
  return composing || k.isComposing || k.keyCode === 229;
}

export function keyAction(k: KeyInfo, composing: boolean, multiline: boolean): KeyAction {
  if (isImeKey(k, composing)) return 'ignore';
  if (k.key === 'Escape') return 'cancel';
  if (k.key === 'Enter' && !(multiline && !k.ctrlKey)) return 'commit';
  return 'pass';
}

/**
 * Done with typed text. If an IME is still composing, what the box holds now is what was typed: it goes
 * through the filter (as the end of the composition would have) before waiting for every answer, so the
 * composed text is neither lost nor left waiting for a `compositionend` that will not come.
 * Returns the text the script accepted.
 */
export async function settleTyped(filter: KeystrokeFilter, composing: { current: boolean }, boxText: string | undefined): Promise<string> {
  if (composing.current) {
    composing.current = false;
    if (boxText !== undefined) filter.type(boxText);
  }
  return filter.whenSettled();
}

/** What is being edited: one widget of one field in one pane. */
export interface EditTarget {
  pane: string;
  name: string;
  widget: number;
}

/** A late reply from an editor that was replaced by another field's must not close the new one. */
export function closeEdit<T extends EditTarget>(current: T | null, editor: EditTarget): T | null {
  if (current && current.pane === editor.pane && current.name === editor.name && current.widget === editor.widget) return null;
  return current;
}

// What copying markups leaves on the system clipboard, and what Ctrl+V on the page then pastes.

/** Text written to the system clipboard when markups are copied, so pasting knows they are ours. */
export const markupClipText = (count: number) => `redcolumn markups (${count})`;

/** Whether clipboard text is exactly that marker: it is never typed into a text field. */
export const isMarkupClip = (text: string) => /^redcolumn markups \([1-9]\d*\)$/.test(text);

/**
 * What a paste on the page takes, from the system clipboard's contents.
 * - A picture (not paired with our marker) pastes as an image markup.
 * - Our marker, or an empty system clipboard, pastes the app's copied markups.
 * - When the app has copied markups whose marker was refused by the browser (`hasMarkups && !copyReachedSystem`),
 *   older text already on the system clipboard does not block pasting those markups.
 * - Otherwise, non-blank text on the system clipboard is pasted into a new text box markup.
 */
export function pasteSource(
  system: { text: string; hasImage: boolean },
  app: { hasMarkups: boolean; copyReachedSystem: boolean },
): 'image' | 'markups' | 'text' | 'nothing' {
  const ours = isMarkupClip(system.text);
  if (system.hasImage && !ours) return 'image';
  if (!system.text || ours) return 'markups';
  if (app.hasMarkups && !app.copyReachedSystem) return 'markups';
  return system.text.trim() ? 'text' : 'nothing';
}

import { isDestructiveCommand } from '../desktop/assistant';

/**
 * When the chat asks before the assistant acts. The chat's own rule, separate from the MCP server's
 * (which asks before every change an outside AI client makes): anything the person can take back
 * in the app runs at once, shows live, and gets an Undo button on the message. Only what cannot be
 * taken back in memory asks first, inline in the chat: writing or closing files, changing a
 * document's pages, and anything that leaves the app.
 *
 * - `undoable` (default): ask only for what cannot be undone in the app.
 * - `everyChange`: ask before every change, as the MCP server does.
 */
export type ChatConfirmPolicy = 'undoable' | 'everyChange';

/** Tools that change the PDF itself (its pages), not its markups: not undone by the chat's Undo. */
const CHANGES_PAGES = new Set(['stitch_to_page']);

/**
 * Commands that leave the app or write outside it: saving, exporting, printing, sending. They are
 * asked about even when isDestructiveCommand does not list them (exporting is not "destructive").
 */
const LEAVES_APP = /^(file\.(save|saveAs|saveAll|export|print|email|share|upload|publish|close|closeAll|revert|batch)|document\.(sign|certify|flatten|reduceSize|repair|ocr|stamp|split|extract|combine))/i;

/** True for a menu command the chat asks about first; viewing and tool commands are not. */
export function commandNeedsConfirm(id: string): boolean {
  // Edit › Delete and Cut act on markups, which Undo brings back.
  return (isDestructiveCommand(id) && !id.startsWith('edit.')) || LEAVES_APP.test(id);
}

/**
 * True when the chat should ask the person before running `method`. `readOnly` is the tool's MCP
 * hint: a tool that only reads (or only moves the view) never asks.
 */
export function chatNeedsConfirm(method: string, args: Record<string, unknown>, readOnly: boolean, policy: ChatConfirmPolicy = 'undoable'): boolean {
  if (readOnly) return false;
  if (policy === 'everyChange') return true;
  if (method === 'run_command') return typeof args.id === 'string' ? commandNeedsConfirm(args.id) : true;
  if (method === 'tool_call') return typeof args.name !== 'string' || chatNeedsConfirm(args.name, (args.arguments as Record<string, unknown>) ?? {}, false, policy);
  return CHANGES_PAGES.has(method);
}

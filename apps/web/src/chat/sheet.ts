import { findEquations, parseCell, type CellDef, type EquationSpan } from './equations';

/**
 * The conversation's equations as one live sheet: every equation in every message is a cell, named
 * cells can be used by later ones (`total = ...`, then `=total * 0.08`), and a cell the person
 * edited keeps their version. Cell ids are the message's place and the equation's order in it.
 */

/** A person's message: each line that starts with "=", or reads `name = ...` with an operator or a call. */
export function userEquations(text: string): EquationSpan[] {
  const out: EquationSpan[] = [];
  let at = 0;
  for (const line of text.split('\n')) {
    const start = at;
    at += line.length + 1;
    const source = line.trim();
    const named = /^[A-Za-z_]\w*\s*=(?!=)(.*)$/.exec(source);
    if (!(source.startsWith('=') && source.length > 1) && !(named && /[+\-*/^%(]/.test(named[1]!))) continue;
    if (parseCell(source).error === 'syntax') continue;
    const lead = line.length - line.trimStart().length;
    out.push({ start: start + lead, end: start + lead + source.length, source, block: true });
  }
  return out;
}

export interface SheetMessage {
  role: 'user' | 'assistant';
  text: string;
}

/** The id of the `n`th equation of message `row`. */
export const cellId = (row: number, n: number) => `${row}:${n}`;

/** Every message's equations, as cells in order, with the person's edits in place of the originals. */
export function sheetCells(messages: readonly SheetMessage[], edits: ReadonlyMap<string, string>): { cells: CellDef[]; spans: Map<number, EquationSpan[]> } {
  const cells: CellDef[] = [];
  const spans = new Map<number, EquationSpan[]>();
  messages.forEach((m, row) => {
    const found = m.role === 'user' ? userEquations(m.text) : findEquations(m.text);
    if (!found.length) return;
    spans.set(row, found);
    found.forEach((s, n) => cells.push({ id: cellId(row, n), source: edits.get(cellId(row, n)) ?? s.source }));
  });
  return { cells, spans };
}

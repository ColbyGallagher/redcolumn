import { escapeRegExp } from '@nb/i18n';
import { isTextType, type Markup, type ToolSequence } from '@nb/markup';

/**
 * A Tool Library tool's sequence (FW-1, FW-2, …): which text it numbers and the next number. The
 * number is read back from the document's own markups, so the PDF needs nothing of ours, and
 * undoing a placement frees its number.
 */

/** The text tools a sequence can number (flow shapes hold text too, but are not numbered). */
const NUMBERED_TYPES = new Set(['text', 'typewriter', 'callout', 'flagLabel']);
const canHold = (m: Pick<Markup, 'type'>) => NUMBERED_TYPES.has(m.type) && isTextType(m.type);

/** Whether a tool can be numbered: a text, typewriter, callout or flag tool, or a group holding one. */
export function canNumber(tool: { type: Markup['type']; markups?: readonly Pick<Markup, 'type'>[] }): boolean {
  return NUMBERED_TYPES.has(tool.type) || !!tool.markups?.some(canHold);
}

/** Number `n` as the sequence writes it: FW-007. */
export function formatNumber(sequence: ToolSequence, n: number): string {
  return `${sequence.prefix ?? ''}${String(n).padStart(sequence.digits ?? 0, '0')}${sequence.suffix ?? ''}`;
}

const pattern = (s: ToolSequence) => new RegExp(`^${escapeRegExp(s.prefix ?? '')}(\\d+)${escapeRegExp(s.suffix ?? '')}$`);

const shape = (ms: readonly Markup[]) => ms.map((m) => `${m.type}:${m.subject ?? ''}`).sort().join('|');

/**
 * The markups whose numbers the next one goes on from. A prefix or suffix says which text belongs
 * to the run. A bare number could be anything, so only markups like the tool's count: the same
 * types and subject, alone or grouped.
 */
function inRun(template: readonly Markup[], sequence: ToolSequence, all: readonly Markup[]): readonly Markup[] {
  if (sequence.prefix || sequence.suffix) return all;
  const groups = new Map<string, Markup[]>();
  for (const m of all) {
    const key = m.groupId ?? m.id;
    const group = groups.get(key);
    if (group) group.push(m);
    else groups.set(key, [m]);
  }
  const want = shape(template);
  return [...groups.values()].filter((g) => shape(g) === want).flat();
}

/** One increment past the highest number in `markups`, or the sequence's start when there is none. */
export function nextNumber(sequence: ToolSequence, markups: readonly Pick<Markup, 'type' | 'text'>[]): number {
  const re = pattern(sequence);
  let last: number | null = null;
  for (const m of markups) {
    const found = canHold(m) ? re.exec(m.text?.trim() ?? '') : null;
    if (found) last = Math.max(last ?? -Infinity, Number(found[1]));
  }
  return last === null ? sequence.start : last + sequence.increment;
}

/**
 * `template` with the next number in the document `all`. The number goes into the text that holds
 * one already (or nothing yet); other text keeps its words. A tool with a single text and no such
 * place numbers that text.
 */
export function numberTemplate(template: readonly Markup[], sequence: ToolSequence, all: readonly Markup[]): Markup[] {
  const re = pattern(sequence);
  const texts = template.filter(canHold);
  let targets = texts.filter((m) => {
    const text = m.text?.trim() ?? '';
    return /^\d*$/.test(text) || re.test(text);
  });
  if (!targets.length && texts.length === 1 && (template.length === 1 || sequence.prefix || sequence.suffix)) targets = texts;
  if (!targets.length) return [...template];
  const text = formatNumber(sequence, nextNumber(sequence, inRun(template, sequence, all)));
  // Formatting runs are positions in the old words.
  return template.map((m) => (targets.includes(m) ? { ...m, text, spans: undefined } : m));
}

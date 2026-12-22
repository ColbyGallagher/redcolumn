import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MarkupStyle } from '@nb/markup';
import { countsFromHits, countToolFor, type CountTool } from './countFromHits.ts';

const style = { stroke: '#f00' } as MarkupStyle;
const outletStyle = { stroke: '#0a0' } as MarkupStyle;
const outlet: CountTool = { id: 'outlet', name: 'Duplex outlet', style: outletStyle, subject: 'Duplex outlet' };
const base = { status: 'none' as const, author: 'me', createdAt: 1, modifiedAt: 1 };
const hits = [{ pageIndex: 0, point: [1, 2] as [number, number] }];

test('Symbol Search counts are made as the armed Tool Library count, with its subject and look', () => {
  const tool = countToolFor({ tool: 'count', preset: { id: 'outlet', subject: 'Duplex outlet', style: outletStyle } }, [outlet], style);
  const [made] = countsFromHits(hits, { base, style, subject: 'Symbol Search', tool });
  assert.equal(made!.subject, 'Duplex outlet');
  assert.equal(made!.style.stroke, '#0a0');
});

test('a count preset not in the Tool Library, or the Count tool\'s default subject, names the counts too', () => {
  assert.equal(countToolFor({ tool: 'count', preset: { subject: 'Floor box' } }, [], style)!.subject, 'Floor box');
  assert.equal(countToolFor({ tool: 'count', preset: null }, [], style, 'Smoke detector')!.subject, 'Smoke detector');
});

test('with no count tool armed Symbol Search keeps its own subject', () => {
  assert.equal(countToolFor(null, [outlet], style), null);
  assert.equal(countToolFor({ tool: 'rect', preset: null }, [outlet], style), null);
  assert.equal(countToolFor({ tool: 'count', preset: null }, [outlet], style), null);
  const [made] = countsFromHits(hits, { base, style, subject: 'Symbol Search', tool: null });
  assert.equal(made!.subject, 'Symbol Search');
});

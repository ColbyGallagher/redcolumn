import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { StampDef } from '@nb/markup';
import { withPicture } from './pictureStampDraft.ts';

const draft: StampDef = { id: 'a', name: 'Checked', lines: ['CHECKED', '', 'By {User}'], color: '#1d4ed8', frame: 'rounded' };
const picture = { image: 'data:image/png;base64,AAAA', aspect: 2 };
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('a text stamp given a picture keeps its wording as texts over it', () => {
  const made = withPicture(draft, picture);
  assert.equal(made.frame, 'none');
  assert.deepEqual([made.art!.image, made.art!.aspect], [picture.image, 2]);
  assert.deepEqual(made.lines, ['CHECKED', 'By {User}']);
  const [head, second] = made.art!.texts;
  assert.deepEqual([head!.text, head!.bold, head!.color], ['CHECKED', true, '#1d4ed8']);
  // Rows of 1.955 and 1.2 units: the size is capped at a fifth of the height, and the block is centred.
  near(second!.size, 0.2);
  near(head!.size, 0.34);
  near(head!.y, (1 - 3.155 * 0.2) / 2);
  near(second!.y, head!.y + head!.h);
  near(second!.y + second!.h, 1 - head!.y);
});

test('fields the wording does not name get a text, so a picture stamp still shows them', () => {
  const made = withPicture(
    {
      ...draft,
      lines: ['CHECKED', 'Status: {status}'],
      fields: [
        { id: '1', label: 'Status', kind: 'text' },
        { id: '2', label: 'Checked by', kind: 'text' },
        { id: '3', label: 'Action', kind: 'choice', options: [{ label: 'Approved' }] },
      ],
    },
    picture,
  );
  assert.deepEqual(made.lines, ['CHECKED', 'Status: {status}', 'Checked by: {Checked by}', '{Action}']);
  assert.ok(made.art!.texts.every((t) => t.y >= 0 && t.y + t.h <= 1));
});

test('a picture stamp only changes picture, and a stamp with no wording is listed by its name', () => {
  const made = withPicture(draft, picture);
  const swapped = withPicture(made, { image: 'data:image/png;base64,BBBB', aspect: 1 });
  assert.deepEqual(swapped.art!.texts, made.art!.texts);
  assert.equal(swapped.art!.aspect, 1);
  assert.deepEqual(withPicture({ ...draft, lines: [''] }, picture).lines, ['Checked']);
});

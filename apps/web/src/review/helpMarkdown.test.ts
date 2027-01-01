import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { extractHelpToc, helpSlug, parseHelpInline, parseHelpMarkdown } from './helpMarkdown.ts';

describe('helpMarkdown', () => {
  it('computes heading slugs identical to public/help/help.js', () => {
    assert.equal(helpSlug('How a comment moves from raised to closed'), 'how-a-comment-moves-from-raised-to-closed');
    assert.equal(helpSlug('What each role may do'), 'what-each-role-may-do');
    assert.equal(helpSlug('Review projects (redcolumn server)'), 'review-projects-redcolumn-server');
  });

  it('leaves no tag and no angle bracket in a slug', () => {
    assert.equal(helpSlug('The <b>bold</b> one'), 'the-bold-one');
    assert.equal(helpSlug('A <<b>script> here <i'), 'a-script-here-i');
  });

  it('parses headings, callouts, lists, tables, and TOC entries', () => {
    const md = [
      '# Title',
      '',
      '> **Note:** A helpful note.',
      '',
      '## First section',
      '',
      'Paragraph with **bold**, *italic*, `code`, {{File > Save}}, [[Ctrl+S]], and [link](#projects).',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '| Role | Can close |',
      '|---|---|',
      '| Admin | Yes |',
      '',
      '### Sub section',
    ].join('\n');

    const blocks = parseHelpMarkdown(md);
    assert.equal(blocks[0]?.kind, 'heading');
    assert.equal(blocks[1]?.kind, 'callout');
    assert.equal(blocks[2]?.kind, 'heading');
    assert.equal(blocks[3]?.kind, 'paragraph');
    assert.equal(blocks[4]?.kind, 'list');
    assert.equal(blocks[5]?.kind, 'table');

    const toc = extractHelpToc(blocks);
    assert.deepEqual(toc, [
      { id: 'first-section', level: 2, label: 'First section' },
      { id: 'sub-section', level: 3, label: 'Sub section' },
    ]);

    const inline = parseHelpInline('Use **Process**, {{File > Open}}, and [Projects](#projects).');
    assert.ok(inline.some((n) => n.kind === 'strong'));
    assert.ok(inline.some((n) => n.kind === 'menu' && n.parts.join('>') === 'File>Open'));
    assert.ok(inline.some((n) => n.kind === 'link' && n.target === '#projects'));
  });

  it('resolves every historical anchor in review-projects.md', async () => {
    const md = await readFile(new URL('../../public/help/pages/review-projects.md', import.meta.url), 'utf8');
    const blocks = parseHelpMarkdown(md);
    const ids = new Set(blocks.filter((b) => b.kind === 'heading' && b.id).map((b) => (b as { id: string }).id));
    const expectedAnchors = [
      'sign-in',
      'more-than-one-server',
      'join-a-workspace-hosted-on-someone-s-computer',
      'when-the-server-cannot-be-reached',
      'find-your-projects',
      'the-documents-table',
      'add-documents',
      'what-each-role-may-do',
      'server-admins',
      'review-sessions',
      'review-a-document',
      'edit-a-revision-and-issue-it-as-a-new-one',
      'when-the-connection-drops',
      'how-a-comment-moves-from-raised-to-closed',
    ];
    for (const anchor of expectedAnchors) {
      assert.ok(ids.has(anchor), `missing anchor "${anchor}" in review-projects.md`);
    }
  });
});

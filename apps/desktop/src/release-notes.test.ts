import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReleaseNotes } from './release-notes.ts';

test('parses GitHub release body, skipping download boilerplate and PR attribution', () => {
  const body = `
### Which file to download

- **Windows (64-bit):** \`redcolumn-Setup.exe\`
- **macOS (Apple Silicon):** \`redcolumn-arm64.dmg\`

*You can ignore \`latest.yml\`, \`latest-arm64.yml\` and \`.blockmap\` — those are used by the built-in updater.*

redcolumn is free and open source. If it saves you time, you can sponsor its development: https://github.com/sponsors/ColbyGallagher

## What's Changed
* Add hover release notes to Restart to update by @alice in https://github.com/ColbyGallagher/redcolumn/pull/101
* Fix **zoom** jitter on rotated pages by @bob in https://github.com/ColbyGallagher/redcolumn/pull/102

### New Contributors
* @carol made their first contribution in https://github.com/ColbyGallagher/redcolumn/pull/103

**Full Changelog**: https://github.com/ColbyGallagher/redcolumn/compare/v0.2.2...v0.2.3
`;
  assert.deepEqual(parseReleaseNotes(body), [
    {
      title: "What's Changed",
      items: ['Add hover release notes to Restart to update', 'Fix zoom jitter on rotated pages'],
    },
  ]);
});

test('parses multiple sections for Features and Fixes with inline markdown cleaned', () => {
  const body = `
### Features
- [Split View](https://example.com) for comparing sheets
- Support \`Ctrl+Shift+T\` to reopen closed tabs

### Fixes
- Fix *crash* when printing rotated pages
- Fix __line_width__ calculation
`;
  assert.deepEqual(parseReleaseNotes(body), [
    {
      title: 'Features',
      items: ['Split View for comparing sheets', 'Support Ctrl+Shift+T to reopen closed tabs'],
    },
    {
      title: 'Fixes',
      items: ['Fix crash when printing rotated pages', 'Fix line_width calculation'],
    },
  ]);
});

test('parses HTML release notes from electron-updater', () => {
  const html = `
<h3>Which file to download</h3>
<ul><li>Windows: redcolumn-Setup.exe</li></ul>
<h2>Features &amp; Fixes</h2>
<ul>
  <li>Added &quot;Restart to update&quot; hover preview</li>
  <li>Fixed PDF &lt;form&gt; alignment</li>
</ul>
`;
  assert.deepEqual(parseReleaseNotes(html), [
    {
      title: 'Features & Fixes',
      items: ['Added "Restart to update" hover preview', 'Fixed PDF <form> alignment'],
    },
  ]);
  // Double-encoded entities are decoded only once.
  assert.deepEqual(parseReleaseNotes('<ul><li>Literal &amp;lt;tag&amp;gt;</li></ul>'), [{ items: ['Literal &lt;tag&gt;'] }]);
});

test('parses ReleaseNoteInfo array and untitled bullet lists', () => {
  assert.deepEqual(parseReleaseNotes([{ version: '0.2.3', note: '- First fix\n- Second feature' }, { version: '0.2.2', note: null }]), [
    { items: ['First fix', 'Second feature'] },
  ]);
});

test('falls back to plain lines when there are no bullets, and returns empty for blank input', () => {
  assert.deepEqual(parseReleaseNotes('Performance improvements and bug fixes.'), [{ items: ['Performance improvements and bug fixes.'] }]);
  assert.deepEqual(parseReleaseNotes(null), []);
  assert.deepEqual(parseReleaseNotes(undefined), []);
  assert.deepEqual(parseReleaseNotes('   '), []);
});

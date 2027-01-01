import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applyTheme, resolveTheme, THEMES } from './themes';

test('the chosen theme is used', () => {
  assert.equal(resolveTheme('light', true).id, 'light');
  assert.equal(resolveTheme('graphite', false).id, 'graphite');
});

test('"system", and a theme that no longer exists, follow the system', () => {
  assert.equal(resolveTheme('system', true).id, 'graphite');
  assert.equal(resolveTheme('system', false).id, 'light');
  assert.equal(resolveTheme('retired', false).id, 'light');
});

test('there is a dark and a light theme to follow the system with', () => {
  assert.ok(THEMES.some((t) => t.dark));
  assert.ok(THEMES.some((t) => !t.dark));
});

test('applyTheme sets data-theme and the theme-color meta tag', () => {
  let content = '';
  const meta = { setAttribute: (_: string, v: string) => void (content = v) };
  const doc = { documentElement: { dataset: {} as Record<string, string> }, querySelector: () => meta } as unknown as Document;
  const light = resolveTheme('light', true);
  applyTheme(light, doc);
  assert.equal(doc.documentElement.dataset.theme, 'light');
  assert.equal(content, light.color);
});

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('public/theme-init.js knows every theme and its colour', () => {
  const init = read('../../public/theme-init.js');
  for (const t of THEMES) assert.ok(init.includes(`${t.id}: '${t.color}'`), t.id);
});

test('every theme defines every token navy does', () => {
  const css = read('./themes.css');
  const tokens = (id: string) => {
    const out = new Set<string>();
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const selector = m[1] ?? '';
      const applies = selector.includes(`data-theme='${id}'`) || (id === 'navy' && /(^|\s):root,/.test(selector));
      if (applies) for (const d of (m[2] ?? '').matchAll(/(--[a-z0-9-]+):/g)) out.add(d[1] ?? '');
    }
    return out;
  };
  const navy = tokens('navy');
  assert.ok(navy.size > 30);
  for (const t of THEMES) for (const name of navy) assert.ok(tokens(t.id).has(name), `${t.id} lacks ${name}`);
});

/** The tokens a theme ends up with: every block that applies to it, later ones winning. */
function values(id: string): Map<string, string> {
  const css = read('./themes.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const out = new Map<string, string>();
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (!(m[1] ?? '').includes(`data-theme='${id}'`)) continue;
    for (const d of (m[2] ?? '').matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) out.set(d[1] ?? '', (d[2] ?? '').trim());
  }
  return out;
}

/** WCAG 2 contrast of white text on an opaque `#rrggbb` fill. */
function whiteOn(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05);
}

/** The declarations of the rule with exactly this selector. */
function rule(file: string, selector: string): string {
  const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if ((m[1] ?? '').trim().replace(/\s+/g, ' ') === selector) return m[2] ?? '';
  }
  assert.fail(`no rule "${selector}" in ${file}`);
}

test('primary buttons are filled with a green that white text reads on', () => {
  for (const t of THEMES) assert.ok(whiteOn(values(t.id).get('--accent-fill') ?? '') >= 4.5, t.id);
  for (const [file, selector] of [
    ['../styles.css', '.btn.primary, .btn.primary.danger'],
    ['../styles.css', '.modal.rc-share .btn.primary'],
    ['../styles.css', '.update-app-btn'],
  ] as const) {
    assert.match(rule(file, selector), /background: var\(--accent-fill\);/, selector);
  }
  // Brightening the button on hover would lighten the fill behind its text again.
  assert.doesNotMatch(rule('../styles.css', '.update-app-btn:hover:not(:disabled)'), /brightness\(1\./);
});

test('the accent itself, and the light theme, are as they were', () => {
  for (const id of ['navy', 'graphite']) assert.equal(values(id).get('--accent'), '#14a39a');
  assert.equal(values('light').get('--accent'), '#0d847e');
  assert.equal(values('light').get('--accent-fill'), '#0d847e');
});

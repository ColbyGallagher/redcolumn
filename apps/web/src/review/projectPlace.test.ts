import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { forgetStoredSection, kept, keep, rememberedSection, rememberSection, staysOnPage, type Where } from './projectPlace.ts';

function storage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}
const at = (projectId: string, over: Partial<Where> = {}): Where => ({ server: 'https://a.example', userId: 'u1', projectId, ...over });

describe('what a notification opens', () => {
  it('leaves the page only where it is the section on screen or opens over it', () => {
    const to = (kind: string, projectId = 'p1') => ({ kind, projectId });
    assert.equal(staysOnPage('process', to('process'), 'p1', true), true);
    // Text typed in the register is as much at stake as the Process page's.
    assert.equal(staysOnPage('register', to('process'), 'p1', true), false);
    assert.equal(staysOnPage('register', to('members'), 'p1', true), true);
    assert.equal(staysOnPage('register', to('members'), 'p1', false), false);
    assert.equal(staysOnPage('register', to('document'), 'p1', true), false);
    assert.equal(staysOnPage('process', to('process', 'p2'), 'p1', true), false);
  });
});

describe('which section of a project was open', () => {
  it('is kept for each project, person and server, and is Documents until one is chosen', () => {
    const area = storage();
    assert.equal(rememberedSection(at('p1'), area), 'documents');
    rememberSection(at('p1'), 'register', area);
    rememberSection(at('p2'), 'process', area);
    assert.equal(rememberedSection(at('p1'), area), 'register');
    assert.equal(rememberedSection(at('p2'), area), 'process');
    assert.equal(rememberedSection(at('p1', { userId: 'u2' }), area), 'documents');
    assert.equal(rememberedSection(at('p1', { server: 'https://b.example' }), area), 'documents');
  });

  it('survives a restart, unless the tab was closed, and still holds for this run then', () => {
    const area = storage();
    rememberSection(at('p3'), 'register', area);
    assert.equal(area.map.size, 1);
    forgetStoredSection(at('p3'), area);
    assert.equal(area.map.size, 0);
    assert.equal(rememberedSection(at('p3'), area), 'register');

    // After a restart there is only what was stored.
    area.setItem('redcolumn.projectSection:https://a.example:u1:p4', 'process');
    area.setItem('redcolumn.projectSection:https://a.example:u1:p5', 'nonsense');
    assert.equal(rememberedSection(at('p4'), area), 'process');
    assert.equal(rememberedSection(at('p5'), area), 'documents');
  });

  it('brings back every section there is, and Documents for a name it does not know', () => {
    const area = storage();
    for (const [n, section] of ['documents', 'register', 'process', 'help'].entries()) {
      area.setItem(`redcolumn.projectSection:https://a.example:u1:s${n}`, section);
      assert.equal(rememberedSection(at(`s${n}`), area), section);
    }
    area.setItem('redcolumn.projectSection:https://a.example:u1:s9', 'toString');
    assert.equal(rememberedSection(at('s9'), area), 'documents');
  });

  it('does without storage that cannot be used', () => {
    const refused = () => {
      throw new Error('blocked');
    };
    const area = { getItem: refused, setItem: refused, removeItem: refused };
    rememberSection(at('p6'), 'process', area);
    forgetStoredSection(at('p6'), area);
    assert.equal(rememberedSection(at('p6'), area), 'process');
  });

  it('keeps other things for as long as the page is', () => {
    assert.equal(kept('filter:p1'), undefined);
    keep('filter:p1', { search: 'slab' });
    assert.deepEqual(kept('filter:p1'), { search: 'slab' });
  });
});

import { expect, test } from '../support/app.ts';

// 3D content in PDFs: model3d.pdf (packages/model3d/test/make-3d-fixtures.ts) has one 3D annotation
// whose U3D stream holds two boxes, a red slab "Slab" and a blue post "Post"; model3d-prc.pdf holds a
// PRC stream instead (a cube and a turned, doubled copy).

type Session = { models(): { elements: number }[]; tree(): Promise<Tree[]> };
type Tree = { name: string; children: Tree[] };
const names = (nodes: Tree[]): string[] => nodes.flatMap((n) => [n.name, ...names(n.children)]);

test.describe('3D content in a PDF', () => {
  test('Open 3D Content opens the U3D model in a 3D tab, with its parts', async ({ app }) => {
    await app.open('model3d.pdf');
    await app.cmd('document.open3d');
    const view = app.page.locator('.model-view');
    await expect(view).toHaveAttribute('data-state', 'ready', { timeout: 90_000 });
    await expect(app.page.locator('.doc-tab.active')).toContainText('model3d 3D.u3d');
    await expect(view).toHaveAttribute('data-triangles', '24');
    // Everything was drawn: no "not shown" note.
    await expect(view.locator('.model-status')).toBeHidden();
    // Two parts, each an element of the model, by the names the U3D file gives them.
    const { elements, tree } = await view.evaluate(async (el) => {
      const session = (el as unknown as { session: Session }).session;
      return { elements: session.models().map((m) => m.elements), tree: await session.tree() };
    });
    expect(elements).toEqual([2]);
    expect(names(tree)).toEqual(expect.arrayContaining(['Slab', 'Post']));
    // The PDF is still open in its own tab.
    await expect(app.page.locator('.doc-tab', { hasText: 'model3d' })).toHaveCount(2);
  });

  test('Open 3D Content opens a PRC model too: a cube and a turned copy, 24 triangles', async ({ app }) => {
    // model3d-prc.pdf: its 3D annotation holds a PRC file with a red cube and a blue, half-clear copy.
    await app.open('model3d-prc.pdf');
    await app.cmd('document.open3d');
    const view = app.page.locator('.model-view');
    await expect(view).toHaveAttribute('data-state', 'ready', { timeout: 90_000 });
    // Long tab names are shortened on screen; the title holds the whole name.
    await expect(app.page.locator('.doc-tab.active')).toHaveAttribute('title', 'model3d-prc 3D.prc');
    // Two bodies of 12 triangles each, and nothing left out.
    await expect(view).toHaveAttribute('data-triangles', '24');
    await expect(view.locator('.model-status')).toBeHidden();
    const { elements, tree } = await view.evaluate(async (el) => {
      const session = (el as unknown as { session: Session }).session;
      return { elements: session.models().map((m) => m.elements), tree: await session.tree() };
    });
    expect(elements).toEqual([2]);
    expect(names(tree)).toEqual(expect.arrayContaining(['Cube', 'Cube instance']));
  });

  test('a PDF without 3D content says so', async ({ app }) => {
    await app.open('plan.pdf');
    await app.cmd('document.open3d');
    await expect(app.page.getByText('This PDF has no 3D content.')).toBeVisible();
    await expect(app.page.locator('.model-view')).toHaveCount(0);
  });
});

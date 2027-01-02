import { expect, test } from '../support/app.ts';

// Escape answers the question in front, and does nothing to the drawing behind it.
test('Escape on a question’s button closes it and keeps the selection', async ({ app }) => {
  await app.open('plan.pdf');
  await app.tool('rect');
  await app.drag([300, 450], [500, 550]);
  await app.tool('select');
  const edge = await app.at([300, 500]);
  await app.page.mouse.click(edge.x, edge.y, { button: 'right' });
  await app.page.getByRole('menuitem', { name: /^Layer/ }).hover();
  await app.page.getByRole('menuitem', { name: 'New Layer…' }).click();
  const question = app.page.getByRole('dialog', { name: 'New Markup Layer' });
  await expect(question).toBeVisible();
  const selected = (await app.toolState()).selected;
  expect(selected).toHaveLength(1);

  await question.getByRole('button', { name: 'Cancel' }).focus();
  await app.page.keyboard.press('Escape');

  await expect(question).toHaveCount(0);
  expect((await app.toolState()).selected).toEqual(selected);
});

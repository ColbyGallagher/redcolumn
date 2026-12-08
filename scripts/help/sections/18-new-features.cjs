// Stapler, Pick Line, the Diagram tab and movable tool groups, on the Kestrel Road demo set.
module.exports = async function (h) {
  const { page } = h;
  await h.open('kestrel-road-set1.pdf');
  const cmd = (id) =>
    page.evaluate((id) => {
      const c = window.__nb.commands().get(id);
      if (!c?.enabled) throw new Error(`Command ${id} is not available`);
      c.run();
    }, id);

  // Stapler: the queue of conversion and combine jobs.
  await h.run('File', 'Stapler…');
  await page.waitForSelector('.stapler-dialog');
  await h.shot('stapler', { around: ['.stapler-dialog'], pad: 16 });
  await h.closeModal();

  // Pick Line: rest on a printed line (a match line on plan sheet 6) and trace it.
  await page.evaluate(() => window.__nb.viewer.goToPage(5));
  await h.wait(1600);
  await h.tool('pickLine');
  const a = await h.at(1772, 700, 5);
  await page.mouse.move(a.x, a.y - 40);
  await page.mouse.move(a.x, a.y, { steps: 6 });
  await h.wait(500);
  await h.shot('pick-line-options', { around: ['.rb-props'], pad: 6 });
  await h.shot('pick-line-hover', { around: [{ x: a.x - 330, y: a.y - 230, width: 660, height: 460 }], pad: 0 });
  await h.tool('select');

  // Diagram: shapes joined by connectors.
  await page.evaluate(() => window.__nb.viewer.goToPage(0));
  await h.wait(1200);
  await page.locator('.rb-tab', { hasText: /^Diagram$/ }).click();
  await h.wait(500);
  await h.shot('diagram-tab', { around: ['.ribbon'], pad: 0 });
  try {
    await h.zoomTo(250, 250, 700, 520);
    await h.wait(800);
    await cmd('diagram.terminator');
    await h.drag([320, 300], [440, 350]);
    await h.typeText('Start');
    await h.wait(400);
    await cmd('diagram.addBelow');
    await h.wait(800);
    await page.keyboard.type('Check drawing');
    await page.keyboard.press('Control+Enter');
    await h.wait(500);
    await h.shot('diagram-steps', { around: ['main.stage'], pad: 0 });
  } catch (err) {
    console.warn('  diagram steps skipped:', err.message);
  }

  // Tool groups on the simplified toolbar have grips to drag them by.
  await h.withSimplified(async () => {
    await h.wait(500);
    await h.shot('toolbar-groups', { around: ['.toolbar.tools'], pad: 8 });
  });
};

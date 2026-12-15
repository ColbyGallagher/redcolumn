// Cloud+: drag a cloud, click where its note goes, then type the note.
const { demo, WIDE } = require('../gifs-lib.cjs');

module.exports = demo('tool-cloud-plus', {
  viewport: WIDE,
  async setup() {},
  async play({ rec, page, drag, click, tool }) {
    await tool('cloudPlus');
    await drag([12, 14], [26, 24]);
    await click(32, 18);
    await page.waitForSelector('.text-editor[contenteditable]');
    await rec.hold(400);
    await rec.type('CONFIRM BENCH LENGTH', { perFrame: 3, delay: 70 });
    await rec.key('Control+Enter', 'Ctrl+Enter');
  },
});

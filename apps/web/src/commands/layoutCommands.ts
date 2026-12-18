/**
 * The page layout commands: Single Page, Continuous, Side-by-Side (each way) and Show Cover Page.
 */
import { msg } from '@nb/i18n';
import type { Command, CommandActions, CommandState } from './appCommands';

type LayoutState = Pick<CommandState, 'hasDocument' | 'columns' | 'cover' | 'continuous' | 'stitched'>;

export function layoutCommands(a: Pick<CommandActions, 'singlePage' | 'continuous' | 'spread'>, s: LayoutState): Command[] {
  const doc = s.hasDocument;
  const cmd = (id: string, label: string, run: () => void, enabled: boolean, checked: boolean): Command => ({ id, category: 'View', label, run, enabled, checked });
  return [
    cmd('view.singlePage', msg('Single Page'), () => (s.columns === 2 ? a.spread(1, s.cover, false) : a.singlePage()), doc, doc && !s.continuous && !s.stitched && s.columns === 1),
    cmd('view.continuous', msg('Continuous Pages'), () => (s.columns === 2 ? a.spread(1, s.cover, true) : a.continuous()), doc, s.continuous && s.columns === 1),
    cmd('view.sideBySide', msg('Side-by-Side'), () => a.spread(2, s.cover, false), doc, doc && !s.continuous && !s.stitched && s.columns === 2),
    cmd('view.continuousSideBySide', msg('Continuous Side-by-Side'), () => a.spread(2, s.cover, true), doc, s.continuous && s.columns === 2),
    // The page mode in `s` comes with the viewer's stats a frame after a layout change, so a toggle
    // straight after Side-by-Side would see the old mode: leave the mode to the view.
    cmd('view.coverPage', msg('Show Cover Page in Side-by-Side'), () => a.spread(s.columns, !s.cover), doc, s.cover),
  ];
}

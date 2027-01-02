import { msg } from '@nb/i18n';

/**
 * Other words people search for a command by, when its name is not the word they think of
 * ("scale" for Calibrate, "settings" for Preferences). Find Tools + Commands and the menu bar's
 * search match them as well as the name.
 */
export function commandKeywords(id: string): string {
  switch (id) {
    // translators: words people may type to find Calibrate, separated by spaces (not shown).
    case 'tool.calibrate': return msg('scale set scale calibration');
    // translators: words people may type to find Preferences, separated by spaces (not shown).
    case 'file.preferences': return msg('settings options');
    // translators: words people may type to find Keyboard Shortcuts, separated by spaces (not shown).
    case 'file.shortcuts': return msg('keys hotkeys keyboard');
    // translators: words people may type to find Find Text, separated by spaces (not shown).
    case 'edit.find': return msg('search');
    // translators: words people may type to find the Length tool, separated by spaces (not shown).
    case 'tool.length': return msg('distance measure');
    // translators: words people may type to find the Area tool, separated by spaces (not shown).
    case 'tool.area': return msg('square footage measure');
    // translators: words people may type to find the Count tool, separated by spaces (not shown).
    case 'tool.count': return msg('tally quantity');
    // translators: words people may type to find Combine, separated by spaces (not shown).
    case 'file.combine': return msg('merge join');
    // translators: words people may type to find Print, separated by spaces (not shown).
    case 'file.print': return msg('plot');
    // translators: words people may type to find New PDF, separated by spaces (not shown).
    case 'file.newPdf': return msg('blank create');
    // translators: words people may type to find Rotate Pages, separated by spaces (not shown).
    case 'document.rotatePages': return msg('turn');
    // translators: words people may type to find the Collaborate panel, separated by spaces (not shown).
    case 'window.projects': return msg('projects project');
    default: return '';
  }
}

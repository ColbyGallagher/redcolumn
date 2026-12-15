import { msg } from '@nb/i18n';
import { TYPE_INFO } from '@nb/markup';
import { isCadTool } from './cadTools';
import type { Tool } from './MarkupTools';

/**
 * The line of help the status bar shows while a tool is active: what a click or drag does and which
 * keys change it. Null for Select (nothing to explain) and for tools that already show their own
 * prompt (the CAD tools and Offset, in their bar). Built when rendering, so it follows the language.
 */
export function toolHint(tool: Tool): string | null {
  if (tool === 'select' || tool === 'offset' || isCadTool(tool)) return null;
  switch (tool) {
    case 'pan':
      return msg('Drag to pan the view');
    case 'zoomBox':
      return msg('Drag a box to zoom to it');
    case 'lasso':
      return msg('Drag a loop around markups to select them · Hold Shift to add to the selection');
    case 'eraser':
      return msg('Drag over markups to erase them');
    case 'painter':
      return msg('Click markups to give them the copied look · Esc to stop');
    case 'calibrate':
      return msg('Click the two ends of a known length, then type its real size · Esc cancels');
    case 'labelRegion':
      return msg('Drag a box around the title-block text to read page labels from · Esc cancels');
    case 'snapshot':
    case 'eraseContent':
    case 'cutContent':
      return msg('Drag a box, or click corners to outline a polygon (Enter or double-click to finish) · Esc cancels');
    case 'viewport':
    case 'visualSearch':
    case 'cropArea':
    case 'cropImage':
    case 'formField':
    case 'stitchRegion':
    case 'printWindow':
      return msg('Drag a box over the area · Esc cancels');
  }
  if (!(tool in TYPE_INFO)) return null;
  const info = TYPE_INFO[tool as keyof typeof TYPE_INFO];
  switch (info.draw) {
    case 'drag':
      return msg('Drag to draw · Hold Shift to constrain the angle · Hold Alt to ignore snapping · Esc cancels');
    case 'freehand':
      return msg('Drag to draw freehand · Esc cancels');
    case 'place':
      return msg('Click to place it');
    case 'text':
      return msg('Drag across text to mark it');
    case 'click':
      return info.click?.fixed
        ? msg('Click to place each of the {count} points · Hold Shift to constrain the angle · Backspace removes the last point · Esc cancels', { count: info.click.fixed })
        : msg('Click to place each point · Enter, Space or double-click to finish · Backspace removes the last point · Hold Shift to constrain the angle · Hold Alt to ignore snapping · Esc cancels');
  }
}

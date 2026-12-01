import { msg } from '@nb/i18n';
import type { Command } from '../commands/appCommands';
import { shortcutLabel } from '../commands/shortcuts';
import { RIBBON_ICONS } from './Ribbon';

interface ModifyPanelItem {
  id: string;
  label?: string;
}

interface ModifyPanelSection {
  id: string;
  readonly label: string;
  iconOnly?: boolean;
  items: readonly ModifyPanelItem[];
}

/**
 * Every command from the Modify ribbon, grouped in the same order.
 * Commands that cannot operate on the current selection stay visible but disabled (greyed out).
 */
const MODIFY_SECTIONS: readonly ModifyPanelSection[] = [
  {
    id: 'Transform',
    get label() { return msg('Transform'); },
    items: [
      { id: 'edit.move' },
      { id: 'edit.copyBase', get label() { return msg('Copy'); } },
      { id: 'edit.rotate' },
      { id: 'edit.scale' },
      { id: 'edit.mirror' },
      { id: 'edit.stretch' },
      { id: 'edit.alignPoints' },
      { id: 'edit.scaleToLength' },
      { id: 'edit.flipHorizontal' },
      { id: 'edit.flipVertical' },
    ],
  },
  {
    id: 'Edit Geometry',
    get label() { return msg('Edit Geometry'); },
    items: [
      { id: 'edit.offset' },
      { id: 'edit.trim' },
      { id: 'edit.extend' },
      { id: 'edit.break' },
      { id: 'edit.lengthen' },
      { id: 'edit.fillet' },
      { id: 'edit.chamfer' },
    ],
  },
  {
    id: 'Picture',
    get label() { return msg('Picture'); },
    items: [
      { id: 'edit.adjustImage', get label() { return msg('Adjust Image'); } },
      { id: 'edit.pictureColours', get label() { return msg('Colours'); } },
      { id: 'edit.cropImage' },
      { id: 'edit.resetCrop' },
    ],
  },
  {
    id: 'Convert',
    get label() { return msg('Convert'); },
    items: [
      { id: 'edit.join' },
      { id: 'edit.explode' },
      { id: 'edit.reverse' },
      { id: 'edit.toCloud' },
      { id: 'edit.autoSize', get label() { return msg('Auto-size Text'); } },
    ],
  },
  {
    id: 'Pattern',
    get label() { return msg('Pattern'); },
    items: [
      { id: 'edit.arrayPolar' },
      { id: 'edit.arrayPath' },
      { id: 'edit.divide' },
      { id: 'edit.multiply' },
    ],
  },
  {
    id: 'Arrange',
    get label() { return msg('Arrange'); },
    items: [
      { id: 'edit.bringToFront' },
      { id: 'edit.bringForward' },
      { id: 'edit.sendBackward' },
      { id: 'edit.sendToBack' },
    ],
  },
  {
    id: 'Align',
    get label() { return msg('Align'); },
    iconOnly: true,
    items: [
      { id: 'edit.alignLeft' },
      { id: 'edit.alignCenter' },
      { id: 'edit.alignRight' },
      { id: 'edit.alignTop' },
      { id: 'edit.alignMiddle' },
      { id: 'edit.alignBottom' },
      { id: 'edit.distributeHorizontal' },
      { id: 'edit.distributeVertical' },
      { id: 'edit.centerInDocument' },
      { id: 'edit.sameWidth' },
      { id: 'edit.sameHeight' },
      { id: 'edit.sameSize' },
    ],
  },
  {
    id: 'Group',
    get label() { return msg('Group'); },
    items: [
      { id: 'edit.group' },
      { id: 'edit.ungroup' },
      { id: 'edit.lock' },
    ],
  },
  {
    id: 'PDF Content',
    get label() { return msg('PDF Content'); },
    items: [
      { id: 'edit.editText' },
      { id: 'edit.selectText' },
      { id: 'edit.eraseContent' },
      { id: 'edit.cutContent' },
    ],
  },
  {
    id: 'Remove',
    get label() { return msg('Remove'); },
    items: [
      { id: 'edit.delete' },
      { id: 'edit.hide' },
      { id: 'edit.showHidden' },
      { id: 'edit.editAction' },
    ],
  },
];

export interface ModifyPanelProps {
  commands: ReadonlyMap<string, Command>;
  selectionCount: number;
}

/**
 * Side panel with all Modify ribbon commands. Non-applicable commands for the current selection
 * remain visible in place and are disabled (greyed out).
 */
export function ModifyPanel({ commands, selectionCount }: ModifyPanelProps) {
  return (
    <div className="modify-panel">
      <div className="modify-panel-status">
        {selectionCount === 0
          ? msg('No markup selected')
          : msg('{count, plural, one {# markup selected} other {# markups selected}}', { count: selectionCount })}
      </div>
      {MODIFY_SECTIONS.map((section) => {
        const visible = section.items
          .map((item) => ({ item, cmd: commands.get(item.id) }))
          .filter(({ cmd }) => !cmd?.managed);
        if (!visible.length) return null;
        return (
          <section key={section.id} className="modify-panel-section" aria-label={section.label}>
            <h3 className="modify-panel-heading">{section.label}</h3>
            <div className={section.iconOnly ? 'modify-panel-align-grid' : 'modify-panel-grid'}>
              {visible.map(({ item, cmd }) => {
                const name = (item.label ?? cmd?.label ?? item.id).replace(/…$/, '');
                const key = shortcutLabel(item.id);
                const enabled = !!cmd?.enabled;
                const title = !enabled && cmd?.hint ? cmd.hint : `${cmd?.label ?? name}${key ? ` (${key})` : ''}`;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`btn modify-panel-btn${section.iconOnly ? ' icon-only' : ''}${cmd?.checked ? ' active' : ''}`}
                    data-modify-command={item.id}
                    disabled={!enabled}
                    aria-pressed={cmd?.checked === undefined ? undefined : cmd.checked}
                    aria-label={section.iconOnly ? name : undefined}
                    title={title}
                    onClick={() => cmd?.run()}
                  >
                    <span className="modify-panel-icon">{RIBBON_ICONS[item.id] ?? '•'}</span>
                    {!section.iconOnly && <span className="modify-panel-label">{name}</span>}
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}

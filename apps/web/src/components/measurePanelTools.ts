/** The measure tools the Measurements panel offers as buttons, in order. */
export const PANEL_MEASURE_TOOLS = ['length', 'area', 'perimeter', 'diameter', 'angle', 'radius', 'volume', 'elevation', 'count', 'dynamicFill'] as const;

export type PanelMeasureTool = (typeof PANEL_MEASURE_TOOLS)[number];

/**
 * The icon the ribbon shows for a tool, which is also the one the panel button shows. `ribbonIcons`
 * is the ribbon's own table (ToolBar's MEASURE_GROUPS), so the two share one source.
 */
export function panelToolIcon<I>(tool: PanelMeasureTool, ribbonIcons: ReadonlyMap<string, I>): I {
  const icon = ribbonIcons.get(tool);
  if (icon === undefined) throw new Error(`The ribbon has no icon for the ${tool} tool`);
  return icon;
}

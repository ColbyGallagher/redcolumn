/** Units offered when typing an item's unit. Any other text is allowed too; these are suggestions. */
export const DEFAULT_UNITS: readonly string[] = [
  // Count
  'ea', 'each', 'no.', 'set', 'pair', 'lot', 'item', 'pack', 'box', 'bag', 'roll', 'sheet', 'sheets', 'length', 'pallet',
  // Length
  'm', 'lm', 'mm', 'cm', 'km', 'lf', 'ft', 'in', 'yd',
  // Area
  'm²', 'mm²', 'ha', 'sf', 'sy',
  // Volume
  'm³', 'L', 'mL', 'cf', 'cy', 'gal',
  // Weight
  'kg', 'g', 't', 'lb', 'ton',
  // Time
  'hr', 'day', 'week', 'month',
  // Money and proportion
  'sum', '%',
];

import type { ProcessPresetId } from './processApi.ts';

/**
 * The build flag. Off in the first version of collaboration: nobody is offered a second side. A
 * project that already has several keeps them and shows them; the server is unchanged.
 */
export const SIDES_IN_BUILD = false;

/** Development and end-to-end test builds also take a test's word for it (e2e/support/sides.ts). */
export function sidesOffered(): boolean {
  if (SIDES_IN_BUILD) return true;
  const testable = typeof import.meta.env !== 'undefined' && (import.meta.env.DEV || import.meta.env.VITE_E2E === '1');
  return testable && (window as unknown as { __nbSides?: boolean }).__nbSides === true;
}

/** Whether to show what only makes sense with sides, to a project that has `count` of them. */
export function showsSides(offered: boolean, count: number | undefined): boolean {
  return offered || (count ?? 1) > 1;
}

/** The starting setups to choose from, for a project whose saved settings match `saved`. */
export function offeredPresets(
  presets: readonly ProcessPresetId[],
  saved: ProcessPresetId | 'custom',
  offered: boolean,
): readonly ProcessPresetId[] {
  return offered ? presets : presets.filter((preset) => preset === 'one_side' || preset === saved);
}

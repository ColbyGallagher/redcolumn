export type DraftChoice = 'keep' | 'discard' | null;

/**
 * What signing out does with unissued drafts: nothing to ask without any, and otherwise they are
 * kept or discarded as the person says. False means they chose to stay signed in.
 */
export async function settleDrafts(
  drafts: readonly string[],
  ask: (count: number) => Promise<DraftChoice>,
  discard: (fileId: string) => Promise<void>,
): Promise<boolean> {
  if (!drafts.length) return true;
  const choice = await ask(drafts.length);
  if (!choice) return false;
  if (choice === 'discard') for (const id of drafts) await discard(id);
  return true;
}

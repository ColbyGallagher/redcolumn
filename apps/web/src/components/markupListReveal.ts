/**
 * What can hide a markup's row in the Markups list: the group it is listed under (Group by a column),
 * and the row of the group of markups it is nested under. Reply threads fold only replies.
 */
export function foldsAround(
  groups: readonly { label: string; rows: readonly { markup: { id: string; groupId?: string } }[] }[],
  id: string,
): { label: string; cluster: string | null } | null {
  for (const { label, rows } of groups) {
    const row = rows.find((r) => r.markup.id === id);
    if (!row) continue;
    const { groupId } = row.markup;
    // As in the list: a group of markups gets its own row when two or more are listed together.
    const nested = !!groupId && rows.filter((r) => r.markup.groupId === groupId).length > 1;
    return { label, cluster: nested ? `g:${groupId}` : null };
  }
  return null;
}

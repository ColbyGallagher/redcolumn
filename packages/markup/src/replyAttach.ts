import type { Markup, Reply } from './model';

/** A reply read from an exchange file (XFDF, FDF) whose markup the file does not have. */
export interface LooseReply {
  /** The name it answers: a markup's id or /NM, or another reply's id. */
  to: string;
  reply: Reply;
  /** The page the reply is on, which is its markup's page: an /NM is only unique per page. */
  pageIndex?: number;
}

/** Whether a markup goes by this name: its id, the /NM of the annotation it was imported from, or the id a BAX import gives it (`bax-<NM>`). */
export function markupNamed(m: Markup, name: string): boolean {
  return m.id === name || m.pdfAnnot?.nm === name || m.id === `bax-${name}`;
}

/** The markup going by this name, preferring one on `pageIndex` (names repeat across pages), else the first. */
function markupGoingBy(all: readonly Markup[], name: string, pageIndex?: number): Markup | undefined {
  return (pageIndex === undefined ? undefined : all.find((m) => m.pageIndex === pageIndex && markupNamed(m, name))) ?? all.find((m) => markupNamed(m, name));
}

/**
 * The document's markup that an imported one (from a BAX file, say) stands for: the PDF's own
 * annotation at `ownIndex` on its page, else the one with its id, else the one going by its /NM
 * (as its id, as the /NM it was imported with, or as Bluebeam-import id `bax-<NM>`).
 */
export function existingMarkupFor(all: readonly Markup[], found: { id: string; pageIndex: number; nm?: string | null; ownIndex?: number }): Markup | undefined {
  const { id, pageIndex, nm, ownIndex } = found;
  return (
    (ownIndex !== undefined ? all.find((x) => x.pageIndex === pageIndex && x.pdfAnnot?.index === ownIndex && !x.pdfAnnot.space) : undefined) ??
    all.find((x) => x.id === id) ??
    (nm ? markupGoingBy(all, nm, pageIndex) : undefined)
  );
}

/**
 * Attaches replies to markups already in the document (a consultant's replies to our markups come
 * in a file that has only the replies). Returns copies of the markups that gained a reply; replies
 * they already have (by id) are not added again, and those whose markup is nowhere are `unattached`.
 */
export function attachReplies(existing: readonly Markup[], loose: readonly LooseReply[]): { updated: Markup[]; unattached: LooseReply[] } {
  const changed = new Map<string, Markup>();
  const current = (m: Markup) => changed.get(m.id) ?? m;
  let pending = [...loose];
  // A reply to a reply may come before the reply it answers.
  while (pending.length) {
    const later: LooseReply[] = [];
    for (const r of pending) {
      const direct = markupGoingBy(existing, r.to, r.pageIndex);
      const viaReply = direct ? undefined : existing.find((m) => current(m).replies?.some((x) => x.id === r.to));
      const target = direct ?? viaReply;
      if (!target) {
        later.push(r);
        continue;
      }
      const m = current(target);
      if (m.replies?.some((x) => x.id === r.reply.id)) continue;
      const { parentId: _p, ...reply } = r.reply;
      changed.set(m.id, { ...m, replies: [...(m.replies ?? []), viaReply ? { ...reply, parentId: r.to } : reply] });
    }
    if (later.length === pending.length) break;
    pending = later;
  }
  return { updated: [...changed.values()], unattached: pending };
}

/**
 * Puts the markups `attachReplies` returned among those read from the same file, so each id is
 * returned once: replies added to a markup the file also has join that entry (already there by id,
 * they are not added again) instead of coming back as a second copy that overwrites it.
 */
export function mergeAttached(read: Markup[], updated: readonly Markup[]): Markup[] {
  const out = [...read];
  for (const u of updated) {
    const at = out.findIndex((m) => m.id === u.id);
    if (at < 0) {
      out.push(u);
      continue;
    }
    const have = out[at]!;
    const fresh = (u.replies ?? []).filter((r) => !have.replies?.some((x) => x.id === r.id));
    if (fresh.length) out[at] = { ...have, replies: [...(have.replies ?? []), ...fresh] };
  }
  return out;
}

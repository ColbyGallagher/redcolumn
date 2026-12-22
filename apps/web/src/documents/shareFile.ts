/**
 * The ways File > Share / Email and Email Pages… get a PDF to someone, best first: the system's
 * share sheet, an email draft with the file attached (the Windows desktop app), else saving the
 * file and opening an empty email, which a mailto: link cannot attach anything to.
 */
export interface ShareWays {
  /** The system share sheet; absent where it cannot take files. */
  sheet?: () => Promise<void>;
  /** A new email with the file attached; rejects when it cannot be made. */
  draft?: () => Promise<void>;
  /** Saves the file and returns the name it was saved under, or null when the person cancels. */
  save: () => Promise<string | null>;
  /** Opens a new, empty email. */
  mail: () => void;
}

export type ShareOutcome = { by: 'sheet' | 'draft' | 'cancelled' } | { by: 'saved'; name: string; draftFailed: boolean };

export async function shareFile({ sheet, draft, save, mail }: ShareWays): Promise<ShareOutcome> {
  if (sheet) {
    await sheet();
    return { by: 'sheet' };
  }
  let draftFailed = false;
  if (draft) {
    try {
      await draft();
      return { by: 'draft' };
    } catch (err) {
      console.warn('No email draft:', err);
      draftFailed = true;
    }
  }
  const name = await save();
  if (name === null) return { by: 'cancelled' };
  mail();
  return { by: 'saved', name, draftFailed };
}

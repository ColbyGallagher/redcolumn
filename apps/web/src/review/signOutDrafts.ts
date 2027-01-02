import { msg } from '@nb/i18n';
import { listFiles } from '../storage/fileStore';
import { deleteWorkingCopy } from './deleteWorkingCopy';
import { unissuedDraftsOfPerson } from './derivedDrafts';
import { notBeingIssued } from './issuingDrafts';
import { settleDrafts, settleOrStay, type DraftChoice } from './settleDrafts';
import type { ServerWorkspace } from './serverWorkspace';
import { holdsUnsaved, mayLeave } from './unsavedProcess';

/** A question with the two answers on its buttons. Cancel and Escape answer neither. */
function askAboutDrafts(count: number, name: string): Promise<DraftChoice> {
  const dialog = document.createElement('dialog');
  dialog.className = 'modal sign-out-drafts';
  const title = document.createElement('h3');
  title.textContent = msg('Drafts not yet issued');
  const text = document.createElement('p');
  text.textContent = msg('{count, plural, one {# draft of a new revision is on this device and has not been issued. Keep it for when {name} signs in here again, or discard it?} other {# drafts of new revisions are on this device and have not been issued. Keep them for when {name} signs in here again, or discard them?}}', { count, name });
  const actions = document.createElement('div');
  actions.className = 'connect-actions';
  return new Promise((resolve) => {
    let choice: DraftChoice = null;
    const button = (label: string, answer: DraftChoice, className: string) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = className;
      b.textContent = label;
      b.onclick = () => {
        choice = answer;
        dialog.close();
      };
      actions.append(b);
    };
    button(msg('Keep on this device'), 'keep', 'btn primary');
    button(msg('Discard'), 'discard', 'btn');
    button(msg('Cancel'), null, 'btn');
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(choice);
    });
    dialog.append(title, text, actions);
    document.body.append(dialog);
    dialog.showModal();
  });
}

/**
 * Asks about files still being added or exported, then what to do with this person's unissued drafts.
 * False means they are not to be signed out: they chose to stay, or discarding failed, which they have
 * then been told.
 */
export async function settleDraftsBeforeSignOut(workspace: ServerWorkspace): Promise<boolean> {
  if (holdsUnsaved() && !(await mayLeave())) return false;
  if (workspace.workUnderWay() && !confirm(msg('Files are still being added or exported, and signing out stops that. Sign out anyway?'))) {
    return false;
  }
  return settleOrStay(
    () => askAndSettle(workspace),
    (err) => alert(msg('You are still signed in: your drafts could not all be dealt with, and some may already be discarded. ({value})', { value: err instanceof Error ? err.message : String(err) })),
  );
}

async function askAndSettle(workspace: ServerWorkspace): Promise<boolean> {
  const { user } = workspace.getSnapshot();
  if (!user) return true;
  const noted = unissuedDraftsOfPerson({ origin: workspace.storageKey, userId: user.id });
  if (!noted.length) return true;
  // A note can outlast its file, when the file was removed from the library.
  const kept = new Set((await listFiles()).map((f) => f.id));
  return settleDrafts(
    // One being sent is not offered: discarding it would pull the file from under its upload.
    notBeingIssued(noted.filter((id) => kept.has(id))),
    (count) => askAboutDrafts(count, user.name),
    deleteWorkingCopy,
  );
}

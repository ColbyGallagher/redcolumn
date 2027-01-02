import { msg } from '@nb/i18n';
import { ServerClientError, type AssignAdminCandidate } from '../connect/client.ts';

/** Explains an error from listing candidates or assigning a project admin. */
export function describeAssignAdminError(err: unknown): string {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'has_active_admin':
        return msg('This project already has an active admin.');
      case 'forbidden':
        return msg('Only server admins can assign an admin to a project that has none.');
      case 'user_inactive':
        return msg('That account is no longer active. Choose an active account.');
      case 'user_not_found':
        return msg('That account could not be found.');
      case 'not_found':
        return msg('This project is no longer available.');
      case 'invalid_request':
        return msg('Please choose a person to make admin.');
      case 'unauthenticated':
        return msg('Your session has expired. Please sign in again.');
      default:
        return msg('Could not assign project admin ({code}).', { code: err.code });
    }
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/** Whether the project list should be refreshed after this refusal because the button is stale. */
export function shouldRefreshOnAssignAdminError(err: unknown): boolean {
  return (
    err instanceof ServerClientError &&
    (err.code === 'has_active_admin' || err.code === 'forbidden' || err.code === 'not_found')
  );
}

/** Whether the assign-admin form may be submitted in its current state. */
export function canSubmitAssignAdmin(state: {
  submitting: boolean;
  refused: boolean;
  selectedUserId: string;
}): boolean {
  return !state.submitting && !state.refused && state.selectedUserId.trim().length > 0;
}

/** Plain-language confirmation explaining what happens when a person is made admin. */
export function assignAdminConfirmText(projectName: string, chosenName: string | null, sides = true): string {
  // Without sides to speak of, only who is told and what they become.
  if (!sides) {
    return chosenName
      ? msg('Everyone active on {project} will be notified that you made {name} an admin. If they are not on the project yet, they will be added as an admin.', {
          project: projectName,
          name: chosenName,
        })
      : msg('Choose an active account on this server. Everyone active on {project} will be notified when you make them an admin.', { project: projectName });
  }
  if (chosenName) {
    return msg(
      'Everyone active on {project} will be notified that you made {name} an admin. If they are not on the project yet, they will be added as an admin. On a project with more than one side, they will still have to be added to a side in Process to see documents and comments.',
      { project: projectName, name: chosenName },
    );
  }
  return msg(
    'Choose an active account on this server. Everyone active on {project} will be notified when you make them an admin. On a project with more than one side, a new member will still have to be added to a side in Process to see documents and comments.',
    { project: projectName },
  );
}

/** Label for one active server account in the picker. */
export function formatCandidateOption(candidate: AssignAdminCandidate): string {
  return msg('{name} ({email})', { name: candidate.name, email: candidate.email });
}

import { msg } from '@nb/i18n';
import { ServerClientError } from './client.ts';

/** For a sign-out that ended the session here without the server saying it had ended it there. */
export const describeSignOutFailure = (): string =>
  msg('The server did not confirm the sign-out, so this browser may still be signed in to it. When the server can be reached, choose Refresh and sign out again.');

/** Why signing in or accepting an invitation did not work, for the person trying. */
export function describeAuthError(err: unknown): string {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'invalid_credentials':
        return msg('Invalid email or password.');
      case 'invalid_request':
        return msg('Enter both your email address and password.');
      case 'rate_limited':
        return msg('Too many attempts. Please wait a moment and try again.');
      case 'invite_not_found':
        return msg('This invitation link is invalid or no longer available.');
      case 'invite_expired':
        return msg('This invitation has expired. Ask an administrator for a new link.');
      case 'invite_already_accepted':
        return msg('This invitation has already been accepted.');
      case 'invite_revoked':
        return msg('This invitation was withdrawn. Ask an administrator for a new link.');
      case 'already_member':
        return msg('You are already a member of this project. Your role has not changed.');
      case 'lane_unresolved':
        return msg('This invitation does not say which side of the review to join. Ask an administrator.');
      case 'email_mismatch':
        return msg('You are signed in with a different email address than this invitation.');
      case 'account_exists':
        return msg('An account with this email already exists. Sign in to accept the invitation.');
      case 'invalid_password':
        return msg('Password must be at least 8 characters long.');
      case 'invalid_email':
        return msg('Please enter a valid email address.');
      case 'invalid_name':
        return msg('Please enter your display name.');
      default:
        return msg('Request failed ({code}).', { code: err.code });
    }
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

import { msg } from '@nb/i18n';
import { ServerClientError } from './client.ts';

/** For a sign-out that ended the session here without the server saying it had ended it there. */
export const describeSignOutFailure = (): string =>
  msg('The server did not confirm the sign-out, so this browser may still be signed in to it. When the server can be reached, choose Refresh and sign out again.');

/** For a hosted server that does not take a password from the app, which the browser cannot reach. */
export const describeNoAppSignIn = (): string =>
  msg('The computer hosting this workspace does not allow sign-in from the app. Ask the person hosting it to update redcolumn, then restart redcolumn here.');

/** For a browser sign-in the desktop app could not write down (NOT_SAVED in its servers.ts). */
export const describeSignInNotSaved = (): string =>
  msg('Sign-in could not be saved on this computer, so you are not signed in. Check that the disk is not full, then try again.');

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
      case 'invalid_code':
        return msg('That code was not accepted. Check the code and try again.');
      case 'invalid_challenge':
        return msg('Your sign-in expired. Enter your email address and password again.');
      case 'totp_unavailable':
        return msg('Two-factor sign-in is not available on this server. Ask an administrator.');
      case 'server_unreachable':
        return msg('That computer cannot be reached. It may be that it is off or not hosting; that it has not been allowed on its network, which is done there with Hosting on this computer > Allow on this network; or that the two computers are on different networks. Ask the person hosting it to check.');
      case 'wrong_computer':
        return msg('Another computer answered at this address, so nothing was sent to it. Ask the person hosting for a new link.');
      case 'direct_sign_in_off':
        return describeNoAppSignIn();
      case 'sign_in_interrupted':
        return msg('The sign-in was interrupted. Try again.');
      case 'sign_in_failed':
        return msg('Sign-in failed.');
      case 'totp_already_enabled':
        return msg('Two-factor authentication is already turned on.');
      case 'totp_not_started':
        return msg('Start setting up two-factor authentication again to get a new key.');
      case 'unauthenticated':
        return msg('You are no longer signed in. Sign in again to continue.');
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

/** Human-readable message for an `?oidcError=...` query parameter returned by `/auth/oidc/callback`. */
export function describeOidcError(code: string): string {
  switch (code) {
    case 'no_account':
      return msg('No account was found for your single sign-on email. Ask an administrator to invite you.');
    case 'account_disabled':
      return msg('This account has been disabled. Ask an administrator for help.');
    case 'email_unverified':
      return msg('Your identity provider did not verify your email address, so single sign-on could not link your account.');
    case 'link_blocked':
      return msg('This account cannot be linked automatically. Sign in with your password instead.');
    case 'totp_required':
      return msg('This account uses two-factor authentication. Sign in with your email address and password instead.');
    case 'access_denied':
      return msg('Single sign-on was cancelled.');
    case 'invalid_state':
      return msg('Your single sign-on session expired. Try signing in again.');
    case 'provider_unavailable':
      return msg('Single sign-on is temporarily unavailable. Try again or sign in with your password.');
    case 'token_exchange_failed':
    case 'invalid_token':
      return msg('Single sign-on could not be verified. Try again or ask an administrator.');
    default:
      return msg('Single sign-on failed. Try again or sign in with your password.');
  }
}

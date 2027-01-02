import { msg } from '@nb/i18n';
import type { DesktopJoinProblem } from '../desktop/host';

/** What to say about each way a join can go wrong. `computer` is null when the link could not be read. */
export function joinProblemText(problem: DesktopJoinProblem, computer: string | null): string {
  const name = computer ?? msg('that computer');
  switch (problem) {
    case 'bad-link':
      return msg('This is not a redcolumn join link. Copy the whole link and try again.');
    case 'newer-link':
      return msg('This link was made by a newer redcolumn. Update redcolumn on this computer and open the link again.');
    case 'not-allowed':
      return msg('Your organisation does not allow this server.');
    case 'address-in-use':
      return msg('Another workspace on this computer already uses that address. Remove it in Preferences › Servers, then open the link again.');
    case 'wrong-computer':
      return msg('This is not the computer the link was made for, so redcolumn did not connect. Ask for a new link.');
    case 'unreachable':
      return msg(
        '{computer} cannot be reached. It may be that the computer is off or not hosting; that it has not been allowed on its network, which is done there with Hosting on this computer > Allow on this network; or that the two computers are on different networks. Ask the person hosting it to check.',
        { computer: computer ?? msg('That computer') },
      );
    case 'used':
      return msg('This link has already been used. Ask for a new one.');
    case 'no-project':
      return msg('This link has been used, and your account is not on a project on {computer}. Ask for a new link.', { computer: name });
    case 'account-changed':
      return msg('Someone else is signed in there now. Check who it is, then join.');
    case 'not-saved':
      return msg('You have joined, but this computer could not save it. Check that its disk is not full, then try again.');
    case 'expired':
      return msg('This link has expired. Ask for a new one.');
    case 'turned-off':
      return msg('This link has been turned off. Ask for a new one.');
    case 'not-found':
      return msg('{computer} does not know this link. Ask for a new one.', { computer: name });
    case 'full':
      return msg('This computer already has as many shared workspaces as redcolumn keeps. Remove one in Preferences › Servers, then open the link again.');
    case 'too-many':
      return msg('Too many attempts. Wait a few minutes, then try again.');
    case 'update-host':
      return msg('The redcolumn on {computer} cannot take this sign-in. Ask the person hosting to update it and to check that it allows signing in from the app.', {
        computer: name,
      });
    case 'email-mismatch':
      return msg('This invite is for a different email address.');
    case 'account-exists':
      return msg('There is already an account for this email. Sign in to it instead.');
    case 'password-short':
      return msg('Use a password of at least 8 characters.');
    case 'invalid-email':
      return msg('Enter a valid email address.');
    case 'invalid-name':
      return msg('Enter your name.');
    case 'credentials':
      return msg('The email or password is not right.');
    case 'code':
      return msg('That code is not right. Try again.');
    case 'code-expired':
      return msg('That took too long. Sign in again.');
    case 'two-factor-unavailable':
      return msg('Two-factor sign-in is not available on {computer} right now. Ask the person hosting.', { computer: name });
    case 'lane':
      return msg('The invite does not say which part of the project you are joining. Ask for a new link.');
    case 'failed':
      return msg('That did not work. Try again.');
  }
}

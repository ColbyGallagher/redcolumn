/** The channel dropbox-redirect.html hands the sign-in result back on (same origin only). */
export const DROPBOX_SIGN_IN_CHANNEL = 'nb.dropbox.sign-in';

/** What the redirect page passes back: Dropbox's `code` (or `error`) and the `state` the app sent. */
export interface DropboxRedirectAnswer {
  state: string;
  code?: string;
  error?: string;
}

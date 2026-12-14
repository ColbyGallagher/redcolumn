import { DROPBOX_SIGN_IN_CHANNEL, type DropboxRedirectAnswer } from './dropboxChannel';

/**
 * dropbox-redirect.html: Dropbox's sign-in window comes back here with a one-time code. The code
 * is useless without the verifier the app kept, so it is handed back to the app's own tabs (same
 * origin only) and the window closes. The address bar is cleared first.
 */
const params = new URLSearchParams(window.location.search);
const answer: DropboxRedirectAnswer = {
  state: params.get('state') ?? '',
  ...(params.get('code') ? { code: params.get('code')! } : {}),
  ...(params.get('error') ? { error: params.get('error_description') || params.get('error')! } : {}),
};
window.history.replaceState(null, '', window.location.pathname);
const channel = new BroadcastChannel(DROPBOX_SIGN_IN_CHANNEL);
channel.postMessage(answer);
channel.close();
window.close();

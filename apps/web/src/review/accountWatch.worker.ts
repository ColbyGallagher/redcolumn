// The clock of review/accountWatch.ts, apart from the page so that it keeps time in the background.
// It only ticks, and takes no messages: a tick that is not wanted is dropped by the page.
const ACCOUNT_CHECK_MS = 5000;
setInterval(() => self.postMessage(null), ACCOUNT_CHECK_MS);

// The clock of review/accountWatch.ts, apart from the page so that it keeps time in the background.
self.onmessage = (e: MessageEvent<number>) => void setTimeout(() => self.postMessage(null), e.data);

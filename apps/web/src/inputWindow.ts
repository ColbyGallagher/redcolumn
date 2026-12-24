/**
 * Which of the app's windows the person last used. The app's code runs in the main window, but a
 * pop-out (the Markups list, a document's second window) is where its menus must open, and browsers
 * only allow the clipboard and the file dialogs from the window that was just used.
 */
export type InputHost = 'app' | 'markups' | 'document';

let last: { host: InputHost; win: Window } | null = null;

export function noteInput(host: InputHost, win: Window | null | undefined) {
  if (win) last = { host, win };
}

export function inputHost(): InputHost {
  return last && !last.win.closed ? last.host : 'app';
}

export function inputWindow(): Window {
  return last && !last.win.closed ? last.win : window;
}

/** Opens a file input's dialog. From a second window it is asked there, and the picked files handed to the input. */
export function clickFileInput(input: HTMLInputElement | null) {
  if (!input) return;
  const win = inputWindow();
  if (win === window) return input.click();
  const proxy = win.document.createElement('input');
  proxy.type = 'file';
  proxy.accept = input.accept;
  proxy.multiple = input.multiple;
  proxy.addEventListener('change', () => {
    input.files = proxy.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  proxy.click();
}

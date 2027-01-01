// A line for screen readers only, in one place that is always on the page, so that it is read however
// the view it speaks of is redrawn.
let region: HTMLElement | null = null;

export function say(text: string): void {
  if (!region?.isConnected) {
    region = document.createElement('div');
    region.setAttribute('role', 'status');
    region.className = 'said';
    region.dataset.testid = 'said';
    document.body.append(region);
  }
  const at = region;
  at.textContent = '';
  setTimeout(() => (at.textContent = text), 50);
}

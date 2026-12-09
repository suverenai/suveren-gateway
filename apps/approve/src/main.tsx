// The app's start. The real start is boot.tsx; it is loaded here so that a wrong Authority Server address on the page (config.ts throws)
// is shown to the person as plain text (no inline style: the CSP forbids it) instead of an empty white page. No server is guessed in its place.
import('./boot').catch((e: unknown) => {
  const root = document.getElementById('root');
  if (!root) return;
  const p = document.createElement('p');
  p.setAttribute('role', 'alert');
  p.textContent = e instanceof Error ? e.message : 'The app could not start.';
  root.replaceChildren(p);
});

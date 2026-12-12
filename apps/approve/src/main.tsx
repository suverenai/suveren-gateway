// The app's start. The real start is boot.tsx; it is loaded here so that a wrong Authority Server address on the page (config.ts throws)
// is shown to the person as plain text (no inline style: the CSP forbids it) instead of an empty white page. No server is guessed in its place.
import('./boot').catch((e: unknown) => {
  const root = document.getElementById('root');
  if (!root) return;
  const p = document.createElement('p');
  p.setAttribute('role', 'alert');
  // The technical reason is for IT, in the browser console; the person gets one plain sentence.
  console.error(e);
  const wrongAddress = e instanceof Error && e.message.includes('suveren-as-url');
  p.textContent = wrongAddress
    ? 'The app cannot start because its server address is not set up correctly. Contact your administrator.'
    : 'The app could not start.';
  root.replaceChildren(p);
});

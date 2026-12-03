// Decision D6 (console batch 6): put the reader's pinned theme on <html> before the first paint,
// so a dark console never flashes light while the bundle loads. A plain same-origin script in
// <head>: the console's CSP (`script-src 'self'`) forbids inline ones. No attribute means "follow
// the system" — `styles/tokens.css` then reads `prefers-color-scheme`. The storage key is
// `THEME_STORAGE_KEY` in `src/lib/theme.ts`; keep the two in step.
try {
  const theme = window.localStorage.getItem('nexttime.theme');
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.setAttribute('data-theme', theme);
  }
} catch {
  // Storage refused (a private window): follow the system.
}

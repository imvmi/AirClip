/* Applies the saved colour theme before first paint. Loaded synchronously in <head> on every page.
   "system" (default) leaves the choice to prefers-color-scheme; "light" / "dark" pin it. */
(() => {
  const KEY = 'airclip-theme';
  const COLORS = { light: '#f5f4f2', dark: '#121110' };
  const root = document.documentElement;
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  const read = () => { try { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; } };
  function apply(choice) {
    if (choice === 'light' || choice === 'dark') root.dataset.theme = choice; else delete root.dataset.theme;
    const effective = choice === 'system' ? (media?.matches ? 'dark' : 'light') : choice;
    // Browser chrome colour follows the page, not only the system setting.
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = COLORS[effective];
  }
  function set(choice) {
    try { if (choice === 'system') localStorage.removeItem(KEY); else localStorage.setItem(KEY, choice); } catch { /* Private mode: apply for this page only. */ }
    apply(choice);
  }
  apply(read());
  media?.addEventListener?.('change', () => apply(read()));
  document.addEventListener('DOMContentLoaded', () => apply(read()));
  globalThis.AirClipTheme = { get: read, set };
})();

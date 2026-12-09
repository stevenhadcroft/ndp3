// Anonymous usage analytics via Aptabase (initialised in electron/src/main.js).
// Only works in the desktop app; a no-op in the browser build.
//
// Event props must be strings or numbers. NEVER include personal data:
// no names, emails, licence keys, project names or anything about a child.
export const track = (eventName, props) => {
  try {
    window.electronAPI?.trackEvent?.(eventName, props);
  } catch {
    // analytics must never break the app
  }
};

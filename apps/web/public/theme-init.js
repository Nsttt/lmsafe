// Apply the saved theme before first paint. A same-origin file (not an inline
// script) so the server's Content-Security-Policy (script-src 'self') allows it.
(() => {
  let pref = "system";
  try {
    pref = localStorage.getItem("lmsafe-theme") || "system";
  } catch {
    // Storage is blocked (private mode, sandboxed frame): follow the system theme.
  }
  const dark =
    pref === "dark" ||
    (pref === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();

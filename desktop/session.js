/**
 * Companion Desktop — Session Watcher
 *
 * Monitors renderer connectivity.
 * Injects a small script into the renderer after navigation to:
 *   - Report online/offline connectivity changes
 *   - Listen for tray-driven Nikki visibility and pause commands
 *
 * This runs entirely via webContents.executeJavaScript — no extra
 * files need to be loaded in the renderer. The preload script provides
 * the IPC bridge; this module drives the renderer-side listeners.
 */

class SessionWatcher {
  /**
   * @param {import('electron').BrowserWindow | null} mainWindow
   */
  constructor(mainWindow) {
    this.mainWindow = mainWindow;

    if (mainWindow) {
      // Inject watchers after each navigation (page load / SPA route change).
      mainWindow.webContents.on("did-finish-load", () => {
        this._injectWatchers();
      });

      // Also inject on DOM ready for faster initial setup.
      mainWindow.webContents.on("dom-ready", () => {
        this._injectWatchers();
      });
    }
  }

  /**
   * Inject a one-time script into the renderer that sets up:
   *   1. Online/offline event listeners
   *   2. Firebase auth state observer (polls for Firebase auth object)
   *   3. Tray command listeners (Nikki visibility, pause)
   */
  _injectWatchers() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    // Firebase AuthContext and DesktopBridge are the source of truth for auth.
    // A generic API 401 can mean a permission or backend problem and must never
    // be interpreted here as a Firebase sign-out. Keep only connectivity sync.
    const script = "(function() { if (window.__companionDesktopOnlineWatcher) return; window.__companionDesktopOnlineWatcher = true; const desktop = window.companionDesktop; if (!desktop) return; const reportOnline = () => desktop.reportOnlineStatus(navigator.onLine); window.addEventListener('online', reportOnline); window.addEventListener('offline', reportOnline); reportOnline(); })();";

    this.mainWindow.webContents.executeJavaScript(script).catch(() => {
      // The page may be navigating; DesktopBridge installs the same listener.
    });
  }

  /**
   * Update the window reference (e.g. if window is recreated).
   * @param {import('electron').BrowserWindow} newWindow
   */
  setWindow(newWindow) {
    this.mainWindow = newWindow;
    if (newWindow) {
      newWindow.webContents.on("did-finish-load", () => {
        this._injectWatchers();
      });
    }
  }
}

module.exports = { SessionWatcher };

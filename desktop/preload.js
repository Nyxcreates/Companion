/**
 * Companion Desktop — Preload Script
 *
 * Runs in a sandboxed renderer context with contextIsolation enabled.
 * Exposes a minimal, safe API to the web page via window.companionDesktop.
 *
 * Security:
 *  - No nodeIntegration.
 *  - contextIsolation = true.
 *  - Only explicitly allowed IPC channels are bridged.
 */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("companionDesktop", {
  /**
   * Whether we're running inside the Electron desktop shell.
   * The web app can check `window.companionDesktop?.isDesktop` to adapt UI.
   */
  isDesktop: true,

  /**
   * Report the current Firebase auth state to the main process.
   * @param {{ authenticated: boolean, uid?: string }} state
   */
  reportAuthState: (state) => {
    ipcRenderer.send("companion:auth-state", {
      authenticated: Boolean(state?.authenticated),
      uid: state?.uid || null,
    });
  },

  /** Send the short-lived Firebase ID token to the main process for authenticated polling. */
  reportAuthToken: (token) => {
    ipcRenderer.send("companion:auth-token", typeof token === "string" ? token : null);
  },

  /** Listen for a main-process request to immediately refresh Firebase's ID token. */
  onAuthTokenRefreshRequest: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("companion:refresh-auth-token", handler);
    return () => ipcRenderer.removeListener("companion:refresh-auth-token", handler);
  },

  /**
   * Report online/offline connectivity to the main process.
   * @param {boolean} isOnline
   */
  reportOnlineStatus: (isOnline) => {
    ipcRenderer.send("companion:online-status", Boolean(isOnline));
  },

  /** Check production backend reachability from Electron's network session. */
  checkBackendHealth: () => ipcRenderer.invoke("companion:check-backend-health"),

  /**
   * Request a window action from the main process.
   * @param {"minimize" | "hide" | "close"} action
   */
  windowAction: (action) => {
    const allowed = ["minimize", "hide", "close"];
    if (allowed.includes(action)) {
      ipcRenderer.send("companion:window-action", action);
    }
  },

  /**
   * Listen for Nikki visibility toggle from tray menu.
   * @param {(visible: boolean) => void} callback
   * @returns {() => void} unsubscribe function
   */
  onNikkiVisibility: (callback) => {
    const handler = (_event, visible) => callback(visible);
    ipcRenderer.on("companion:nikki-visibility", handler);
    return () => ipcRenderer.removeListener("companion:nikki-visibility", handler);
  },

  /**
   * Listen for Nikki pause/resume from tray menu.
   * @param {(paused: boolean) => void} callback
   * @returns {() => void} unsubscribe function
   */
  onNikkiPause: (callback) => {
    const handler = (_event, paused) => callback(paused);
    ipcRenderer.on("companion:nikki-pause", handler);
    return () => ipcRenderer.removeListener("companion:nikki-pause", handler);
  },

  // ── Part 5C: Floating Nikki Overlay IPC ────────────────────────────────────

  /** Resize the floating window to the rendered avatar and bubble bounds. */
  setFloatingContentSize: (width, height) => {
    if (Number.isFinite(width) && Number.isFinite(height)) {
      ipcRenderer.send("companion:floating-content-size", { width, height });
    }
  },
  beginFloatingMove: (screenX, screenY) => ipcRenderer.send("companion:floating-move-start", { screenX, screenY }),
  finishFloatingMove: () => ipcRenderer.send("companion:floating-move-end"),
  onNotificationWarning: (callback) => {
    const handler = (_event, message) => callback(String(message || "Windows notification could not be shown."));
    ipcRenderer.on("companion:notification-warning", handler);
    return () => ipcRenderer.removeListener("companion:notification-warning", handler);
  },

  /**
   * Move the floating Nikki window by (dx, dy) pixels.
   * @param {number} dx
   * @param {number} dy
   */
  moveFloatingWindow: (dx, dy) => {
    if (typeof dx === "number" && typeof dy === "number") {
      ipcRenderer.send("companion:floating-move", { dx, dy });
    }
  },

  /**
   * Minimize or expand the floating Nikki overlay.
   * @param {boolean} minimized
   */
  setFloatingMinimized: (minimized) => {
    ipcRenderer.send("companion:floating-minimized", Boolean(minimized));
  },

  /**
   * Hide the floating Nikki overlay (user-controlled visibility).
   */
  hideFloatingNikki: () => {
    ipcRenderer.send("companion:floating-hide");
  },

  /** Allow a snoozed reminder with the same stable key to be delivered again. */
  releaseFloatingReminder: (key) => {
    if (typeof key === "string" && key.length > 0) {
      ipcRenderer.send("companion:floating-reminder-snoozed", key);
    }
  },

  /** Perform a reminder bubble action (talk, doing, snooze, dismiss) via the main process. */
  performFloatingAction: (payload) => ipcRenderer.invoke("companion:floating-action", payload),

  /**
   * Open the main Companion conversation window (optionally focused on a conversation or nudge).
   * @param {string | { conversationId?: string, nudgeId?: string }} [payload]
   */
  openMainConversation: (payload) => {
    const normalized =
      typeof payload === "string"
        ? { nudgeId: payload, conversationId: null, loginRequired: false }
        : {
            conversationId: typeof payload?.conversationId === "string" ? payload.conversationId : null,
            nudgeId: typeof payload?.nudgeId === "string" ? payload.nudgeId : null,
            path: typeof payload?.path === "string" ? payload.path : null,
            loginRequired: Boolean(payload?.loginRequired),
          };
    return ipcRenderer.invoke("companion:open-conversation", normalized);
  },

  /**
   * Read desktop-specific settings (autoLaunch, floatingVisible).
   */
  getDesktopSettings: () => ipcRenderer.invoke("companion:get-desktop-settings"),

  /**
   * Update desktop-specific settings (autoLaunch, floatingVisible).
   */
  setDesktopSettings: (settings) => ipcRenderer.invoke("companion:set-desktop-settings", settings),

  /**
   * Listen for main-process requests to open a specific conversationId.
   * @param {(conversationId: string) => void} callback
   * @returns {() => void} unsubscribe function
   */
  onOpenConversationId: (callback) => {
    const handler = (_event, conversationId) => callback(conversationId);
    ipcRenderer.on("companion:open-conversation-id", handler);
    return () => ipcRenderer.removeListener("companion:open-conversation-id", handler);
  },

  /**
   * Forward a meaningful nudge from the main app to the floating Nikki overlay.
   * @param {object} nudge
   */
  forwardNudgeToFloating: (nudge) => {
    if (nudge && typeof nudge === "object") {
      ipcRenderer.send("companion:floating-nudge-forward", nudge);
    }
  },

  /**
   * Listen for nudges pushed to the floating Nikki overlay.
   * @param {(nudge: object) => void} callback
   * @returns {() => void} unsubscribe function
   */
  onFloatingNudge: (callback) => {
    const handler = (_event, nudge) => callback(nudge);
    ipcRenderer.on("companion:floating-nudge", handler);
    return () => ipcRenderer.removeListener("companion:floating-nudge", handler);
  },

  /**
   * Listen for floating overlay state updates (minimized, paused, dnd, etc.).
   * @param {(state: object) => void} callback
   * @returns {() => void} unsubscribe function
   */
  onFloatingState: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on("companion:floating-state", handler);
    return () => ipcRenderer.removeListener("companion:floating-state", handler);
  },

  /** Listen for autonomous presence transitions (IDLE_HIDDEN, ENTERING, VISIBLE, INTERACTING, EXITING, SNOOZED, DND). */
  onFloatingPresence: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("companion:floating-presence", handler);
    return () => ipcRenderer.removeListener("companion:floating-presence", handler);
  },

  /** Report whether the user is actively interacting with Nikki so auto-hide pauses. */
  setFloatingInteracting: (active) => {
    ipcRenderer.send("companion:floating-interacting", Boolean(active));
  },

  /** Acknowledge to main process that the floating renderer actually displayed a bubble. */
  reportFloatingDisplayed: (payload) => {
    ipcRenderer.send("companion:floating-displayed", payload || {});
  },

  /** Listen for decoupled character movement/animation updates (idle, walk, wave, sit, sleep, react, celebrate). */
  onCharacterState: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("companion:character-state", handler);
    return () => ipcRenderer.removeListener("companion:character-state", handler);
  },

  /** Receive sanitized character SVG asset updates when switching characters. */
  onCharacterAsset: (callback) => {
    const handler = (_event, asset) => callback(asset);
    ipcRenderer.on("companion:character-asset", handler);
    return () => ipcRenderer.removeListener("companion:character-asset", handler);
  },

  /** Fetch the currently selected sanitized character SVG asset from main process. */
  requestCharacterAsset: () => ipcRenderer.invoke("companion:get-character-asset"),

  /**
   * Listen for local powerMonitor long-session triggers (opt-in, off by default).
   * @param {(payload: { activeMinutes: number }) => void} callback
   * @returns {() => void} unsubscribe function
   */
  onLongSessionTrigger: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("companion:long-session-trigger", handler);
    return () => ipcRenderer.removeListener("companion:long-session-trigger", handler);
  },
});

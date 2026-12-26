/**
 * Companion Desktop — Electron Main Process
 *
 * Wraps the Companion web app in a native desktop window.
 * When the user closes the window, the app hides to the system tray
 * instead of quitting, keeping Nikki's background process alive.
 *
 * Key behaviours:
 *  1. Single-instance lock — prevents duplicate processes.
 *  2. Window close → hide to tray (not quit).
 *  3. Tray menu: Open | Show/Hide Nikki | Pause | Resume | Exit.
 *  4. IPC bridge for auth-state, session-expiry, and online/offline.
 *  5. Graceful shutdown on Windows logoff / restart.
 */

const electron = require("electron");
const path = require("path");

// If launched from an IDE terminal with ELECTRON_RUN_AS_NODE=1 (or via `node main.js`),
// `require("electron")` resolves to the binary path string instead of the Electron API.
// Re-spawn cleanly with ELECTRON_RUN_AS_NODE deleted so Electron starts in GUI mode.
if (typeof electron === "string" || !electron.app) {
  const { spawn } = require("child_process");
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  const electronBin =
    typeof electron === "string"
      ? electron
      : path.join(__dirname, "node_modules", "electron", "dist", "electron.exe");
  const child = spawn(electronBin, [__dirname, ...process.argv.slice(2)], {
    env: cleanEnv,
    stdio: "inherit",
    windowsHide: false,
  });
  child.on("exit", (code) => process.exit(code ?? 0));
  return;
}

const { app, BrowserWindow, ipcMain, Menu, nativeImage, Notification, powerMonitor, session, shell } = electron;
const { TrayManager } = require("./tray");
const { SessionWatcher } = require("./session");
const { FloatingManager } = require("./floating");
const { FullscreenDetector } = require("./fullscreen");
const { LocalSessionMonitor } = require("./sessionMonitor");
const { ActivityMonitor } = require("./activityMonitor");
const { PersonalityEngine } = require("./personalityEngine");
const { CharacterRegistry } = require("./characterRegistry");

// Packaged builds do not have a console. Keep a small diagnostic log in userData.
const fs = require("fs");
let logStream = null;
function log(level, ...args) {
  const line = `[${new Date().toISOString()}] [${level}] ${args.map((value) => {
    if (value instanceof Error) return `${value.message}\n${value.stack || ""}`;
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch { return String(value); }
  }).join(" ")}\n`;
  try {
    if (!logStream) {
      const logDir = path.join(app.getPath("userData"), "logs");
      fs.mkdirSync(logDir, { recursive: true });
      logStream = fs.createWriteStream(path.join(logDir, "main.log"), { flags: "a" });
    }
    logStream.write(line);
  } catch {}
}
console.log = (...args) => log("INFO", ...args);
console.warn = (...args) => log("WARN", ...args);
console.error = (...args) => log("ERROR", ...args);
const QUIET_IPC_CHANNELS = new Set([
  "companion:floating-move",
  "companion:floating-content-size",
  "companion:floating-interacting",
]);
const autonomousDiag = {
  engineRunning: false,
  authReady: false,
  lastContextRetrievalAt: null,
  lastDecisionAt: null,
  lastDecisionReason: null,
  lastPresenceReceivedAt: null,
  lastRendererDisplayedAt: null,
  lastDisplayedId: null,
};
const rawIpcOn = ipcMain.on.bind(ipcMain);
ipcMain.on = (channel, listener) => rawIpcOn(channel, (event, ...args) => {
  if (!QUIET_IPC_CHANNELS.has(channel)) {
    log("IPC", channel);
  }
  return listener(event, ...args);
});
const rawIpcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => rawIpcHandle(channel, (event, ...args) => {
  log("IPC invoke", channel);
  return listener(event, ...args);
});
process.on("uncaughtException", (error) => log("FATAL", error));
process.on("unhandledRejection", (error) => log("REJECTION", error));

// Keep the development and installed builds on the same single-instance identity.
app.setName("Companion");

// ── Configuration ────────────────────────────────────────────────────────────

/** Installed builds always use the production app; a local server is only selected explicitly. */
let COMPANION_URL =
  process.env.COMPANION_URL || "https://companion-app-pied-chi.vercel.app";

async function resolveCompanionUrl() {
  if (process.env.COMPANION_URL) {
    return process.env.COMPANION_URL;
  }
  const prodUrl = "https://companion-app-pied-chi.vercel.app";
  try {
    const res = await fetch(`${prodUrl}/api/health`, {
      method: "GET",
      signal: AbortSignal.timeout(8000),
    });
    log("HEALTH", "startup probe", { url: `${prodUrl}/api/health`, status: res.status });
  } catch (error) {
    log("HEALTH", "startup probe failed; keeping production URL and retrying in renderer", {
      url: `${prodUrl}/api/health`, error: error instanceof Error ? error.message : String(error),
    });
  }
  return prodUrl;
}

/** Minimum window dimensions */
const MIN_WIDTH = 420;
const MIN_HEIGHT = 640;

// ── Single-instance lock ─────────────────────────────────────────────────────

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another instance is already running — focus it and quit this one.
  app.quit();
  return;
}

// Match electron-builder appId so Windows 10/11 toast notifications & shortcuts work properly
if (process.platform === "win32" && typeof app.setAppUserModelId === "function") {
  app.setAppUserModelId("com.companion.nikki");
  log("APP", "setAppUserModelId before ready", "com.companion.nikki");
}

// ── State ────────────────────────────────────────────────────────────────────

/** @type {BrowserWindow | null} */
let mainWindow = null;
let pendingMainNavigation = null;

/** @type {TrayManager | null} */
let trayManager = null;

/** @type {SessionWatcher | null} */
let sessionWatcher = null;

/** @type {FloatingManager | null} */
let floatingManager = null;

/** @type {FullscreenDetector | null} */
let fullscreenDetector = null;
/** @type {ActivityMonitor | null} */
let activityMonitor = null;
/** @type {PersonalityEngine | null} */
let personalityEngine = null;
/** @type {CharacterRegistry | null} */
let characterRegistry = null;

/** @type {LocalSessionMonitor | null} */
let localSessionMonitor = null;
let desktopIdToken = null;
let desktopPollTimer = null;
let casualInitiativeTimer = null;
let desktopPollInFlight = false;
let desktopPollRetryAfterFlight = false;
let desktopNotificationStore = null;
let lastDesktopPollErrorAt = 0;
let lastDesktopEvaluateAt = 0;
let lastTokenRefreshRequestAt = 0;
const DESKTOP_POLL_INTERVAL_MS = 30_000;
const DESKTOP_EVALUATE_INTERVAL_MS = 3 * 60_000;
const CASUAL_INITIATIVE_CHECK_MS = 5 * 60_000;
const STALE_CONTEXTUAL_MAX_AGE_MS = 2 * 60 * 60_000;

/** Whether the user genuinely chose "Exit Companion" (vs. window close). */
let isQuitting = false;
let focusNikkiAfterStartup = false;
const isStartupLaunch =
  process.argv.includes("--startup") || process.argv.includes("--hidden");

/** Whether Nikki overlay is currently shown in the renderer. */
let nikkiVisible = true;

/** Whether Nikki is paused (proactive nudges suppressed). */
let nikkiPaused = false;

function createDesktopNotificationStore() {
  try {
    const Store = require("electron-store");
    return new Store({ name: "companion-notifications", defaults: { shownKeys: {} } });
  } catch {
    return { get: (_key, fallback) => fallback, set: () => {} };
  }
}

function claimDesktopNotificationKey(key) {
  if (!key || !desktopNotificationStore) return false;
  const shown = desktopNotificationStore.get("shownKeys", {}) || {};
  if (shown[key]) return false;
  shown[key] = Date.now();
  desktopNotificationStore.set("shownKeys", shown);
  return true;
}

function releaseDesktopNotificationKey(key) {
  if (!key || !desktopNotificationStore) return;
  const shown = desktopNotificationStore.get("shownKeys", {}) || {};
  if (!Object.prototype.hasOwnProperty.call(shown, key)) return;
  delete shown[key];
  desktopNotificationStore.set("shownKeys", shown);
  log("NOTIFICATION", "released snoozed reminder key", key);
}

function authHeaders(extra = {}) {
  return { ...extra, ...(desktopIdToken ? { Authorization: `Bearer ${desktopIdToken}` } : {}) };
}

let lastAuthTokenRefreshRequestAt = 0;
function requestDesktopAuthTokenRefresh() {
  const now = Date.now();
  if (now - lastAuthTokenRefreshRequestAt < 3000) return;
  lastAuthTokenRefreshRequestAt = now;
  for (const window of [mainWindow, floatingManager?.window]) {
    if (window && !window.isDestroyed()) {
      window.webContents.send("companion:refresh-auth-token");
    }
  }
}

async function desktopApiRequest(route, options = {}) {
  const companionSession = session.fromPartition("persist:companion");
  const response = await companionSession.fetch(`${COMPANION_URL.replace(/\/$/, "")}${route}`, {
    credentials: "include",
    ...options,
    headers: authHeaders(options.headers || {}),
  });
  if (response.status === 401) {
    desktopIdToken = null;
    log("AUTH", "Protected API rejected the desktop token; requesting a forced Firebase refresh.", route);
    requestDesktopAuthTokenRefresh();
  }
  return response;
}

async function performDesktopNotificationAction(item, action) {
  try {
    log("NOTIFICATION", "action", action, { kind: item.kind, key: item.stableKey || item.uniqueKey || item.id });
    if (item.kind === "nudge") {
      const token = action === "done" ? item.doneToken : item.snoozeToken;
      if (token) {
        const response = await desktopApiRequest("/api/nikki/nudge/action-token", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
        });
        if (!response.ok) throw new Error(`Nudge action returned HTTP ${response.status}`);
      }
      if (action === "snooze") releaseDesktopNotificationKey(String(item.stableKey || item.uniqueKey || item.id || ""));
      return;
    }
    if (item.kind === "timetable") {
      const response = await desktopApiRequest("/api/nikki/nudge/action", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: action === "done" ? "done" : "snooze", trigger: "timetable_unstarted", minutes: 15, metadata: { uniqueKey: item.uniqueKey } }),
      });
      if (!response.ok) throw new Error(`Timetable action returned HTTP ${response.status}`);
      if (action === "snooze") releaseDesktopNotificationKey(String(item.stableKey || item.uniqueKey || item.id || ""));
      return;
    }
    const response = await desktopApiRequest("/api/notifications", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: action === "done" ? "dismiss" : "snooze", notificationId: item.notificationId, minutes: 15 }),
    });
    if (!response.ok) throw new Error(`Notification action returned HTTP ${response.status}`);
    if (action === "snooze") releaseDesktopNotificationKey(String(item.stableKey || item.uniqueKey || item.id || ""));
  } catch (error) {
    console.warn("[Desktop Notifications] Could not apply notification action:", error instanceof Error ? error.message : "unknown error");
  }
}

function openDesktopNotification(item) {
  if (item.kind === "nudge") {
    bringNikkiToFront();
    if (floatingManager?.window && !floatingManager.window.isDestroyed()) {
      floatingManager.window.webContents.send("companion:floating-nudge", {
        id: item.id, trigger: item.trigger, message: item.body, pose: "speaking",
        metadata: { ...(item.metadata || {}), idempotencyKey: item.stableKey, doneToken: item.doneToken, snoozeToken: item.snoozeToken },
      });
    }
    return;
  }
  try {
    const target = new URL(item.url || "/dashboard", COMPANION_URL);
    if (target.origin !== new URL(COMPANION_URL).origin) throw new Error("Cross-origin notification URL rejected");
    showWindow();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(target.href);
  } catch (error) {
    console.warn("[Desktop Notifications] Invalid notification URL:", error instanceof Error ? error.message : "unknown error");
    showWindow();
  }
}

function showDesktopNotification(item) {
  if (!Notification.isSupported()) {
    log("NOTIFICATION", "Notification.isSupported()=false");
    showNotificationWarning("Windows notifications are unavailable. Check Windows Settings → System → Notifications.");
    return;
  }
  log("NOTIFICATION", "Notification.isSupported()=true", { title: item.title || "Nikki", kind: item.kind });
  const toast = new Notification({
    title: item.title || "Nikki",
    body: item.body || "Nikki has a check-in for you.",
    icon: path.join(__dirname, "icons", "icon-256.png"),
    silent: false,
    timeoutType: "default",
    actions: item.kind === "test" ? [] : [
      { type: "button", text: "Done" },
      { type: "button", text: "Snooze 15 min" },
      { type: "button", text: "Open" },
    ],
  });
  let shown = false;
  const visibilityTimer = setTimeout(() => {
    if (!shown) {
      log("NOTIFICATION", "No show event within 5 seconds; Windows notification settings, Focus Assist, or Do Not Disturb may be blocking it.");
      showNotificationWarning("Windows may be blocking notifications. Check Windows Settings → System → Notifications, including Focus Assist / Do Not Disturb.");
    }
  }, 5000);
  visibilityTimer.unref?.();
  toast.on("show", () => { shown = true; clearTimeout(visibilityTimer); });
  toast.on("failed", (_event, error) => {
    clearTimeout(visibilityTimer);
    log("NOTIFICATION", "failed", error || "unknown error");
    showNotificationWarning("Windows could not show this notification. Check Windows Settings → System → Notifications.");
  });
  toast.on("show", () => log("NOTIFICATION", "show event", { title: item.title || "Nikki", kind: item.kind }));
  toast.on("click", () => { log("NOTIFICATION", "click", { kind: item.kind }); openDesktopNotification(item); });
  toast.on("action", (_event, actionIndex) => {
    log("NOTIFICATION", "action button", actionIndex, { kind: item.kind });
    if (actionIndex === 0) void performDesktopNotificationAction(item, "done");
    else if (actionIndex === 1) void performDesktopNotificationAction(item, "snooze");
    else if (actionIndex === 2) openDesktopNotification(item);
  });
  try {
    const windowsSubmittedAt = new Date().toISOString();
    toast.show();
    const createdMs = item.createdAt ? Date.parse(item.createdAt) : NaN;
    const scheduledMs = item.scheduledFor ? Date.parse(item.scheduledFor) : NaN;
    const submittedMs = Date.parse(windowsSubmittedAt);
    log("NOTIFICATION_TRACE", {
      id: item.notificationId || item.id || null,
      kind: item.kind,
      scheduledFor: item.scheduledFor || null,
      createdAt: item.createdAt || null,
      schedulerExecutedAt: item.schedulerExecutedAt || null,
      desktopRetrievedAt: item.desktopRetrievedAt || null,
      windowsSubmittedAt,
      latencyFromCreatedMs: Number.isFinite(createdMs) ? submittedMs - createdMs : null,
      latencyFromScheduledMs: Number.isFinite(scheduledMs) ? submittedMs - scheduledMs : null,
    });
    log("NOTIFICATION", "show() called");
  }
  catch (error) { log("NOTIFICATION", "show() threw", error); showNotificationWarning("Windows could not show this notification. Check Windows Settings → System → Notifications."); }
}

function showNotificationWarning(message) {
  log("NOTIFICATION", "in-app warning", message);
  try {
    floatingManager?.window?.webContents?.send("companion:notification-warning", message);
    if (trayManager) trayManager.showBalloon("Companion notifications blocked", "Check Windows Settings → System → Notifications.");
  } catch (error) { log("NOTIFICATION", "Could not display in-app warning", error); }
}

function showTestNativeNotification() {
  log("TRAY", "Send test notification selected");
  showDesktopNotification({ kind: "test", title: "Companion test notification", body: "Windows native notifications are enabled.", url: "/dashboard" });
}

async function pollDesktopNotifications() {
  if (!Notification.isSupported() || desktopPollInFlight) return;
  if (!desktopIdToken) {
    if (Date.now() - lastTokenRefreshRequestAt >= 60_000) {
      lastTokenRefreshRequestAt = Date.now();
      requestDesktopAuthTokenRefresh();
    }
    return;
  }
  if (nikkiPaused || floatingManager?.paused || floatingManager?.dnd) return;
  desktopPollInFlight = true;
  try {
    const response = await desktopApiRequest("/api/nikki/pending", { method: "GET" });
    const desktopRetrievedAt = new Date().toISOString();
    if (response.status === 401) {
      console.warn("[Desktop Notifications] Pending request rejected; retrying after Firebase token refresh.");
      return;
    }
    if (!response.ok) throw new Error(`Pending notification request returned HTTP ${response.status}`);
    const result = await response.json();
    let item = result?.data;

    // If no pre-queued notification is pending, periodically evaluate live timetable/tasks/goals.
    if (!item?.stableKey && Date.now() - lastDesktopEvaluateAt >= DESKTOP_EVALUATE_INTERVAL_MS) {
      lastDesktopEvaluateAt = Date.now();
      const params = new URLSearchParams({
        evaluate: "1",
        debug: "1",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      });
      const actCtx = activityMonitor && activityMonitor.enabled ? activityMonitor.getContext() : null;
      if (actCtx) {
        params.set("activityCategory", actCtx.category);
        params.set("activityMinutes", String(actCtx.durationMinutes));
        params.set("idleSeconds", String(actCtx.idleSeconds));
      }
      const evalRes = await desktopApiRequest(`/api/nikki/nudge?${params.toString()}`, { method: "GET" });
      autonomousDiag.lastContextRetrievalAt = new Date().toISOString();
      if (evalRes.ok) {
        const evalJson = await evalRes.json().catch(() => ({}));
        const ev = evalJson?.data;
        autonomousDiag.lastDecisionAt = new Date().toISOString();
        autonomousDiag.lastDecisionReason = evalJson?.diag?.reason || (ev ? `speak:${ev.trigger}` : "no_eligible_nudge");
        log("AUTONOMOUS_DIAG", {
          engineRunning: autonomousDiag.engineRunning,
          authReady: Boolean(desktopIdToken),
          lastContextRetrievalAt: autonomousDiag.lastContextRetrievalAt,
          decision: evalJson?.diag?.decision || (ev ? "speak" : "suppressed"),
          reason: autonomousDiag.lastDecisionReason,
          presenceState: floatingManager?.presenceState || null,
          diag: evalJson?.diag || null,
        });
        if (ev?.id && ev?.message) {
          item = {
            kind: "nudge",
            id: ev.id,
            stableKey: ev.idempotencyKey || `nudge:${ev.id}`,
            trigger: ev.trigger || "general_checkin",
            title: "Nikki",
            body: ev.message,
            url: `/?openNikki=${ev.id}`,
            doneToken: ev.metadata?.doneToken,
            snoozeToken: ev.metadata?.snoozeToken,
            metadata: ev.metadata || {},
            scheduledFor: ev.createdAt || desktopRetrievedAt,
            createdAt: ev.createdAt || desktopRetrievedAt,
            schedulerExecutedAt: desktopRetrievedAt,
          };
        }
      }
    }

    if (!item?.stableKey) return;
    item.desktopRetrievedAt = desktopRetrievedAt;

    // Client-side defense in depth: skip stale contextual reminders (>2h old) so
    // yesterday's bedtime/sleep reminder never pops up the next afternoon.
    const refIso = item.scheduledFor || item.createdAt;
    const isTaskReminder =
      item.category === "task_deadline" ||
      item.category === "task_reminder" ||
      item.category === "upcoming_deadline";
    if (!isTaskReminder && refIso) {
      const ageMs = Date.now() - Date.parse(refIso);
      if (Number.isFinite(ageMs) && ageMs > STALE_CONTEXTUAL_MAX_AGE_MS) {
        log("NOTIFICATION_TRACE", { skippedStale: true, id: item.notificationId || item.id, kind: item.kind, refIso, ageMs });
        return;
      }
    }

    if (!claimDesktopNotificationKey(String(item.stableKey))) return;

    const nudge = {
      id: item.id,
      trigger: item.trigger || item.category || "general_checkin",
      message: item.body,
      pose: "speaking",
      metadata: {
        ...(item.metadata || {}),
        idempotencyKey: item.stableKey,
        doneToken: item.doneToken,
        snoozeToken: item.snoozeToken,
        reminderId: item.reminderId,
        uniqueKey: item.uniqueKey,
        notificationId: item.notificationId,
      },
    };
    if (floatingManager) {
      floatingManager.showNudge(nudge);
    }
    showDesktopNotification(item);
  } catch (error) {
    const now = Date.now();
    if (now - lastDesktopPollErrorAt > 5 * 60_000) {
      console.warn("[Desktop Notifications] Poll failed; will retry:", error instanceof Error ? error.message : "unknown error");
      lastDesktopPollErrorAt = now;
    }
  } finally {
    desktopPollInFlight = false;
    if (desktopPollRetryAfterFlight) {
      desktopPollRetryAfterFlight = false;
      void pollDesktopNotifications();
    }
  }
}

function runCasualCharacterInitiative() {
  const fm = floatingManager;
  if (!fm || !personalityEngine) return false;
  if (fm.suppressedByMainWindow || fm.paused || fm.dnd || fm._isDragging || fm._interacting) return false;
  if (fm.suppressedByFullscreen && !fm.allowOverFullscreen) return false;
  if (personalityEngine.isRespectingSpace() || personalityEngine.isInCooldown()) return false;

  const actCtx = activityMonitor && activityMonitor.enabled ? activityMonitor.getContext() : null;
  if (actCtx?.category === "meetings") return false;

  const localHour = new Date().getHours();
  const isActiveLateNight =
    (localHour >= 22 || localHour < 7) && (!actCtx || actCtx.idleSeconds < 180);

  const decision = personalityEngine.evaluateInitiative({
    dnd: fm.dnd,
    paused: fm.paused,
    inMeeting: actCtx?.category === "meetings",
    localHour,
    isActiveLateNight,
    needsMealCheck: localHour === 13 || localHour === 14 || localHour === 20 || localHour === 21,
  });
  if (!decision) return false;

  log("PERSONALITY", "autonomous initiative", {
    state: decision.personalityState,
    topic: decision.topic,
    pose: decision.pose,
  });
  if (decision.movementHint === "approach") {
    fm.movementEngine?.approach?.();
  }
  return fm.showNudge({
    id: `char-${Date.now()}`,
    trigger: decision.topic === "late_night" ? "late_night" : "general_checkin",
    message: decision.message,
    pose: decision.pose,
    metadata: {
      localCharacter: true,
      personalityState: decision.personalityState,
      topic: decision.topic,
    },
  });
}

function startDesktopNotificationPolling() {
  if (desktopPollTimer) clearInterval(desktopPollTimer);
  autonomousDiag.engineRunning = true;
  autonomousDiag.authReady = Boolean(desktopIdToken);
  desktopPollTimer = setInterval(() => void pollDesktopNotifications(), DESKTOP_POLL_INTERVAL_MS);
  desktopPollTimer.unref?.();

  // Production autonomous character loop — runs independently of the 90-minute
  // backend notification cooldown and requires NO test env variable.
  if (casualInitiativeTimer) clearInterval(casualInitiativeTimer);
  casualInitiativeTimer = setInterval(() => void runCasualCharacterInitiative(), CASUAL_INITIATIVE_CHECK_MS);
  casualInitiativeTimer.unref?.();

  // Optional dev-only runtime integration test: schedules an eligible contextual
  // check-in evaluation N ms after launch (e.g. NIKKI_TEST_CHECKIN_DELAY_MS=30000).
  const testDelayMs = Number(process.env.NIKKI_TEST_CHECKIN_DELAY_MS);
  if (!app.isPackaged && Number.isFinite(testDelayMs) && testDelayMs > 0) {
    log("DEV_TEST", `Scheduling contextual check-in test in ${testDelayMs}ms`);
    const devTimer = setTimeout(async () => {
      try {
        const fm = floatingManager;
        if (!fm || !personalityEngine || fm.suppressedByMainWindow || fm.paused || fm.dnd || fm._isDragging || fm._interacting || (fm.suppressedByFullscreen && !fm.allowOverFullscreen)) {
          log("DEV_TEST", "Blocked by current window or interruption settings");
          return;
        }
        // Isolated local fixture: exercises personality and presence, not backend scheduling.
        const fixture = new PersonalityEngine();
        const decision = fixture.evaluateInitiative({ localHour: 6, isActiveLateNight: true, ignoreCooldown: true });
        if (!decision) { log("DEV_TEST", "Personality returned no decision"); return; }
        const shown = fm.showNudge({ id: `dev-personality-${Date.now()}`, trigger: "late_night", message: decision.message, pose: decision.pose, metadata: { localCharacter: true, devTest: true } });
        log("DEV_TEST", "Local personality fixture result", { shown });
      } catch (err) {
        log("DEV_TEST", "Contextual check-in test error", err);
      }
    }, testDelayMs);
    devTimer.unref?.();
  }
  if (powerMonitor && typeof powerMonitor.on === "function") {
    const onWakeOrUnlock = (reason) => {
      log("POWER", `system ${reason}; refreshing token and reconciling pending notifications`);
      requestDesktopAuthTokenRefresh();
      const wakeTimer = setTimeout(() => {
        if (desktopPollInFlight) desktopPollRetryAfterFlight = true;
        else void pollDesktopNotifications();
      }, 3000);
      wakeTimer.unref?.();
    };
    powerMonitor.on("resume", () => onWakeOrUnlock("resume"));
    powerMonitor.on("unlock-screen", () => onWakeOrUnlock("unlock-screen"));
  }
  void pollDesktopNotifications();
}

// ── Window creation ──────────────────────────────────────────────────────────

function createMainWindow() {
  const iconPath = path.join(__dirname, "icons", "icon-256.png");
  let icon;
  try {
    icon = nativeImage.createFromPath(iconPath);
  } catch {
    icon = undefined;
  }

  const companionSession = session.fromPartition("persist:companion");
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: "Companion",
    icon,
    show: false, // Show after content loads to avoid flash
    backgroundColor: "#0b0b1e",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      // ── Task 3: Share Firebase session with the floating window so the user
      //   only needs to sign in once. Both windows use persist:companion.
      partition: "persist:companion",
      session: companionSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  log("WINDOW", "main created", mainWindow.getBounds());
  mainWindow.on("move", () => log("WINDOW", "main bounds", mainWindow?.getBounds()));
  mainWindow.on("resize", () => log("WINDOW", "main bounds", mainWindow?.getBounds()));
  mainWindow.webContents.on("console-message", (_event, level, message, line, sourceId) => log("RENDERER", { level, message, line, sourceId }));

  if (typeof mainWindow.removeMenu === "function") {
    mainWindow.removeMenu();
  }

  mainWindow.loadURL(COMPANION_URL);

  mainWindow.webContents.on("did-fail-load", (_event, errorCode) => {
    if (isQuitting || errorCode === -3) return;
    const safeUrl = JSON.stringify(COMPANION_URL);
    const retryHtml = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0b0b1e;color:#f8fafc;font-family:"Segoe UI",system-ui,sans-serif;gap:12px}button{padding:10px 20px;border-radius:999px;border:1px solid rgba(167,139,250,.6);background:rgba(167,139,250,.22);color:#fff;cursor:pointer;font-size:14px}button:hover{background:rgba(167,139,250,.38)}</style></head><body><h2>Couldn't connect to Companion</h2><p style="opacity:.75;font-size:13px">Check your internet connection and try again.</p><button id="retry" type="button">Retry</button><script>document.getElementById("retry").addEventListener("click",function(){window.location.href=${safeUrl};});</script></body></html>`;
    mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(retryHtml)}`);
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        const current = mainWindow.webContents.getURL() || "";
        if (current.startsWith("data:") || current === "") {
          mainWindow.loadURL(COMPANION_URL);
        }
      }
    }, 10_000);
  });

  // Show main window on ready-to-show only on normal launch (never on --startup login launch).
  mainWindow.once("ready-to-show", () => {
    log("WINDOW", "main ready-to-show", mainWindow?.getBounds());
    if (!isStartupLaunch && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
    syncFloatingWithMainWindow();
  });

  // Coordinate Floating Nikki visibility with the main Companion window lifecycle.
  mainWindow.on("show", () => syncFloatingWithMainWindow());
  mainWindow.on("restore", () => syncFloatingWithMainWindow());
  mainWindow.on("minimize", () => syncFloatingWithMainWindow());
  mainWindow.on("hide", () => syncFloatingWithMainWindow());

  // ── Hide on close (instead of quit) ──────────────────────────────────────
  mainWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      syncFloatingWithMainWindow();

      // On first hide, show a balloon so the user knows where the app went.
      if (trayManager && !trayManager.hasShownBalloon) {
        trayManager.showBalloon(
          "Companion is still running",
          "Nikki is in the system tray. Right-click the icon for options."
        );
        trayManager.hasShownBalloon = true;
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    syncFloatingWithMainWindow();
  });

  return mainWindow;
}

// ── App lifecycle ────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  // Remove default File/Edit/View/Window/Help menu bar from all windows
  if (typeof Menu?.setApplicationMenu === "function") {
    Menu.setApplicationMenu(null);
  }
  // Initialize shared persistent session for Firebase Auth IndexedDB
  if (typeof session?.fromPartition === "function") {
    session.fromPartition("persist:companion");
  }

  COMPANION_URL = await resolveCompanionUrl();

  // Set up floating Nikki overlay (Part 5C)
  fullscreenDetector = new FullscreenDetector();
  floatingManager = new FloatingManager({
    baseUrl: COMPANION_URL,
    fullscreenDetector,
    autonomousPresence: true,
    onStateChange: () => {
      if (trayManager) trayManager.updateMenu();
    },
    onDndExpired: () => {
      log("DND", "Do Not Disturb expired; re-evaluating relevant reminders.");
      if (!desktopPollInFlight) void pollDesktopNotifications();
    },
    onBecameAvailable: () => {
      log("PRESENCE", "Main window hidden/minimized; checking for eligible contextual check-ins.");
      if (!desktopPollInFlight) void pollDesktopNotifications();
    },
  });
  nikkiVisible = floatingManager.visible;
  nikkiPaused = floatingManager.paused;
  floatingManager.create();
  if (focusNikkiAfterStartup) {
    focusNikkiAfterStartup = false;
    bringNikkiToFront();
  }

  // Set up opt-in privacy-preserving foreground activity monitor (OFF by default).
  activityMonitor = new ActivityMonitor({
    enabled: Boolean(floatingManager.store.get("activityAwarenessEnabled", false)),
    getIdleSecondsFn: () =>
      typeof powerMonitor?.getSystemIdleTime === "function"
        ? powerMonitor.getSystemIdleTime()
        : 0,
  });
  if (activityMonitor.enabled) {
    activityMonitor.start();
  }

  // Independent personality & behaviour layer (Phase 2) — shares existing store.
  personalityEngine = new PersonalityEngine({ store: floatingManager.store });

  // Modular sanitized SVG character registry (female.svg default, Male.svg selectable)
  characterRegistry = new CharacterRegistry({ store: floatingManager.store });
  if (floatingManager.window && !floatingManager.window.isDestroyed()) {
    floatingManager.window.webContents.on("did-finish-load", () => {
      try {
        const asset = characterRegistry?.loadCharacter();
        if (asset && floatingManager?.window && !floatingManager.window.isDestroyed()) {
          floatingManager.window.webContents.send("companion:character-asset", asset);
        }
      } catch (err) {
        log("ERROR", "Failed to load character SVG", err);
      }
    });
  }

  // Set up system tray
  desktopNotificationStore = createDesktopNotificationStore();
  trayManager = new TrayManager({
    onOpen: () => showWindow(),
    onShowHideNikki: () => toggleNikki(),
    onBringNikkiToFront: () => bringNikkiToFront(),
    onTogglePause: () => togglePauseNikki(),
    onPause: () => pauseNikki(),
    onResume: () => resumeNikki(),
    onToggleDnd: () => toggleDnd(),
    onSetDndDuration: (opts) => {
      if (!floatingManager) return;
      floatingManager.setDndFor(opts || {});
      log("DND", "setDndFor", opts);
      if (trayManager) trayManager.updateMenu();
    },
    onToggleAllowFullscreen: () => toggleAllowFullscreen(),
    onToggleActivityAwareness: () => {
      if (!activityMonitor || !floatingManager) return;
      const next = !activityMonitor.enabled;
      activityMonitor.setEnabled(next);
      floatingManager.store.set("activityAwarenessEnabled", next);
      log("PRIVACY", `Activity awareness -> ${next}`);
      if (trayManager) trayManager.updateMenu();
    },
    getActivityAwareness: () => Boolean(activityMonitor?.enabled),
    getCharacters: () => (characterRegistry ? characterRegistry.listCharacters() : []),
    onSelectCharacter: (id) => {
      if (!characterRegistry) return;
      try {
        const asset = characterRegistry.selectCharacter(id);
        if (asset && floatingManager?.window && !floatingManager.window.isDestroyed()) {
          floatingManager.window.webContents.send("companion:character-asset", asset);
        }
        if (trayManager) trayManager.updateMenu();
      } catch (err) {
        log("ERROR", "Failed to switch character SVG", err);
      }
    },
    onToggleAutoLaunch: () => toggleAutoLaunch(),
    onSendTestNotification: () => showTestNativeNotification(),
    onOpenLogFile: () => {
      const logPath = path.join(app.getPath("userData"), "logs", "main.log");
      log("TRAY", "Open log file", logPath);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, "Companion diagnostic log\n");
      void shell.openPath(logPath).then((error) => { if (error) log("ERROR", "Unable to open log file", error); });
    },
    onExit: () => exitApp(),
    getNikkiVisible: () => nikkiVisible,
    getNikkiPaused: () => nikkiPaused,
    getNikkiDnd: () => (floatingManager ? floatingManager.dnd : false),
    getAllowFullscreen: () =>
      floatingManager ? floatingManager.allowOverFullscreen : false,
    getAutoLaunch: () => getAutoLaunchEnabled(),
  });

  // Set up session watcher for auth/online status
  sessionWatcher = new SessionWatcher(null);

  // Always create the main window in the background so persist:companion keeps
  // Firebase Auth tokens fresh; on --startup launch it stays hidden in the tray
  // while only Floating Nikki appears on the desktop.
  createMainWindow();
  sessionWatcher.setWindow(mainWindow);
  syncFloatingWithMainWindow();

  // Set up opt-in local powerMonitor long-session tracker (OFF by default)
  localSessionMonitor = new LocalSessionMonitor({
    getSystemIdleTime: () =>
      typeof powerMonitor?.getSystemIdleTime === "function"
        ? powerMonitor.getSystemIdleTime()
        : 0,
    getConfig: () => ({
      enabled: Boolean(floatingManager?.store?.get("longSessionEnabled", false)),
      intervalMinutes: Number(floatingManager?.store?.get("longSessionIntervalMinutes", 90)) || 90,
    }),
    canTrigger: () =>
      Boolean(
        floatingManager &&
          floatingManager.visible &&
          !floatingManager.paused &&
          !floatingManager.dnd &&
          !(floatingManager.suppressedByFullscreen && !floatingManager.allowOverFullscreen)
      ),
    onThresholdReached: ({ activeMinutes }) => {
      if (floatingManager?.window && !floatingManager.window.isDestroyed()) {
        floatingManager.window.webContents.send("companion:long-session-trigger", {
          activeMinutes,
        });
      }
    },
  });
  localSessionMonitor.start();

  // Register IPC handlers
  registerIPC();
  startDesktopNotificationPolling();

  // On first run of the packaged app, enable Launch at Windows Startup by default
  if (app.isPackaged && floatingManager?.store && !floatingManager.store.get("autoLaunchInitialized", false)) {
    setAutoLaunchEnabled(true);
    floatingManager.store.set("autoLaunchInitialized", true);
  }
});

// Open main Companion window and bring Nikki forward on normal second launch.
app.on("second-instance", (_event, argv) => {
  if (Array.isArray(argv) && (argv.includes("--startup") || argv.includes("--hidden"))) {
    if (floatingManager) bringNikkiToFront();
    else focusNikkiAfterStartup = true;
    return;
  }
  showWindow();
  if (floatingManager) bringNikkiToFront();
  else focusNikkiAfterStartup = true;
});

// Bring Nikki forward when the OS activates an already-running app.
app.on("activate", () => {
  bringNikkiToFront();
});

// ── Windows shutdown / logoff ────────────────────────────────────────────────
// When Windows is shutting down, Electron receives 'before-quit'.
// We must set isQuitting = true so the close handler doesn't prevent it.
app.on("before-quit", () => {
  isQuitting = true;
});

// Ensure the app does NOT block Windows shutdown.
// The 'will-quit' event fires after all windows are closed.
app.on("will-quit", () => {
  if (desktopPollTimer) {
    clearInterval(desktopPollTimer);
    desktopPollTimer = null;
  }
  if (casualInitiativeTimer) {
    clearInterval(casualInitiativeTimer);
    casualInitiativeTimer = null;
  }
  if (fullscreenDetector) {
    fullscreenDetector.stop();
    fullscreenDetector = null;
  }
  if (activityMonitor) {
    activityMonitor.stop();
    activityMonitor = null;
  }
  if (trayManager) {
    trayManager.destroy();
    trayManager = null;
  }
});

// SIGTERM / SIGINT for graceful container or service-manager stops.
process.on("SIGTERM", () => exitApp());
process.on("SIGINT", () => exitApp());

// ── Window helpers ───────────────────────────────────────────────────────────

function syncFloatingWithMainWindow() {
  if (!floatingManager) return;
  const mainVisible = Boolean(
    mainWindow &&
      !mainWindow.isDestroyed() &&
      typeof mainWindow.isVisible === "function" &&
      mainWindow.isVisible() &&
      !(typeof mainWindow.isMinimized === "function" && mainWindow.isMinimized())
  );
  floatingManager.setSuppressedByMainWindow(mainVisible);
}

function showWindow() {
  console.log("[Main] showWindow()");
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    if (sessionWatcher) {
      sessionWatcher.setWindow(mainWindow);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
    syncFloatingWithMainWindow();
    return;
  }
  mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  syncFloatingWithMainWindow();
}

function exitApp() {
  console.log("[Main] exitApp()");
  isQuitting = true;
  if (desktopPollTimer) {
    clearInterval(desktopPollTimer);
    desktopPollTimer = null;
  }
  if (casualInitiativeTimer) {
    clearInterval(casualInitiativeTimer);
    casualInitiativeTimer = null;
  }
  if (fullscreenDetector) {
    fullscreenDetector.stop();
    fullscreenDetector = null;
  }
  if (activityMonitor) {
    activityMonitor.stop();
    activityMonitor = null;
  }
  if (localSessionMonitor) {
    localSessionMonitor.stop();
    localSessionMonitor = null;
  }
  if (floatingManager) {
    floatingManager.destroy();
    floatingManager = null;
  }
  if (trayManager) {
    trayManager.destroy();
    trayManager = null;
  }
  app.quit();
}

// ── Nikki visibility / pause / DND ───────────────────────────────────────────

function toggleNikki() {
  nikkiVisible = !nikkiVisible;
  console.log("[Main] toggleNikki() ->", nikkiVisible);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("companion:nikki-visibility", nikkiVisible);
  }
  if (floatingManager) {
    floatingManager.setVisible(nikkiVisible);
  }
  if (trayManager) trayManager.updateMenu();
}

function bringNikkiToFront() {
  console.log("[Main] bringNikkiToFront()");
  nikkiVisible = true;
  nikkiPaused = false;
  if (floatingManager) {
    floatingManager.bringToFront();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("companion:nikki-visibility", true);
    mainWindow.webContents.send("companion:nikki-pause", false);
  }
  if (trayManager) trayManager.updateMenu();
}

function togglePauseNikki() {
  if (nikkiPaused) {
    resumeNikki();
  } else {
    pauseNikki();
  }
}

function pauseNikki() {
  nikkiPaused = true;
  console.log("[Main] pauseNikki() -> true");
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("companion:nikki-pause", true);
  }
  if (floatingManager) {
    floatingManager.setPaused(true);
    if (floatingManager.window && !floatingManager.window.isDestroyed()) {
      floatingManager.window.webContents.send("companion:nikki-pause", true);
    }
  }
  if (trayManager) trayManager.updateMenu();
}

function resumeNikki() {
  nikkiPaused = false;
  console.log("[Main] resumeNikki() -> false");
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("companion:nikki-pause", false);
  }
  if (floatingManager) {
    floatingManager.setPaused(false);
    if (floatingManager.window && !floatingManager.window.isDestroyed()) {
      floatingManager.window.webContents.send("companion:nikki-pause", false);
    }
  }
  if (trayManager) trayManager.updateMenu();
}

function toggleDnd() {
  if (!floatingManager) return;
  const next = !floatingManager.dnd;
  console.log("[Main] toggleDnd() ->", next);
  floatingManager.setDnd(next);
  if (trayManager) trayManager.updateMenu();
}

function toggleAllowFullscreen() {
  if (!floatingManager) return;
  const next = !floatingManager.allowOverFullscreen;
  console.log("[Main] toggleAllowFullscreen() ->", next);
  floatingManager.setAllowOverFullscreen(next);
  if (trayManager) trayManager.updateMenu();
}

function getLoginItemArgs() {
  return app.isPackaged ? ["--startup"] : [path.resolve(__dirname), "--startup"];
}

function getAutoLaunchEnabled() {
  try {
    return Boolean(
      app.getLoginItemSettings({
        path: app.getPath("exe"),
        args: getLoginItemArgs(),
      }).openAtLogin
    );
  } catch {
    return false;
  }
}

function setAutoLaunchEnabled(enabled) {
  console.log("[Main] setAutoLaunchEnabled() ->", Boolean(enabled));
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      openAsHidden: true,
      path: app.getPath("exe"),
      args: getLoginItemArgs(),
    });
    if (trayManager) trayManager.updateMenu();
  } catch {
    // Ignore on platforms where login items are unavailable
  }
}

function toggleAutoLaunch() {
  console.log("[Main] toggleAutoLaunch()");
  setAutoLaunchEnabled(!getAutoLaunchEnabled());
}

// ── IPC handlers ─────────────────────────────────────────────────────────────

function registerIPC() {
  // Firebase AuthContext reports the authoritative signed-in / signed-out state.
  ipcMain.on("companion:auth-state", (event, state) => {
    const isAuthenticated = Boolean(state?.authenticated);
    const fromMain =
      Boolean(mainWindow) &&
      !mainWindow.isDestroyed() &&
      event?.sender === mainWindow.webContents;

    if (!isAuthenticated) desktopIdToken = null;

    if (trayManager) {
      trayManager.setAuthState(state); // { authenticated: boolean }
    }
    if (floatingManager) {
      if (fromMain) {
        floatingManager.onMainAuthChanged(isAuthenticated);
      } else {
        floatingManager.setAuthenticated(isAuthenticated);
      }
    }
  });

  ipcMain.on("companion:auth-token", (event, token) => {
    const isTrustedWindow =
      (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) ||
      (floatingManager?.window && !floatingManager.window.isDestroyed() && event.sender === floatingManager.window.webContents);
    if (!isTrustedWindow) return;
    desktopIdToken = typeof token === "string" && token.length > 0 ? token : null;
    if (desktopIdToken) {
      if (desktopPollInFlight) desktopPollRetryAfterFlight = true;
      else void pollDesktopNotifications();
    }
  });

  // The renderer requests a window action.
  ipcMain.on("companion:window-action", (_event, action) => {
    switch (action) {
      case "minimize":
        mainWindow?.minimize();
        break;
      case "hide":
        mainWindow?.hide();
        break;
      case "close":
        mainWindow?.close();
        break;
    }
  });

  // The renderer reports connectivity.
  ipcMain.on("companion:online-status", (_event, isOnline) => {
    if (trayManager) {
      trayManager.setOnlineStatus(isOnline);
    }
  });

  // Handle synchronous check for desktop mode.
  ipcMain.handle("companion:is-desktop", () => true);

  ipcMain.handle("companion:get-character-asset", () => {
    try {
      return characterRegistry ? characterRegistry.loadCharacter() : null;
    } catch (err) {
      log("ERROR", "companion:get-character-asset failed", err);
      return null;
    }
  });

  ipcMain.handle("companion:check-backend-health", async (event) => {
    const trustedSender =
      (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) ||
      (floatingManager?.window && !floatingManager.window.isDestroyed() && event.sender === floatingManager.window.webContents);
    if (!trustedSender) return { healthy: false, error: "Untrusted window" };
    const url = `${COMPANION_URL.replace(/\/$/, "")}/api/health`;
    try {
      const response = await session.fromPartition("persist:companion").fetch(url, {
        method: "GET",
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      const payload = response.ok ? await response.json().catch(() => null) : null;
      const healthy = payload?.data?.status === "ok" && payload?.data?.database === "connected";
      log("HEALTH", "backend health check", { url, status: response.status, healthy });
      return { healthy, status: response.status };
    } catch (error) {
      log("HEALTH", "backend health check failed", {
        url, error: error instanceof Error ? error.message : String(error),
      });
      return { healthy: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // ── Part 5C: Floating Nikki IPC ────────────────────────────────────────────
  ipcMain.on("companion:floating-move", (_event, coords) => {
    if (
      floatingManager &&
      coords &&
      typeof coords.dx === "number" &&
      typeof coords.dy === "number"
    ) {
      floatingManager.moveBy(coords.dx, coords.dy);
    }
  });

  ipcMain.on("companion:floating-move-start", (_event, coords) => {
    floatingManager?.beginMove?.();
    log("DRAG", "start", coords, floatingManager?.window?.getBounds?.());
  });
  ipcMain.on("companion:floating-move-end", () => {
    floatingManager?.finishMove();
  });
  ipcMain.on("companion:floating-interacting", (_event, active) => {
    floatingManager?.setInteracting?.(Boolean(active));
  });
  ipcMain.on("companion:floating-displayed", (_event, payload) => {
    autonomousDiag.lastRendererDisplayedAt = new Date().toISOString();
    autonomousDiag.lastDisplayedId = payload?.id || null;
    log("FLOATING_RENDERER_ACK", payload);
  });
  ipcMain.on("companion:floating-content-size", (_event, size) => {
    if (typeof size?.width === "number" && typeof size?.height === "number") {
      floatingManager?.setContentSize(size.width, size.height);
    }
  });

  ipcMain.on("companion:floating-minimized", (_event, minimized) => {
    if (floatingManager) {
      floatingManager.setMinimized(Boolean(minimized));
    }
  });

  ipcMain.on("companion:floating-hide", () => {
    nikkiVisible = false;
    if (floatingManager) {
      floatingManager.setVisible(false);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("companion:nikki-visibility", false);
    }
    if (trayManager) trayManager.updateMenu();
  });

  ipcMain.on("companion:floating-reminder-snoozed", (event, key) => {
    if (
      floatingManager?.window &&
      !floatingManager.window.isDestroyed() &&
      event.sender === floatingManager.window.webContents &&
      typeof key === "string"
    ) {
      releaseDesktopNotificationKey(key);
    }
  });

  ipcMain.on("companion:floating-nudge-forward", (_event, nudge) => {
    const dedupeKey = nudge && (nudge.idempotencyKey || nudge.id);
    if (dedupeKey && !claimDesktopNotificationKey(String(dedupeKey))) {
      return;
    }

    if (floatingManager) {
      floatingManager.showNudge(nudge);
    }
    // Also fire a native Windows toast so the user sees the nudge even when
    // the Companion PWA/website is not visible or is minimised.
    if (nudge && nudge.message && Notification.isSupported()) {
      try {
        const iconPath = path.join(__dirname, "icons", "icon-256.png");
        const meta = nudge.metadata || {};
        const hasActionTokens = Boolean(meta.doneToken || meta.snoozeToken);
        const toast = new Notification({
          title: "Nikki 💙",
          body: nudge.message,
          icon: iconPath,
          silent: false,
          timeoutType: "default",
          actions: hasActionTokens
            ? [
                { type: "button", text: "Done" },
                { type: "button", text: "Snooze 15 min" },
              ]
            : undefined,
        });
        toast.on("click", () => {
          showWindow();
        });
        toast.on("action", (_e, index) => {
          const token = index === 0 ? meta.doneToken : meta.snoozeToken;
          if (!token) return;
          const base = COMPANION_URL.replace(/\/$/, "");
          fetch(`${base}/api/nikki/nudge/action-token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
          }).catch(() => {});
        });
        toast.show();
      } catch {
        // Notifications not available in this environment — silent fail
      }
    }
  });

  ipcMain.handle("companion:floating-action", async (_event, payload) => {
    const action = payload?.action;
    const nudge = payload?.nudge || null;
    const meta = (nudge?.metadata || {}) && typeof nudge?.metadata === "object" ? nudge.metadata : {};
    const minutes = typeof payload?.minutes === "number" ? payload.minutes : 15;
    log("FLOATING_ACTION", action, { id: nudge?.id || null, minutes });

    const openMainRoute = async (targetPath) => {
      showWindow();
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { ok: false, error: "Companion window could not be opened." };
      }
      const base = COMPANION_URL.replace(/\/$/, "");
      const targetUrl = new URL(targetPath, base).href;
      const currentUrl = mainWindow.webContents.getURL() || "";
      if (currentUrl !== targetUrl) {
        await mainWindow.loadURL(targetUrl).catch(() => {});
      }
      mainWindow.webContents.focus();
      return { ok: true };
    };

    if (meta.localCharacter) {
      if (action === "talk") return openMainRoute("/dashboard");
      if (action === "stop") {
        personalityEngine?.reactToResponse("stop", { topicKey: "space" });
        floatingManager?.setDndFor?.({ minutes: 60 });
        return { ok: true };
      }
      if (action === "dismiss") {
        personalityEngine?.reactToResponse("dismiss", { topicKey: String(meta.topic || nudge?.trigger || "general") });
        floatingManager?.returnToIdle?.();
        return { ok: true };
      }
      if (action === "could_not_sleep") {
        const reaction = personalityEngine?.reactToResponse("could_not_sleep", { topicKey: "late_night" });
        return { ok: true, reaction };
      }
      if (action === "movie") {
        const reaction = personalityEngine?.reactToResponse("movie", { topicKey: "late_night" });
        return { ok: true, reaction };
      }
      if (action === "just_woke") {
        const reaction = personalityEngine?.reactToResponse("just_woke", { topicKey: "late_night" });
        return { ok: true, reaction };
      }
      if (action === "mood_good") {
        return { ok: true, reaction: { pose: "happy", anim: "happy", message: "Love hearing that! I'll be right here wandering around." } };
      }
      if (action === "mood_low") {
        const reaction = personalityEngine?.reactToResponse("tired", { topicKey: "mood" });
        return { ok: true, reaction };
      }
      return { ok: false, error: "Unsupported local interaction" };
    }

    if (action === "talk") {
      let conversationId = typeof meta.conversationId === "string" ? meta.conversationId : undefined;
      if (!conversationId && nudge) {
        try {
          const res = await desktopApiRequest("/api/nikki/nudge/action", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "talk",
              nudgeId: nudge.id || undefined,
              trigger: nudge.trigger || "general_checkin",
              message: nudge.message || undefined,
              metadata: meta,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            }),
          });
          if (res.ok) {
            const json = await res.json().catch(() => ({}));
            if (json?.data?.conversationId) conversationId = json.data.conversationId;
          }
        } catch (error) {
          log("WARN", "Floating talk action failed", error);
        }
      }
      const pathTarget = conversationId
        ? `/dashboard?conversationId=${encodeURIComponent(conversationId)}`
        : "/dashboard";
      return openMainRoute(pathTarget);
    }

    if (action === "doing") {
      if (nudge) {
        await desktopApiRequest("/api/nikki/nudge/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "start",
            nudgeId: nudge.id || undefined,
            trigger: nudge.trigger || "timetable_unstarted",
            metadata: meta,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          }),
        }).catch(() => {});
      }
      const taskId = typeof meta.taskId === "string" ? meta.taskId : typeof meta.targetId === "string" ? meta.targetId : undefined;
      const itemTitle =
        (typeof meta.itemTitle === "string" && meta.itemTitle) ||
        (typeof meta.taskTitle === "string" && meta.taskTitle) ||
        (typeof meta.targetTitle === "string" && meta.targetTitle) ||
        (typeof meta.activityTitle === "string" && meta.activityTitle) ||
        undefined;
      const params = new URLSearchParams({ autostart: "1" });
      if (taskId) params.set("taskId", taskId);
      if (itemTitle) params.set("title", itemTitle);
      return openMainRoute(`/focus?${params.toString()}`);
    }

    if (action === "snooze") {
      const allowedSnooze = [10, 25, 30, 60];
      const snoozeMins = allowedSnooze.includes(Number(minutes)) ? Number(minutes) : 10;
      if (nudge) {
        const res = await desktopApiRequest("/api/nikki/nudge/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "snooze",
            nudgeId: nudge.id || undefined,
            trigger: nudge.trigger || "general_checkin",
            metadata: meta,
            minutes: snoozeMins,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          }),
        });
        if (!res.ok) return { ok: false, error: `Snooze failed (HTTP ${res.status})` };
        const key = (typeof meta.idempotencyKey === "string" && meta.idempotencyKey) || nudge.id;
        if (key) releaseDesktopNotificationKey(String(key));
      }
      floatingManager?.snoozeFor?.(snoozeMins);
      const reaction = personalityEngine?.reactToResponse("snooze", {
        topicKey: String(meta.uniqueKey || meta.taskId || nudge?.trigger || "general"),
        label: String(meta.itemTitle || meta.taskTitle || "that task"),
      });
      if (reaction) log("PERSONALITY", "snooze reaction", reaction);
      return { ok: true, reaction };
    }

    if (action === "done") {
      if (nudge) {
        const res = await desktopApiRequest("/api/nikki/nudge/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "done",
            nudgeId: nudge.id || undefined,
            trigger: nudge.trigger || "general_checkin",
            metadata: meta,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          }),
        });
        if (!res.ok) return { ok: false, error: `Mark done failed (HTTP ${res.status})` };
      }
      const reaction = personalityEngine?.reactToResponse("done", {
        topicKey: String(meta.uniqueKey || meta.taskId || nudge?.trigger || "general"),
        label: String(meta.itemTitle || meta.taskTitle || "that task"),
      });
      if (reaction) log("PERSONALITY", "done reaction", reaction);
      floatingManager?.returnToIdle?.();
      return { ok: true, reaction };
    }

    if (action === "continue_tomorrow") {
      let conversationId = typeof meta.conversationId === "string" ? meta.conversationId : undefined;
      if (!conversationId && nudge) {
        try {
          const res = await desktopApiRequest("/api/nikki/nudge/action", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "talk",
              nudgeId: nudge.id || undefined,
              trigger: nudge.trigger || "task_unfinished",
              message: nudge.message
                ? `Continue tomorrow? Please suggest rescheduling before changing my timetable. Context: ${nudge.message}`
                : "Please suggest moving this unfinished task to tomorrow and confirm with me before editing my timetable.",
              metadata: { ...meta, intent: "continue_tomorrow" },
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            }),
          });
          if (res.ok) {
            const json = await res.json().catch(() => ({}));
            if (json?.data?.conversationId) conversationId = json.data.conversationId;
          }
        } catch (error) {
          log("WARN", "Floating continue_tomorrow action failed", error);
        }
      }
      floatingManager?.dismissAutonomous?.();
      return openMainRoute(
        conversationId
          ? `/dashboard?conversationId=${encodeURIComponent(conversationId)}`
          : "/dashboard"
      );
    }

    if (action === "replan" || action === "plan_today") {
      floatingManager?.returnToIdle?.();
      return openMainRoute("/plan?tab=schedule");
    }

    if (action === "stuck") {
      const reaction = personalityEngine?.reactToResponse("stuck", {
        topicKey: String(meta.uniqueKey || meta.taskId || nudge?.trigger || "general"),
        label: String(meta.itemTitle || meta.taskTitle || "that task"),
      });
      if (reaction) log("PERSONALITY", "stuck reaction", reaction);
      return { ok: true, reaction };
    }

    if (action === "urgent") {
      const reaction = {
        personalityState: "thinking",
        pose: "think",
        anim: "think",
        message: "Okay, I'll stay quiet while you finish this up. Don't forget a sip of water!",
      };
      floatingManager?.setDndFor?.({ minutes: 45 });
      return { ok: true, reaction };
    }

    if (action === "mood_good") {
      const reaction = {
        personalityState: "happy",
        pose: "happy",
        anim: "happy",
        message: "Love hearing that! Let me know if you want to tackle anything together.",
      };
      return { ok: true, reaction };
    }

    if (action === "mood_low") {
      const reaction = personalityEngine?.reactToResponse("tired", { topicKey: "mood" }) || {
        personalityState: "concerned",
        pose: "concerned",
        anim: "concerned",
        message: "I'm here if you want to talk, or we can keep today super light.",
      };
      return { ok: true, reaction };
    }

    if (action === "stop") {
      const reaction = personalityEngine?.reactToResponse("stop", { topicKey: "space" });
      floatingManager?.setDndFor?.({ minutes: 60 });
      return { ok: true, reaction };
    }

    if (action === "dnd") {
      const dndMinutes = typeof payload?.dndMinutes === "number" ? payload.dndMinutes : undefined;
      const dndMode = typeof payload?.dndMode === "string" ? payload.dndMode : undefined;
      floatingManager?.setDndFor?.({
        minutes: dndMinutes,
        mode: dndMode,
      });
      return { ok: true };
    }

    if (action === "dismiss") {
      if (nudge) {
        await desktopApiRequest("/api/nikki/nudge/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "dismiss",
            nudgeId: nudge.id || undefined,
            trigger: nudge.trigger || "general_checkin",
            metadata: meta,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          }),
        }).catch(() => {});
      }
      personalityEngine?.reactToResponse("dismiss", {
        topicKey: String(meta.uniqueKey || meta.taskId || nudge?.trigger || "general"),
      });
      floatingManager?.returnToIdle?.();
      return { ok: true };
    }

    return { ok: false, error: "Unsupported floating action" };
  });

  ipcMain.handle("companion:open-conversation", async (_event, payload) => {
    log("IPC", "companion:open-conversation");
    showWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      const conversationId = payload?.conversationId;
      const currentUrl = mainWindow.webContents.getURL() || "";
      const base = COMPANION_URL.replace(/\/$/, "");
      let targetUrl = payload?.loginRequired
        ? `${base}/login`
        : conversationId
          ? `${base}/dashboard?conversationId=${encodeURIComponent(conversationId)}`
          : `${base}/dashboard`;
      if (typeof payload?.path === "string" && payload.path.startsWith("/")) {
        try {
          const candidate = new URL(payload.path, base);
          if (candidate.origin === new URL(base).origin) {
            targetUrl = candidate.href;
          }
        } catch {
          // Keep default targetUrl if path is malformed
        }
      }
      if (currentUrl !== targetUrl) {
        if (pendingMainNavigation?.url === targetUrl) {
          await pendingMainNavigation.promise;
        } else {
          const navigation = { url: targetUrl, promise: mainWindow.loadURL(targetUrl) };
          pendingMainNavigation = navigation;
          try {
            await navigation.promise;
          } catch (error) {
            const landedUrl = mainWindow && !mainWindow.isDestroyed()
              ? mainWindow.webContents.getURL() || ""
              : "";
            if (landedUrl !== targetUrl) throw error;
            log("WINDOW", "chat navigation reached target despite an interrupted load", targetUrl);
          } finally {
            if (pendingMainNavigation === navigation) pendingMainNavigation = null;
          }
        }
      }
      if (conversationId && currentUrl.includes("/dashboard")) mainWindow.webContents.send("companion:open-conversation-id", conversationId);
      mainWindow.webContents.focus();
      if (targetUrl.includes("/dashboard")) {
        mainWindow.webContents.executeJavaScript(`(() => { let tries = 0; const focus = () => { const input = document.querySelector('[aria-label="Message"]'); if (input) { input.focus(); return; } if (++tries < 20) setTimeout(focus, 500); }; focus(); })()`).catch((error) => log("WARN", "Chat input focus failed", error));
      }
      return { ok: true };
    }
    return { ok: false, error: "Companion window could not be opened." };
  });

  ipcMain.handle("companion:get-desktop-settings", () => ({
    autoLaunch: getAutoLaunchEnabled(),
    floatingVisible: nikkiVisible,
    longSessionEnabled: Boolean(floatingManager?.store?.get("longSessionEnabled", false)),
    longSessionIntervalMinutes:
      Number(floatingManager?.store?.get("longSessionIntervalMinutes", 90)) || 90,
  }));

  ipcMain.handle("companion:set-desktop-settings", (_event, settings) => {
    if (settings && typeof settings.autoLaunch === "boolean") {
      setAutoLaunchEnabled(settings.autoLaunch);
    }
    if (settings && typeof settings.floatingVisible === "boolean") {
      nikkiVisible = settings.floatingVisible;
      if (floatingManager) {
        floatingManager.setVisible(nikkiVisible);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("companion:nikki-visibility", nikkiVisible);
      }
      if (trayManager) trayManager.updateMenu();
    }
    if (settings && typeof settings.longSessionEnabled === "boolean") {
      floatingManager?.store?.set("longSessionEnabled", settings.longSessionEnabled);
      if (!settings.longSessionEnabled && localSessionMonitor) {
        localSessionMonitor.reset();
      }
    }
    if (
      settings &&
      typeof settings.longSessionIntervalMinutes === "number" &&
      Number.isFinite(settings.longSessionIntervalMinutes)
    ) {
      const clamped = Math.max(15, Math.min(240, Math.round(settings.longSessionIntervalMinutes)));
      floatingManager?.store?.set("longSessionIntervalMinutes", clamped);
    }
    return {
      autoLaunch: getAutoLaunchEnabled(),
      floatingVisible: nikkiVisible,
      longSessionEnabled: Boolean(floatingManager?.store?.get("longSessionEnabled", false)),
      longSessionIntervalMinutes:
        Number(floatingManager?.store?.get("longSessionIntervalMinutes", 90)) || 90,
    };
  });
}

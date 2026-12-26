/**
 * Companion Desktop — Integration Test Script
 *
 * Validates the desktop app's structure, module loading, and lifecycle
 * logic without requiring a running Electron instance. Tests the tray
 * manager, session watcher, and IPC bridge independently.
 *
 * Run: node test-desktop.mjs
 */

import { createRequire } from "module";
import { existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${err.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message || "Assertion failed");
}

console.log("\n🖥️  Companion Desktop — Integration Tests\n");

// ── 1. File structure ────────────────────────────────────────────────────────
console.log("── File Structure ──");

test("main.js exists", () => {
  assert(existsSync(join(__dirname, "main.js")), "main.js not found");
});

test("preload.js exists", () => {
  assert(existsSync(join(__dirname, "preload.js")), "preload.js not found");
});

test("tray.js exists", () => {
  assert(existsSync(join(__dirname, "tray.js")), "tray.js not found");
});

test("session.js exists", () => {
  assert(existsSync(join(__dirname, "session.js")), "session.js not found");
});

test("package.json exists", () => {
  assert(existsSync(join(__dirname, "package.json")), "package.json not found");
});

test("package.json has correct main entry", () => {
  const pkg = require("./package.json");
  assert(pkg.main === "main.js", `Expected main.js, got ${pkg.main}`);
});

test("package.json has electron dependency", () => {
  const pkg = require("./package.json");
  assert(
    pkg.devDependencies?.electron || pkg.dependencies?.electron,
    "electron not in dependencies"
  );
});

// ── 2. Module structure (mock Electron APIs) ─────────────────────────────────
console.log("\n── Module Logic (mocked Electron) ──");

// Mock Electron's Tray and Menu so we can test TrayManager logic.
const mockTrayInstance = {
  tooltip: "",
  menu: null,
  destroyed: false,
  balloonShown: null,
  setToolTip(tip) { this.tooltip = tip; },
  setContextMenu(menu) { this.menu = menu; },
  on(_event, _handler) { /* no-op */ },
  displayBalloon(opts) { this.balloonShown = opts; },
  destroy() { this.destroyed = true; },
};

// Inject mock before requiring tray.js
const Module = require("module");
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === "electron") {
    return request; // bypass real resolution
  }
  return originalResolve.call(this, request, parent, isMain, options);
};

// Create a mock electron module
const mockElectron = {
  BrowserWindow: class MockBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this._visible = false;
      this._pos = [opts.x || 0, opts.y || 0];
      this._alwaysOnTop = false;
      this._ignoreMouse = false;
      this._destroyed = false;
      this.sent = [];
      this.webContents = {
        on: () => {},
        send: (ch, data) => this.sent.push({ ch, data }),
        executeJavaScript: () => Promise.resolve(),
      };
    }
    loadURL() {}
    loadFile() {}
    once() {}
    on() {}
    setAlwaysOnTop(val) { this._alwaysOnTop = val; }
    setVisibleOnAllWorkspaces() {}
    getPosition() { return this._pos; }
    getBounds() { return { x: this._pos[0], y: this._pos[1], width: this.opts.width, height: this.opts.height }; }
    setPosition(x, y) { this._pos = [x, y]; }
    setBounds(bounds) { this._pos = [bounds.x, bounds.y]; this.opts.width = bounds.width; this.opts.height = bounds.height; }
    isVisible() { return this._visible; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this._visible = false; }
  },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getAllDisplays: () => [
      { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      { id: 2, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
    ],
    getDisplayNearestPoint: ({ x }) =>
      x >= 1920
        ? { id: 2, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
        : { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    on: () => {},
  },
  Tray: class MockTray {
    constructor() {
      Object.assign(this, { ...mockTrayInstance, destroyed: false, balloonShown: null });
    }
    setToolTip(tip) { this.tooltip = tip; }
    setContextMenu(menu) { this.menu = menu; }
    on() {}
    displayBalloon(opts) { this.balloonShown = opts; }
    destroy() { this.destroyed = true; }
  },
  Menu: {
    buildFromTemplate(template) {
      return { items: template };
    },
  },
  nativeImage: {
    createFromPath() {
      return {
        resize() { return this; },
      };
    },
    createEmpty() {
      return {
        resize() { return this; },
      };
    },
  },
};

// Override require for electron
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "electron") return mockElectron;
  return origRequire.apply(this, arguments);
};

// Now we can test TrayManager
const { TrayManager } = require("./tray.js");

test("TrayManager creates without error", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  assert(tm.tray !== null, "Tray was not created");
});

test("TrayManager tooltip shows Nikki active by default", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  assert(
    tm.tray.tooltip.includes("Nikki") || tm.tray.tooltip.includes("Companion"),
    `Unexpected tooltip: ${tm.tray.tooltip}`
  );
});

test("TrayManager menu has Open Companion item", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  const menu = tm.tray.menu;
  const labels = menu.items.map((i) => i.label).filter(Boolean);
  assert(labels.includes("Open Companion"), `Missing 'Open Companion': ${labels.join(", ")}`);
});

test("TrayManager menu has Exit Companion item", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  const menu = tm.tray.menu;
  const labels = menu.items.map((i) => i.label).filter(Boolean);
  assert(labels.includes("Exit Companion"), `Missing 'Exit Companion': ${labels.join(", ")}`);
});

test("TrayManager shows 'Hide Nikki' when visible", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  const labels = tm.tray.menu.items.map((i) => i.label).filter(Boolean);
  assert(labels.includes("Hide Nikki"), `Expected 'Hide Nikki': ${labels.join(", ")}`);
});

test("TrayManager shows 'Show Nikki' when hidden", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => false,
    getNikkiPaused: () => false,
  });
  const labels = tm.tray.menu.items.map((i) => i.label).filter(Boolean);
  assert(labels.includes("Show Nikki"), `Expected 'Show Nikki': ${labels.join(", ")}`);
});

test("TrayManager toggles Pause Nikki checkbox when paused/resumed", () => {
  let isPaused = false;
  let toggled = false;
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onTogglePause: () => {
      toggled = true;
      isPaused = !isPaused;
    },
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => isPaused,
  });

  // Initially: unchecked
  let pauseItem = tm.tray.menu.items.find((i) => i.label === "Pause Nikki");
  assert(pauseItem && pauseItem.type === "checkbox" && pauseItem.checked === false, "Pause Nikki should be unchecked initially");

  // Click to toggle
  pauseItem.click();
  assert(toggled === true && isPaused === true, "Clicking Pause Nikki should invoke onTogglePause");
  tm.updateMenu();
  pauseItem = tm.tray.menu.items.find((i) => i.label === "Pause Nikki");
  assert(pauseItem && pauseItem.checked === true, "Pause Nikki should be checked when paused");
});

test("TrayManager.setAuthState updates auth and refreshes menu", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  tm.setAuthState({ authenticated: true });
  assert(tm.authenticated === true, "Auth should be true");
  tm.setAuthState({ authenticated: false });
  assert(tm.authenticated === false, "Auth should be false");
  assert(
    tm.tray.tooltip.includes("sign in"),
    `Tooltip should mention sign in: ${tm.tray.tooltip}`
  );
});

test("TrayManager.setOnlineStatus updates status", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  tm.setOnlineStatus(false);
  assert(tm.online === false, "Should be offline");
  assert(
    tm.tray.tooltip.includes("Offline"),
    `Tooltip should show Offline: ${tm.tray.tooltip}`
  );
  tm.setOnlineStatus(true);
  assert(tm.online === true, "Should be online");
});

test("TrayManager.showBalloon sends balloon notification", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  tm.showBalloon("Test Title", "Test Content");
  assert(
    tm.tray.balloonShown && tm.tray.balloonShown.title === "Test Title",
    "Balloon should be shown"
  );
});

test("TrayManager.destroy cleans up tray", () => {
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });
  tm.destroy();
  assert(tm.tray === null, "Tray should be null after destroy");
});

test("TrayManager callbacks are invoked correctly", () => {
  let openCalled = false;
  let exitCalled = false;
  let toggleCalled = false;
  let pauseCalled = false;
  let resumeCalled = false;

  const tm = new TrayManager({
    onOpen: () => { openCalled = true; },
    onShowHideNikki: () => { toggleCalled = true; },
    onPause: () => { pauseCalled = true; },
    onResume: () => { resumeCalled = true; },
    onExit: () => { exitCalled = true; },
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
  });

  // Simulate clicking each menu item
  const items = tm.tray.menu.items.filter((i) => i.click);
  items.find((i) => i.label === "Open Companion")?.click();
  items.find((i) => i.label === "Exit Companion")?.click();
  items.find((i) => i.label === "Hide Nikki")?.click();
  items.find((i) => i.label === "Pause Nikki")?.click();

  assert(openCalled, "onOpen should have been called");
  assert(exitCalled, "onExit should have been called");
  assert(toggleCalled, "onShowHideNikki should have been called");
  assert(pauseCalled, "onPause should have been called");
});

// ── 3. SessionWatcher ────────────────────────────────────────────────────────
console.log("\n── SessionWatcher ──");

const { SessionWatcher } = require("./session.js");

test("SessionWatcher creates with null window", () => {
  const sw = new SessionWatcher(null);
  assert(sw.mainWindow === null, "Should accept null window");
});

test("SessionWatcher creates with mock window", () => {
  const mockWindow = {
    webContents: {
      on: () => {},
      executeJavaScript: () => Promise.resolve(),
    },
    isDestroyed: () => false,
  };
  const sw = new SessionWatcher(mockWindow);
  assert(sw.mainWindow === mockWindow, "Should store window reference");
});

test("SessionWatcher.setWindow updates reference", () => {
  const sw = new SessionWatcher(null);
  const mockWindow = {
    webContents: {
      on: () => {},
      executeJavaScript: () => Promise.resolve(),
    },
    isDestroyed: () => false,
  };
  sw.setWindow(mockWindow);
  assert(sw.mainWindow === mockWindow, "Window reference should be updated");
});

// ── 4. Lifecycle tests (conceptual / structural) ─────────────────────────────
console.log("\n── Lifecycle (structural) ──");

test("main.js is valid JavaScript", () => {
  const fs = require("fs");
  const source = fs.readFileSync(join(__dirname, "main.js"), "utf8");
  // Check key patterns exist
  assert(source.includes("requestSingleInstanceLock"), "Missing single-instance lock");
  assert(source.includes("before-quit"), "Missing before-quit handler");
  assert(source.includes("second-instance"), "Missing second-instance handler");
  assert(source.includes("isQuitting"), "Missing isQuitting flag");
  assert(source.includes("event.preventDefault"), "Missing close prevention");
  assert(source.includes("mainWindow.hide"), "Missing hide on close");
  assert(source.includes("SIGTERM"), "Missing SIGTERM handler");
});

test("preload.js exposes companionDesktop API", () => {
  const fs = require("fs");
  const source = fs.readFileSync(join(__dirname, "preload.js"), "utf8");
  assert(source.includes("companionDesktop"), "Missing companionDesktop");
  assert(source.includes("isDesktop"), "Missing isDesktop flag");
  assert(source.includes("reportAuthState"), "Missing reportAuthState");
  assert(source.includes("reportOnlineStatus"), "Missing reportOnlineStatus");
  assert(source.includes("onNikkiVisibility"), "Missing onNikkiVisibility");
  assert(source.includes("onNikkiPause"), "Missing onNikkiPause");
  assert(source.includes("contextIsolation"), "Should mention contextIsolation");
});

test("Window close hides instead of quitting (structural check)", () => {
  const fs = require("fs");
  const source = fs.readFileSync(join(__dirname, "main.js"), "utf8");
  // The close handler must check isQuitting and preventDefault
  const closeSection = source.substring(
    source.indexOf("mainWindow.on(\"close\""),
    source.indexOf("mainWindow.on(\"closed\"")
  );
  assert(closeSection.includes("isQuitting"), "Close handler should check isQuitting");
  assert(closeSection.includes("preventDefault"), "Close handler should preventDefault");
  assert(closeSection.includes("hide"), "Close handler should hide the window");
});

test("Exit sets isQuitting true before quit", () => {
  const fs = require("fs");
  const source = fs.readFileSync(join(__dirname, "main.js"), "utf8");
  const start = source.indexOf("function exitApp");
  const end = source.indexOf("}", source.indexOf("app.quit", start)) + 1;
  const exitFn = source.substring(start, end > start ? end : start + 400);
  assert(exitFn.includes("isQuitting = true"), "exitApp should set isQuitting = true");
  assert(exitFn.includes("app.quit"), "exitApp should call app.quit");
});

// ── 5. Web integration check ─────────────────────────────────────────────────
console.log("\n── Web Integration ──");

test("DesktopBridge.tsx exists for web app integration", () => {
  const bridgePath = join(__dirname, "..", "src", "components", "desktop", "DesktopBridge.tsx");
  assert(existsSync(bridgePath), "DesktopBridge.tsx not found at " + bridgePath);
});

test("Desktop type declarations exist", () => {
  const typesPath = join(__dirname, "..", "src", "types", "desktop.ts");
  assert(existsSync(typesPath), "desktop.ts types not found at " + typesPath);
});

// ── 6. Part 5C: Floating Nikki Overlay & Fullscreen Suppression ──────────────
console.log("\n── Part 5C: Floating Overlay ──");

const { FloatingManager, clampPositionToWorkArea, DEFAULT_WIDTH, DEFAULT_HEIGHT } = require("./floating.js");
const { FullscreenDetector, SUPPRESSED_STATES } = require("./fullscreen.js");

test("floating.js & fullscreen.js exist", () => {
  assert(existsSync(join(__dirname, "floating.js")), "floating.js not found");
  assert(existsSync(join(__dirname, "fullscreen.js")), "fullscreen.js not found");
});

test("Floating web route /desktop/floating exists", () => {
  const routePath = join(__dirname, "..", "src", "app", "desktop", "floating", "page.tsx");
  assert(existsSync(routePath), "src/app/desktop/floating/page.tsx not found");
});

test("clampPositionToWorkArea clamps off-screen and snaps to edges", () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1040 };
  const clampedNeg = clampPositionToWorkArea(-100, -50, DEFAULT_WIDTH, DEFAULT_HEIGHT, wa, true);
  assert(clampedNeg.x === 4 && clampedNeg.y === 4, `Expected (4,4), got (${clampedNeg.x},${clampedNeg.y})`);

  const clampedOver = clampPositionToWorkArea(5000, 5000, DEFAULT_WIDTH, DEFAULT_HEIGHT, wa, true);
  assert(
    clampedOver.x === 1920 - DEFAULT_WIDTH - 4 && clampedOver.y === 1040 - DEFAULT_HEIGHT - 4,
    `Unexpected max clamp: (${clampedOver.x},${clampedOver.y})`
  );
});

test("FloatingManager creates transparent always-on-top window", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000" });
  const win = fm.create();
  assert(win.opts.transparent === true, "Window must be transparent");
  assert(win.opts.frame === false, "Window must be frameless");
  assert(win.opts.alwaysOnTop === true, "Window must be alwaysOnTop");
  assert(win.opts.skipTaskbar === true, "Window must skip taskbar");
  assert(win.opts.focusable === true, "Window must receive mouse activation");
  fm.destroy();
});

test("FloatingManager moveBy supports multi-monitor and persists position", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000" });
  const win = fm.create();
  win.setPosition(1800, 500);
  fm.moveBy(250, 0); // Moves onto second monitor (x >= 1920)
  fm.finishMove();
  const [nx] = win.getPosition();
  assert(nx >= 1920, `Expected x >= 1920 on second monitor, got ${nx}`);
  assert(fm.store.get("displayId") === 2, "Should persist second monitor ID");
  fm.destroy();
});

test("FloatingManager resizes to content while preserving bottom-right anchor", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000" });
  const win = fm.create();
  const before = win.getBounds();
  fm.setContentSize(300, 250);
  const after = win.getBounds();
  assert(after.width === 300 && after.height === 250, "Content size should be applied");
  assert(after.x + after.width === before.x + before.width, "Resize should preserve right edge");
  assert(after.y + after.height === before.y + before.height, "Resize should preserve bottom edge");
  fm.destroy();
});

test("FloatingManager moveBy uses setPosition (prevents DPI size inflation) and clamps oversized bounds", () => {
  let stopped = false;
  const detector = { check: async () => ({ suppressed: false, quietTime: false, stateCode: 5 }), stop: () => { stopped = true; } };
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000", fullscreenDetector: detector });
  const win = fm.create();

  let setBoundsCalls = 0;
  let setPosCalls = 0;
  const origSetBounds = win.setBounds.bind(win);
  const origSetPosition = win.setPosition.bind(win);
  win.setBounds = (b) => { setBoundsCalls++; return origSetBounds(b); };
  win.setPosition = (x, y) => { setPosCalls++; return origSetPosition(x, y); };

  fm.beginMove();
  fm.moveBy(-20, -15);
  fm.moveBy(-10, -10);
  fm.finishMove();
  assert(setPosCalls >= 2, `Expected setPosition calls during moveBy, got ${setPosCalls}`);
  assert(setBoundsCalls === 0, `Expected 0 setBounds calls during drag, got ${setBoundsCalls}`);

  // setContentSize must clamp to max allowed dimensions (380x420)
  fm.setContentSize(1528, 952);
  const clamped = win.getBounds();
  assert(clamped.width <= 380 && clamped.height <= 420, `Expected clamped size <= 380x420, got ${clamped.width}x${clamped.height}`);

  // ensureOnScreenBounds must reset oversized window bounds back to safe target size
  win.setBounds({ x: 4, y: 4, width: 1528, height: 952 });
  fm.ensureOnScreenBounds();
  const reset = win.getBounds();
  assert(reset.width <= 380 && reset.height <= 420, `Expected reset size <= 380x420, got ${reset.width}x${reset.height}`);

  fm.destroy();
  assert(stopped === true, "destroy() should call fullscreenDetector.stop()");
});

test("FloatingManager autonomous presence state machine transitions cleanly", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000", autonomousPresence: true });
  const win = fm.create();
  assert(fm.presenceState === "IDLE_HIDDEN", `Expected IDLE_HIDDEN, got ${fm.presenceState}`);
  assert(fm.shouldShow() === false, "Should stay hidden when idle in autonomous mode");

  // Main window visible queues the nudge and replays it automatically once hidden
  fm.setSuppressedByMainWindow(true);
  assert(fm.showNudge({ id: "n-sup", message: "Hi!" }) === false, "Should not show while main window is open");
  assert(fm._pendingNudge?.id === "n-sup", "Should queue pending nudge while main window is open");
  fm.setSuppressedByMainWindow(false);
  assert(fm.presenceState === "ENTERING", `Expected ENTERING from replayed nudge, got ${fm.presenceState}`);
  assert(fm.shouldShow() === true, "Should be visible during ENTERING");
  assert(win.sent.some((m) => m.ch === "companion:floating-presence" && m.data.state === "ENTERING"), "Should notify renderer of ENTERING");
  assert(win.sent.some((m) => m.ch === "companion:floating-nudge" && m.data.id === "n-sup"), "Should replay queued nudge to renderer");

  // Subsequent nudge while already visible transitions cleanly to VISIBLE
  assert(fm.showNudge({ id: "n-auto", message: "Time to stretch!" }) === true, "Nudge should show while visible");
  assert(fm.presenceState === "VISIBLE", `Expected VISIBLE when already open, got ${fm.presenceState}`);

  // Dragging moves into INTERACTING and pauses auto-hide
  fm.beginMove();
  assert(fm.presenceState === "INTERACTING", `Expected INTERACTING on drag, got ${fm.presenceState}`);
  fm.finishMove();
  assert(fm.presenceState === "VISIBLE", `Expected VISIBLE after drag, got ${fm.presenceState}`);

  // Snooze blocks nudges until expiry
  fm.snoozeFor(10);
  assert(fm.presenceState === "EXITING" || fm.presenceState === "SNOOZED", `Expected EXITING/SNOOZED, got ${fm.presenceState}`);
  assert(fm.showNudge({ id: "n-snz", message: "Blocked!" }) === false, "Snooze must block nudges");

  // DND blocks nudges
  fm.setDnd(true);
  assert(fm.presenceState === "DND", `Expected DND, got ${fm.presenceState}`);
  assert(fm.showNudge({ id: "n-dnd", message: "Blocked!" }) === false, "DND must block nudges");

  // Fullscreen suppression blocks autonomous nudges
  fm.setDnd(false);
  fm.snoozedUntil = null;
  fm.suppressedByFullscreen = true;
  assert(fm.showNudge({ id: "n-fs", message: "Blocked!" }) === false, "Fullscreen must block nudges");
  fm.suppressedByFullscreen = false;

  // Manual bringToFront fallback still works
  fm.bringToFront();
  assert(fm.presenceState === "VISIBLE", `Expected VISIBLE after bringToFront, got ${fm.presenceState}`);
  assert(fm.shouldShow() === true, "bringToFront should show Nikki");

  fm.destroy();
});

test("FloatingManager timed DND persists across restarts and clears expired state cleanly", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000", autonomousPresence: true });
  fm.create();

  // Timed DND (30 min) persists dndUntil and blocks nudges
  fm.setDndFor({ minutes: 30 });
  assert(fm.dnd === true && fm.dndMode === "timed", "Timed DND should be active");
  assert(typeof fm.dndUntil === "number" && fm.dndUntil > Date.now(), "dndUntil should be in the future");
  assert(fm.store.get("dnd") === true && fm.store.get("dndUntil") === fm.dndUntil, "DND should persist to store");
  assert(fm.showNudge({ id: "dnd-blk", message: "Nope" }) === false, "Timed DND must block nudges");

  // Focus DND clears only when clearFocusDnd() is called
  fm.setDndFor({ mode: "focus" });
  assert(fm.dnd === true && fm.dndMode === "focus" && fm.dndUntil === null, "Focus DND should stay active without timer");
  let expiredCalled = false;
  fm.onDndExpired = () => { expiredCalled = true; };
  fm.clearFocusDnd();
  assert(fm.dnd === false && expiredCalled === true, "clearFocusDnd should resume and trigger re-evaluation callback");

  // Simulate restart with expired persisted DND -> auto-resumes on construction
  fm.store.set("dnd", true);
  fm.store.set("dndMode", "timed");
  fm.store.set("dndUntil", Date.now() - 60_000);
  const fm2 = new FloatingManager({ baseUrl: "http://localhost:3000", autonomousPresence: true });
  assert(fm2.dnd === false && fm2.dndUntil === null, "Expired persisted DND should auto-resume on restart");
  fm2.destroy();

  fm.destroy();
});

test("MovementEngine manages all 10 states, respects bounds/drag/blocking, and cleans up timers", () => {
  const { MovementEngine, MOVEMENT_STATES, CHARACTER_ANIMS } = require("./movementEngine");
  const expectedStates = [
    "IDLE", "WANDERING", "WALKING", "APPROACHING", "RESTING",
    "INTERACTING", "DRAGGING", "ENTERING", "EXITING", "HIDDEN",
  ];
  for (const s of expectedStates) {
    assert(MOVEMENT_STATES[s] === s, `Missing movement state ${s}`);
    assert(typeof CHARACTER_ANIMS[s] === "string", `Missing animation mapping for ${s}`);
  }

  let pos = { x: 1200, y: 700 };
  const wa = { x: 0, y: 0, width: 1536, height: 960 };
  const seen = [];
  const eng = new MovementEngine({
    getPosition: () => pos,
    setPosition: (x, y) => { pos = { x, y }; },
    getSize: () => ({ width: 112, height: 112 }),
    getWorkArea: () => wa,
    onStateChange: (snap) => seen.push(snap.movementState),
    minPauseMs: 60_000,
    maxPauseMs: 60_000,
    stepMs: 10,
    randomFn: () => 0.2,
  });

  // Blocked by default -> HIDDEN
  assert(eng.state === "HIDDEN", "Should start HIDDEN");
  assert(eng.wanderOnce() === false, "Blocked engine must not wander");

  // Unblock -> IDLE
  eng.setBlocked(false);
  assert(eng.state === "IDLE", "Unblocked engine should enter IDLE");

  // Presence states sync cleanly
  eng.setPresenceState("ENTERING");
  assert(eng.state === "ENTERING", "Should sync ENTERING");
  eng.setPresenceState("EXITING");
  assert(eng.state === "EXITING", "Should sync EXITING");
  eng.setPresenceState("VISIBLE");
  assert(eng.state === "IDLE", "Should return to IDLE when VISIBLE");

  // Walk & approach
  assert(eng.walkTo(2000, -500, 300) === true, "walkTo should start movement");
  assert(eng.state === "WALKING", "Should be WALKING");
  assert(eng._moveTarget.x <= wa.width - 112 && eng._moveTarget.y >= 12, "Target must clamp inside workArea");

  // Drag stops autonomous movement immediately
  eng.beginDrag();
  assert(eng.state === "DRAGGING", "Should enter DRAGGING");
  assert(eng._moveTimer === null, "Drag must stop active move timer immediately");
  eng.endDrag();
  assert(eng.state === "IDLE", "Should return to IDLE after drag");

  // Approach & restAtEdge
  assert(eng.approach({ x: 1300, y: 780 }) === true, "approach should start");
  assert(eng.state === "APPROACHING", "Should be APPROACHING");
  assert(eng.restAtEdge() === true, "restAtEdge should start");
  assert(eng.state === "WALKING", "restAtEdge walks to edge");

  // Interacting stops movement
  eng.setInteracting(true);
  assert(eng.state === "INTERACTING", "Should enter INTERACTING");
  assert(eng._moveTimer === null, "Interacting must stop move timer");
  eng.setInteracting(false);
  assert(eng.state === "IDLE", "Should return to IDLE after interaction");

  // Blocking hides & clears timers
  eng.setBlocked(true);
  assert(eng.state === "HIDDEN", "Blocking should enter HIDDEN");
  assert(eng._moveTimer === null && eng._scheduleTimer === null, "Blocking must clear timers");

  eng.destroy();
  assert(eng.destroyed === true && eng.state === "HIDDEN", "destroy() must mark destroyed and clear state");
});

test("PersonalityEngine covers all 9 states, playful accountability, adaptive reactions, and initiative", () => {
  const { PersonalityEngine, PERSONALITY_STATES, STATE_EXPRESSIONS } = require("./personalityEngine");
  const expected = [
    "curious", "happy", "playfully_annoyed", "concerned",
    "excited", "sleepy", "proud", "thinking", "calm",
  ];
  for (const s of expected) {
    assert(Object.values(PERSONALITY_STATES).includes(s), `Missing personality state ${s}`);
    assert(STATE_EXPRESSIONS[s]?.pose && STATE_EXPRESSIONS[s]?.anim, `Missing expression for ${s}`);
  }

  let now = 1_000_000;
  const pe = new PersonalityEngine({ nowFn: () => now, cooldownMs: 60_000, maxFollowUps: 3, stopSpaceMs: 300_000 });

  // 1. Escalating playful accountability on repeated postponement
  const first = pe.buildAccountabilityLine("website", "your website");
  assert(first.personalityState === "curious" && first.message.includes("15 minutes"), "1st reminder should be curious");
  const snz1 = pe.reactToResponse("snooze", { topicKey: "website", label: "your website" });
  assert(snz1.message.includes("coming back"), "1st snooze should stay playful");
  const snz2 = pe.reactToResponse("snooze", { topicKey: "website", label: "your website" });
  assert(snz2.personalityState === "playfully_annoyed" && snz2.message.includes("AHEM"), "Repeated snooze should trigger playful annoyance");

  // 2. Follow-up limit respected after maxFollowUps
  pe.reactToResponse("snooze", { topicKey: "website", label: "your website" });
  assert(pe.buildAccountabilityLine("website", "your website") === null, "Must stop after maxFollowUps");

  // 3. Different explanations produce distinct adaptive reactions
  assert(pe.reactToResponse("done", { topicKey: "website", label: "your website" }).personalityState === "proud");
  assert(pe.getPostponeCount("website") === 0, "Completion must reset postponement counter");
  assert(pe.reactToResponse("tired").personalityState === "concerned");
  assert(pe.reactToResponse("stuck", { label: "CSS" }).personalityState === "thinking");
  assert(pe.reactToResponse("not_in_mood").personalityState === "calm");

  // 4. Independent initiative across scenarios
  now += 120_000;
  assert(pe.evaluateInitiative({ taskJustCompleted: true, ignoreCooldown: true }).personalityState === "proud");
  assert(pe.evaluateInitiative({ goalProgressMade: true, goalTitle: "AI project", ignoreCooldown: true }).personalityState === "excited");
  assert(pe.evaluateInitiative({ lowMood: true, ignoreCooldown: true }).personalityState === "concerned");
  assert(pe.evaluateInitiative({ localHour: 23, isActiveLateNight: true, ignoreCooldown: true }).personalityState === "sleepy");
  assert(pe.evaluateInitiative({ missedItemTitle: "DSA", ignoreCooldown: true }).personalityState === "thinking");
  const noTt1 = pe.evaluateInitiative({ hasScheduleToday: false, localHour: 10, ignoreCooldown: true });
  const noTt2 = pe.evaluateInitiative({ hasScheduleToday: false, localHour: 10, ignoreCooldown: true });
  assert(noTt1.personalityState === "curious" && noTt1.message !== noTt2.message, "Must vary wording instead of repeating exact message");
  assert(pe.evaluateInitiative({ hasFreeTime: true, neglectedGoalTitle: "Dance", ignoreCooldown: true }).personalityState === "curious");

  // 5. Semantic repetition prevention & remembering user's answer
  const pe2 = new PersonalityEngine({ nowFn: () => now, cooldownMs: 60_000, maxFollowUps: 3, stopSpaceMs: 300_000 });
  const late1 = pe2.evaluateInitiative({ localHour: 6, isActiveLateNight: true, ignoreCooldown: true });
  assert(late1.personalityState === "sleepy", "Early-morning active check-in should be sleepy");
  const follow = pe2.reactToResponse("could_not_sleep", { topicKey: "late_night" });
  assert(follow.nextTrigger === "sleep_support" && follow.message.includes("sleep just refusing"), "Couldn't sleep should trigger empathetic follow-up");
  const nextLate = pe2.evaluateInitiative({ localHour: 6, isActiveLateNight: true, ignoreCooldown: true });
  assert(nextLate.message !== late1.message && nextLate.message.includes("Still waiting on sleep"), "Next interaction must acknowledge previous answer, not repeat original question");

  // 6. Explicit stop respects space and suppresses initiative
  pe.reactToResponse("stop");
  assert(pe.isRespectingSpace() === true, "Stop must enter respecting-space mode");
  assert(pe.evaluateInitiative({ hasScheduleToday: false, localHour: 10, ignoreCooldown: true }) === null, "Must stay silent when user asked for space");
});

test("FloatingManager returnToIdle keeps Nikki visible while dismissing bubble", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000", autonomousPresence: true });
  fm.create();
  fm.showNudge({ id: "n-idle", trigger: "general_checkin", message: "Hey!" });
  fm.returnToIdle();
  assert(fm.presenceState === "VISIBLE", `Expected VISIBLE after returnToIdle, got ${fm.presenceState}`);
  assert(fm.shouldShow() === true, "Nikki must stay visible after ordinary conversation ends");
  assert(fm._hasActiveNudge === false, "Bubble nudge flag should clear on returnToIdle");
  fm.destroy();
});

test("FloatingManager hides when paused, DND, or fullscreen suppressed", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000" });
  fm.create();
  assert(fm.shouldShow() === true, "Initially shouldShow is true");

  fm.setSuppressedByMainWindow(true);
  assert(fm.shouldShow() === false, "Should hide while main Companion window is open");
  fm.setSuppressedByMainWindow(false);
  assert(fm.shouldShow() === true, "Should reappear when main Companion window is hidden/minimized");

  fm.setPaused(true);
  assert(fm.shouldShow() === false, "Should hide when paused");
  fm.setPaused(false);
  assert(fm.shouldShow() === true, "Should show when resumed");

  fm.setDnd(true);
  assert(fm.shouldShow() === false, "Should hide in DND mode");
  fm.setDnd(false);

  fm.suppressedByFullscreen = true;
  assert(fm.shouldShow() === false, "Should hide during fullscreen app");
  fm.setAllowOverFullscreen(true);
  assert(fm.shouldShow() === true, "Should show when allowOverFullscreen is enabled");
  fm.destroy();
});

test("FloatingManager forwards nudges only when not paused/DND/suppressed", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000" });
  const win = fm.create();
  const nudge = { id: "n1", trigger: "task_overdue", message: "Hey!", pose: "concerned" };

  assert(fm.showNudge(nudge) === true, "Should forward nudge when active");
  assert(
    win.sent.some((m) => m.ch === "companion:floating-nudge" && m.data.id === "n1"),
    "Nudge should be sent to floating renderer"
  );

  fm.setPaused(true);
  assert(fm.showNudge(nudge) === false, "Should suppress nudge when paused");
  fm.destroy();
});

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${err.message}`);
    failed++;
  }
}

await asyncTest("FullscreenDetector recognizes Windows QUNS suppression states", async () => {
  assert(!SUPPRESSED_STATES.has(2) && SUPPRESSED_STATES.has(3) && SUPPRESSED_STATES.has(4) && !SUPPRESSED_STATES.has(6));
  const detector = new FullscreenDetector({
    queryFn: async () => ({ suppressed: true, quietTime: false, stateCode: 3 }),
  });
  const res = await detector.check();
  assert(res.suppressed === true && res.stateCode === 3, "Should detect D3D fullscreen");
});

test("TrayManager supports Start with Windows toggle", () => {
  let toggled = false;
  const tm = new TrayManager({
    onOpen: () => {},
    onShowHideNikki: () => {},
    onPause: () => {},
    onResume: () => {},
    onToggleAutoLaunch: () => {
      toggled = true;
    },
    onExit: () => {},
    getNikkiVisible: () => true,
    getNikkiPaused: () => false,
    getAutoLaunch: () => true,
  });
  const item = tm.tray.menu.items.find((i) => i.label === "Launch at login");
  assert(item, "Should have Launch at login menu item");
  assert(item.checked === true, "Should reflect getAutoLaunch state");
  item.click();
  assert(toggled === true, "Should invoke onToggleAutoLaunch callback");
  tm.destroy();
});

test("TrayManager exposes Send test notification", () => {
  let sent = false;
  const tm = new TrayManager({
    onOpen: () => {}, onShowHideNikki: () => {}, onPause: () => {}, onResume: () => {}, onExit: () => {},
    onSendTestNotification: () => { sent = true; },
    getNikkiVisible: () => true, getNikkiPaused: () => false,
  });
  const item = tm.tray.menu.items.find((entry) => entry.label === "Send test notification");
  assert(item, "Tray should provide Send test notification");
  item.click();
  assert(sent === true, "Test notification menu item should call its handler");
  tm.destroy();
});

test("main process polls pending notifications through the shared Electron session", () => {
  const source = require("fs").readFileSync(join(__dirname, "main.js"), "utf8");
  assert(source.includes('session.fromPartition("persist:companion")'));
  assert(source.includes("/api/nikki/pending"));
  assert(source.includes("60_000"));
  assert(source.includes('"companion:auth-token"'));
  assert(source.includes('"Done"') && source.includes('"Snooze 15 min"') && source.includes('"Open"'));
});

test("FloatingManager loads local floating.html and blocks remote navigation", () => {
  const fs = require("fs");
  const floating = fs.readFileSync(join(__dirname, "floating.js"), "utf8");
  const html = fs.readFileSync(join(__dirname, "floating.html"), "utf8");
  assert(existsSync(join(__dirname, "floating.html")), "floating.html must exist");
  assert(floating.includes('loadFile(floatingHtmlPath)'), "FloatingManager must load local floating.html");
  assert(!floating.includes('/desktop/floating'), "FloatingManager must never load remote /desktop/floating URL");
  assert(floating.includes('will-navigate'), "FloatingManager must block navigation to remote pages");
  for (const label of [
    "Doing Now", "Already Done", "I'm Stuck", "Give Me 10 Min",
    "It's Urgent", "Continue Tomorrow", "Help Me Finish",
    "I'm Good", "Not Great", "Talk to Nikki", "I Need Space",
    "Plan Today", "Help Me Replan", "Later",
  ]) {
    assert(html.includes(label), `floating.html must include contextual action: ${label}`);
  }
  assert(html.includes("CharacterRenderer") && html.includes("char-anim-celebrate"), "floating.html must expose replaceable CharacterRenderer interface");
  assert(!html.includes("16, 185, 129") && !html.includes("#a7f3d0") && !html.includes("#bae6fd"), "floating.html must not contain old bright green/blue button colors");
  assert(html.includes("backdrop-filter: blur(18px"), "floating.html must use spatial frosted-glass styling");
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
  assert(styleMatch, "floating.html must have a <style> block");
  const openBraces = (styleMatch[1].match(/\{/g) || []).length;
  const closeBraces = (styleMatch[1].match(/\}/g) || []).length;
  assert(openBraces === closeBraces, `floating.html <style> braces must be balanced (${openBraces} { vs ${closeBraces} })`);
});

test("CharacterSanitizer and CharacterRegistry load female.svg and Male.svg safely", () => {
  const { sanitizeSvg } = require("./characterSanitizer");
  const { CharacterRegistry } = require("./characterRegistry");

  // Strips scripts, foreignObject, and inline event handlers, while keeping PNG data URIs
  const dirty = '<svg onload="alert(1)"><script>evil()</script><foreignObject>bad</foreignObject><image xlink:href="data:image/png;base64,AAAA" /><a xlink:href="javascript:alert(2)">x</a></svg>';
  const cleaned = sanitizeSvg(dirty);
  assert(!cleaned.includes("<script") && !cleaned.includes("foreignObject") && !cleaned.includes("onload=") && !cleaned.includes("javascript:"), "Sanitizer must strip dangerous SVG constructs");
  assert(cleaned.includes("data:image/png;base64,AAAA"), "Sanitizer must preserve safe raster PNG data URIs");

  const reg = new CharacterRegistry();
  assert(reg.getSelectedId() === "female", "female.svg should be default");
  const female = reg.loadCharacter("female");
  assert(female.svg.includes("<svg") && !female.svg.includes("<script"), "female.svg should load cleanly");
  const male = reg.selectCharacter("male");
  assert(male && male.id === "male" && male.svg.includes("<svg") && !male.svg.includes("<script"), "Male.svg should be selectable and clean");
  assert(reg.listCharacters().length === 2, "Both characters must be listed");
});

test("Floating avatar wires manual dragging and keeps click-through disabled", () => {
  const floating = require("fs").readFileSync(join(__dirname, "floating.js"), "utf8");
  const page = require("fs").readFileSync(join(__dirname, "..", "src", "app", "desktop", "floating", "page.tsx"), "utf8");
  const main = require("fs").readFileSync(join(__dirname, "main.js"), "utf8");
  const preload = require("fs").readFileSync(join(__dirname, "preload.js"), "utf8");
  assert(!floating.includes("setIgnoreMouseEvents"), "Floating window must not use click-through APIs");
  assert(!floating.includes("-webkit-app-region"), "Fallback renderer must not use CSS app-region dragging");
  assert(!main.includes("floating-ignore-mouse"), "Main process must not expose click-through IPC");
  assert(page.includes("onPointerDown={handlePointerDown}"), "Avatar must start manual drag");
  assert(page.includes("onPointerMove={handlePointerMove}"), "Avatar must move the window");
  assert(page.includes("moveFloatingWindow(pending.dx, pending.dy)"), "Manual drag must use requestAnimationFrame batching");
  assert(page.includes("Math.hypot(totalX, totalY) < 4"), "Drag should start after 4 pixels");
  assert(!page.includes("WebkitAppRegion: \"drag\""), "No CSS app-region drag should swallow clicks");
  assert(page.includes("setFloatingContentSize(width, height)"), "Renderer should resize window to content");
  assert(preload.includes('"companion:floating-move"'), "Preload should expose movement IPC");
  assert(main.includes('"companion:floating-move"'), "Main process should receive movement IPC");
  assert(page.includes("pointer-events-auto") && !page.includes("h-screen w-screen"), "Only content-sized targets should receive clicks");
});

test("Talk to Nikki uses acknowledged IPC and desktop Settings explains native test route", () => {
  const preload = require("fs").readFileSync(join(__dirname, "preload.js"), "utf8");
  const page = require("fs").readFileSync(join(__dirname, "..", "src", "app", "desktop", "floating", "page.tsx"), "utf8");
  const settings = require("fs").readFileSync(join(__dirname, "..", "src", "components", "settings", "NotificationSettingsSection.tsx"), "utf8");
  assert(preload.includes('ipcRenderer.invoke("companion:open-conversation"'), "Talk bridge should await main process");
  assert(page.includes("await window.companionDesktop.openMainConversation"), "Talk handler should await bridge result");
  assert(page.includes("setActionError(error instanceof Error"), "Talk errors should be visible in the bubble");
  assert(settings.includes("Windows native notifications are delivered automatically"), "Electron settings must explain native desktop notifications");
});

test("Tray menu exposes Open log file", () => {
  const tm = new TrayManager({
    onOpen: () => {}, onShowHideNikki: () => {}, onPause: () => {}, onResume: () => {}, onExit: () => {},
    onOpenLogFile: () => {}, getNikkiVisible: () => true, getNikkiPaused: () => false,
  });
  assert(tm.tray.menu.items.some((item) => item.label === "Open log file"), "Tray should provide Open log file");
  tm.destroy();
});

test("Floating route has no chat input and exposes avatar-contextual reminder actions", () => {
  const fs = require("fs");
  const source = fs.readFileSync(
    join(__dirname, "..", "src", "app", "desktop", "floating", "page.tsx"),
    "utf8"
  );
  assert(!source.includes("Reply to Nikki..."), "Must NOT render inline reply chat input");
  assert(!source.includes("<textarea"), "Must NOT render a message composer textarea");
  assert(source.includes("/api/nikki/nudge/action"), "Should post reminder actions to /api/nikki/nudge/action");
  assert(source.includes("/api/nikki/nudge?evaluate=1"), "Should poll /api/nikki/nudge?evaluate=1 for proactive reminders");
  assert(source.includes("handleAvatarClick"), "Avatar click should toggle the interaction menu");
  assert(source.includes("Talk to Nikki") && source.includes("Talk to me"), "Menu/bubble should render Talk to Nikki / Talk to me");
  assert(source.includes("[10, 25, 30]"), "Reminder should render 10, 25, and 30-minute snooze options");
  assert(source.includes("Doing Now"), "Reminder should render Doing Now");
  assert(source.includes("Done"), "Menu should render Done for reminders");
  assert(source.includes("Hide"), "Menu should render Hide");
  assert(source.includes("{nudge && ("), "Snooze and Done should only appear for an active reminder");
  assert(source.includes("nudge.message"), "Active reminders should render a compact message bubble");
});

test("Firebase session refresh and server outage responses stay distinct", () => {
  const fs = require("fs");
  const authContext = fs.readFileSync(join(__dirname, "..", "src", "context", "AuthContext.tsx"), "utf8");
  const authFetch = fs.readFileSync(join(__dirname, "..", "src", "lib", "api", "authFetch.ts"), "utf8");
  const requireUser = fs.readFileSync(join(__dirname, "..", "src", "lib", "api", "requireUser.ts"), "utf8");
  const firebaseAdmin = fs.readFileSync(join(__dirname, "..", "src", "lib", "firebase", "admin.ts"), "utf8");
  assert(authContext.includes("browserLocalPersistence"), "Electron should use durable Firebase auth persistence");
  assert(authFetch.includes("user.getIdToken(forceRefresh)") && authFetch.includes("readToken(true)"), "Protected API 401 should trigger one forced token refresh");
  assert(requireUser.includes("AUTH_VERIFICATION_UNAVAILABLE") && requireUser.includes(", 503,"), "Firebase verification outages should return 503");
  assert(firebaseAdmin.includes("verifyIdToken(idToken, true)"), "Backend should detect revoked Firebase sessions");
});

test("FloatingManager persists visibility across restarts", () => {
  const fm = new FloatingManager({ baseUrl: "http://localhost:3000" });
  fm.create();
  fm.setVisible(false);
  assert(fm.store.get("visible") === false, "Should persist visible=false in store");
  fm.setVisible(true);
  assert(fm.store.get("visible") === true, "Should persist visible=true in store");
  fm.destroy();
});

test("main.js disables backgroundThrottling, supports --startup, and handles did-fail-load", () => {
  const fs = require("fs");
  const source = fs.readFileSync(join(__dirname, "main.js"), "utf8");
  assert(source.includes("backgroundThrottling: false"), "Should keep background timers active when hidden");
  assert(source.includes("setLoginItemSettings"), "Should support Start with Windows via setLoginItemSettings");
  assert(source.includes("--startup"), "Should support silent --startup launch");
  assert(source.includes("did-fail-load"), "Should retry loading when offline");
  assert(source.includes("companion:open-conversation-id"), "Should support opening new conversation directly");
});

// ── Summary ──────────────────────────────────────────────────────────────────

console.log(`\n${"═".repeat(50)}`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log(`${"═".repeat(50)}\n`);

// Restore module require
Module.prototype.require = origRequire;
Module._resolveFilename = originalResolve;

process.exit(failed > 0 ? 1 : 0);

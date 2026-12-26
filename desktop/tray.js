/**
 * Companion Desktop — System Tray Manager
 *
 * Creates and manages the Windows system tray icon and context menu.
 * The tray provides:
 *   - Open Companion
 *   - Show / Hide Nikki
 *   - Pause Nikki / Resume Nikki
 *   - ─── separator ───
 *   - Exit Companion
 *
 * The menu dynamically updates based on:
 *   - Nikki visibility state
 *   - Nikki pause state
 *   - Authentication state
 *   - Online/offline status
 */

const { Tray, Menu, nativeImage } = require("electron");
const path = require("path");

class TrayManager {
  /**
   * @param {object} callbacks
   * @param {() => void} callbacks.onOpen
   * @param {() => void} callbacks.onShowHideNikki
   * @param {() => void} callbacks.onPause
   * @param {() => void} callbacks.onResume
   * @param {() => void} [callbacks.onToggleDnd]
   * @param {() => void} [callbacks.onToggleAllowFullscreen]
   * @param {() => void} [callbacks.onToggleAutoLaunch]
   * @param {() => void} [callbacks.onSendTestNotification]
   * @param {() => void} [callbacks.onOpenLogFile]
   * @param {() => void} callbacks.onExit
   * @param {() => boolean} callbacks.getNikkiVisible
   * @param {() => boolean} callbacks.getNikkiPaused
   * @param {() => boolean} [callbacks.getNikkiDnd]
   * @param {() => boolean} [callbacks.getAllowFullscreen]
   * @param {() => boolean} [callbacks.getAutoLaunch]
   */
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.hasShownBalloon = false;
    this.authenticated = false;
    this.online = true;
    this.tray = null;
    this.contextMenu = null;

    this._createTray();
  }

  _createTray() {
    const iconPath = path.join(__dirname, "icons", "tray-icon.png");
    let icon;
    try {
      icon = nativeImage.createFromPath(iconPath);
      // Resize for tray (Windows expects 16x16 or 32x32)
      icon = icon.resize({ width: 16, height: 16 });
    } catch {
      // Fallback: create a simple colored square
      icon = nativeImage.createEmpty();
    }

    this.tray = new Tray(icon);
    this.tray.setToolTip("Companion — Nikki is here ✨");

    // Double-click on tray icon opens the window (Windows convention).
    this.tray.on("double-click", () => {
      this.callbacks.onOpen();
    });

    this.updateMenu();
  }

  /**
   * Rebuild and apply the context menu based on current state.
   */
  updateMenu() {
    if (!this.tray) return;

    const nikkiVisible = this.callbacks.getNikkiVisible();
    const nikkiPaused = this.callbacks.getNikkiPaused();
    const nikkiDnd = this.callbacks.getNikkiDnd ? this.callbacks.getNikkiDnd() : false;
    const allowFullscreen = this.callbacks.getAllowFullscreen
      ? this.callbacks.getAllowFullscreen()
      : false;
    const autoLaunch = this.callbacks.getAutoLaunch
      ? this.callbacks.getAutoLaunch()
      : false;

    const statusLabel = this._getStatusLabel();

    const menuTemplate = [
      {
        label: "Open Companion",
        click: () => {
          console.log("[Tray] Clicked: Open Companion");
          this.callbacks.onOpen();
        },
      },
      { type: "separator" },
      {
        label: nikkiVisible ? "Hide Nikki" : "Show Nikki",
        click: () => {
          console.log(`[Tray] Clicked: ${nikkiVisible ? "Hide Nikki" : "Show Nikki"}`);
          this.callbacks.onShowHideNikki();
        },
      },
      {
        label: "Bring Nikki to Front",
        click: () => {
          console.log("[Tray] Clicked: Bring Nikki to Front");
          if (this.callbacks.onBringNikkiToFront) {
            this.callbacks.onBringNikkiToFront();
          }
        },
      },
      {
        label: "Pause Nikki",
        type: "checkbox",
        checked: nikkiPaused,
        click: () => {
          console.log("[Tray] Clicked: Pause Nikki");
          if (this.callbacks.onTogglePause) {
            this.callbacks.onTogglePause();
          } else if (nikkiPaused && this.callbacks.onResume) {
            this.callbacks.onResume();
          } else if (!nikkiPaused && this.callbacks.onPause) {
            this.callbacks.onPause();
          }
        },
      },
      {
        label: "Do Not Disturb",
        type: "checkbox",
        checked: nikkiDnd,
        click: () => {
          console.log("[Tray] Clicked: Do Not Disturb");
          if (this.callbacks.onToggleDnd) {
            this.callbacks.onToggleDnd();
          }
        },
      },
      ...(this.callbacks.onSetDndDuration
        ? [
            {
              label: "Do Not Disturb For…",
              submenu: [
                { label: "15 minutes", click: () => this.callbacks.onSetDndDuration({ minutes: 15 }) },
                { label: "30 minutes", click: () => this.callbacks.onSetDndDuration({ minutes: 30 }) },
                { label: "1 hour", click: () => this.callbacks.onSetDndDuration({ minutes: 60 }) },
                { label: "2 hours", click: () => this.callbacks.onSetDndDuration({ minutes: 120 }) },
                { label: "Until focus session ends", click: () => this.callbacks.onSetDndDuration({ mode: "focus" }) },
                { label: "Until I resume", click: () => this.callbacks.onSetDndDuration({ mode: "manual" }) },
                { type: "separator" },
                { label: "Resume now", click: () => this.callbacks.onSetDndDuration({ clear: true }) },
              ],
            },
          ]
        : []),
      {
        label: "Allow Over Full-Screen",
        type: "checkbox",
        checked: allowFullscreen,
        click: () => {
          console.log("[Tray] Clicked: Allow Over Full-Screen");
          if (this.callbacks.onToggleAllowFullscreen) {
            this.callbacks.onToggleAllowFullscreen();
          }
        },
      },
      ...(this.callbacks.onToggleActivityAwareness
        ? [
            {
              label: "Activity awareness (private)",
              type: "checkbox",
              checked: this.callbacks.getActivityAwareness
                ? Boolean(this.callbacks.getActivityAwareness())
                : false,
              click: () => {
                console.log("[Tray] Clicked: Activity awareness (private)");
                this.callbacks.onToggleActivityAwareness();
              },
            },
          ]
        : []),
      ...(this.callbacks.getCharacters && this.callbacks.onSelectCharacter
        ? [
            {
              label: "Character",
              submenu: this.callbacks.getCharacters().map((ch) => ({
                label: ch.label,
                type: "radio",
                checked: Boolean(ch.selected),
                click: () => {
                  console.log(`[Tray] Selected character: ${ch.id}`);
                  this.callbacks.onSelectCharacter(ch.id);
                },
              })),
            },
          ]
        : []),
      {
        label: "Launch at login",
        type: "checkbox",
        checked: autoLaunch,
        click: () => {
          console.log("[Tray] Clicked: Launch at login");
          if (this.callbacks.onToggleAutoLaunch) {
            this.callbacks.onToggleAutoLaunch();
          }
        },
      },
      {
        label: "Send test notification",
        click: () => {
          console.log("[Tray] Clicked: Send test notification");
          this.callbacks.onSendTestNotification?.();
        },
      },
      {
        label: "Open log file",
        click: () => this.callbacks.onOpenLogFile?.(),
      },
      { type: "separator" },
      {
        label: statusLabel,
        enabled: false,
      },
      { type: "separator" },
      {
        label: "Exit Companion",
        click: () => {
          console.log("[Tray] Clicked: Exit Companion");
          this.callbacks.onExit();
        },
      },
    ];

    this.contextMenu = Menu.buildFromTemplate(menuTemplate);
    this.tray.setContextMenu(this.contextMenu);
  }

  /**
   * Returns a human-readable status line for the tray menu.
   */
  _getStatusLabel() {
    if (!this.online) return "⚠ Offline";
    if (!this.authenticated) return "⚠ Not signed in";
    const paused = this.callbacks.getNikkiPaused();
    if (paused) return "⏸ Nikki paused";
    const dnd = this.callbacks.getNikkiDnd ? this.callbacks.getNikkiDnd() : false;
    if (dnd) return "🌙 Do Not Disturb";
    return "✨ Nikki is active";
  }

  /**
   * Update authentication state and refresh the menu.
   * @param {{ authenticated: boolean }} state
   */
  setAuthState(state) {
    this.authenticated = Boolean(state?.authenticated);
    this.updateMenu();

    // Update tooltip
    if (this.tray) {
      this.tray.setToolTip(
        this.authenticated
          ? "Companion — Nikki is here ✨"
          : "Companion — Please sign in"
      );
    }
  }

  /**
   * Update online/offline status and refresh the menu.
   * @param {boolean} isOnline
   */
  setOnlineStatus(isOnline) {
    this.online = Boolean(isOnline);
    this.updateMenu();

    if (this.tray) {
      if (!this.online) {
        this.tray.setToolTip("Companion — Offline");
      } else {
        this.tray.setToolTip(
          this.authenticated
            ? "Companion — Nikki is here ✨"
            : "Companion — Please sign in"
        );
      }
    }
  }

  /**
   * Show a Windows balloon notification from the tray icon.
   * @param {string} title
   * @param {string} content
   */
  showBalloon(title, content) {
    if (!this.tray) return;
    this.tray.displayBalloon({
      title,
      content,
      iconType: "info",
    });
  }

  /**
   * Destroy the tray icon (called on app quit).
   */
  destroy() {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}

module.exports = { TrayManager };

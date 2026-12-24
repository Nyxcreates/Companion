/**
 * Companion Desktop — Privacy-Preserving Foreground Activity Monitor
 *
 * Detects ONLY:
 *   - Foreground process name (used strictly in-memory to map to a broad category)
 *   - Broad activity category (studying_reading, coding_work, entertainment, communication, meetings, unknown)
 *   - Approximate continuous duration in the current category (minutes)
 *   - System idle time (seconds, via Electron powerMonitor)
 *
 * Privacy guarantees:
 *   - NEVER reads window titles, screenshots, keystrokes, clipboard, messages, or documents.
 *   - NEVER assumes website category from generic browser processes (chrome/edge/firefox -> unknown).
 *   - NEVER persists raw activity history to disk.
 *   - NEVER sends process names to the backend — only the broad category and duration.
 *   - Explicit user opt-in (disabled by default) and toggleable from the system tray.
 *
 * Performance:
 *   - Single persistent PowerShell helper that compiles Win32 P/Invoke ONCE (no repeated csc.exe).
 */

const { spawn } = require("child_process");

const PS_FG_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinFgProcess {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq "QUIT") { break }
  try {
    $hwnd = [WinFgProcess]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
      [Console]::Out.WriteLine("")
    } else {
      [uint32]$pidOut = 0
      [void][WinFgProcess]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
      if ($pidOut -gt 0) {
        $p = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
        if ($p) {
          [Console]::Out.WriteLine($p.ProcessName)
        } else {
          [Console]::Out.WriteLine("")
        }
      } else {
        [Console]::Out.WriteLine("")
      }
    }
  } catch {
    [Console]::Out.WriteLine("")
  }
  [Console]::Out.Flush()
}
`.trim();

const BROWSER_PROCESSES = new Set([
  "chrome",
  "msedge",
  "firefox",
  "brave",
  "opera",
  "vivaldi",
  "arc",
  "chromium",
  "safari",
]);

const MEETING_PROCESSES = new Set([
  "zoom",
  "teams",
  "ms-teams",
  "webex",
  "skype",
  "gotomeeting",
  "obs64",
]);

const CODING_WORK_PROCESSES = new Set([
  "code",
  "cursor",
  "devenv",
  "rider64",
  "pycharm64",
  "pycharm",
  "idea64",
  "webstorm64",
  "clion64",
  "goland64",
  "windowsterminal",
  "wt",
  "powershell",
  "pwsh",
  "cmd",
  "postman",
  "insomnia",
  "dbeaver",
]);

const STUDYING_READING_PROCESSES = new Set([
  "acrobat",
  "acrord32",
  "sumatrapdf",
  "foxitpdfreader",
  "foxitreader",
  "zotero",
  "obsidian",
  "notion",
  "onenote",
  "winword",
  "powerpnt",
  "excel",
  "anki",
  "kindle",
  "calibre",
]);

const ENTERTAINMENT_PROCESSES = new Set([
  "netflix",
  "spotify",
  "vlc",
  "wmplayer",
  "mpc-hc64",
  "mpc-be64",
  "mpv",
  "steam",
  "epicgameslauncher",
]);

const COMMUNICATION_PROCESSES = new Set([
  "whatsapp",
  "whatsapp.root",
  "telegram",
  "discord",
  "slack",
  "outlook",
  "thunderbird",
  "mailspring",
]);

const ACTIVITY_CATEGORIES = Object.freeze({
  STUDYING_READING: "studying_reading",
  CODING_WORK: "coding_work",
  ENTERTAINMENT: "entertainment",
  COMMUNICATION: "communication",
  MEETINGS: "meetings",
  UNKNOWN: "unknown",
});

/**
 * Pure categorizer: maps a raw process name to a broad activity category.
 * Generic browser processes intentionally map to "unknown" because the process
 * name alone never reveals whether the user is studying or relaxing.
 */
function categorizeProcessName(rawName) {
  if (!rawName || typeof rawName !== "string") return ACTIVITY_CATEGORIES.UNKNOWN;
  const name = rawName.trim().toLowerCase().replace(/\.exe$/i, "");
  if (!name || BROWSER_PROCESSES.has(name)) return ACTIVITY_CATEGORIES.UNKNOWN;
  if (MEETING_PROCESSES.has(name)) return ACTIVITY_CATEGORIES.MEETINGS;
  if (CODING_WORK_PROCESSES.has(name)) return ACTIVITY_CATEGORIES.CODING_WORK;
  if (STUDYING_READING_PROCESSES.has(name)) return ACTIVITY_CATEGORIES.STUDYING_READING;
  if (ENTERTAINMENT_PROCESSES.has(name)) return ACTIVITY_CATEGORIES.ENTERTAINMENT;
  if (COMMUNICATION_PROCESSES.has(name)) return ACTIVITY_CATEGORIES.COMMUNICATION;
  return ACTIVITY_CATEGORIES.UNKNOWN;
}

const HELPER_RETRY_COOLDOWN_MS = 60_000;
const QUERY_TIMEOUT_MS = 3500;
const POLL_INTERVAL_MS = 60_000;

class ActivityMonitor {
  /**
   * @param {object} [options]
   * @param {boolean} [options.enabled=false]
   * @param {() => Promise<string>} [options.queryProcessFn]
   * @param {() => number} [options.getIdleSecondsFn]
   * @param {() => number} [options.nowFn]
   */
  constructor(options = {}) {
    this.enabled = Boolean(options.enabled);
    this.queryProcessFn = options.queryProcessFn || (() => this._queryForegroundProcess());
    this.getIdleSecondsFn = options.getIdleSecondsFn || (() => 0);
    this.nowFn = options.nowFn || (() => Date.now());

    this._proc = null;
    this._ready = false;
    this._buffer = "";
    this._pendingResolve = null;
    this._pendingTimer = null;
    this._cooldownUntil = 0;
    this._stopped = false;
    this._inFlight = false;
    this._pollTimer = null;

    this._currentCategory = ACTIVITY_CATEGORIES.UNKNOWN;
    this._categoryStartedAt = this.nowFn();
    this._lastIdleSeconds = 0;
  }

  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    if (next) {
      this._stopped = false;
      this._currentCategory = ACTIVITY_CATEGORIES.UNKNOWN;
      this._categoryStartedAt = this.nowFn();
      this.start();
    } else {
      this._stopTimer();
      this._stopHelper();
      this._currentCategory = ACTIVITY_CATEGORIES.UNKNOWN;
      this._categoryStartedAt = this.nowFn();
    }
  }

  start() {
    if (!this.enabled || this._pollTimer) return;
    this._stopped = false;
    void this.sample();
    this._pollTimer = setInterval(() => void this.sample(), POLL_INTERVAL_MS);
    this._pollTimer.unref?.();
  }

  async sample() {
    if (!this.enabled || this._stopped || this._inFlight) {
      return this.getContext();
    }
    this._inFlight = true;
    try {
      const idleSeconds = Math.max(0, Math.round(Number(this.getIdleSecondsFn()) || 0));
      this._lastIdleSeconds = idleSeconds;
      // If user has been idle >= 5 minutes, treat activity as unknown and reset continuous timer.
      if (idleSeconds >= 300) {
        if (this._currentCategory !== ACTIVITY_CATEGORIES.UNKNOWN) {
          this._currentCategory = ACTIVITY_CATEGORIES.UNKNOWN;
          this._categoryStartedAt = this.nowFn();
        }
        return this.getContext();
      }
      const procName = await this.queryProcessFn();
      const nextCategory = categorizeProcessName(procName);
      if (nextCategory !== this._currentCategory) {
        this._currentCategory = nextCategory;
        this._categoryStartedAt = this.nowFn();
      }
      return this.getContext();
    } catch {
      return this.getContext();
    } finally {
      this._inFlight = false;
    }
  }

  /**
   * Returns strictly sanitized context safe to pass to the backend.
   * NEVER includes process names or window titles.
   */
  getContext() {
    if (!this.enabled) return null;
    const durationMinutes = Math.max(0, Math.floor((this.nowFn() - this._categoryStartedAt) / 60_000));
    return {
      category: this._currentCategory,
      durationMinutes,
      idleSeconds: this._lastIdleSeconds,
      localHour: new Date(this.nowFn()).getHours(),
    };
  }

  _ensureHelper() {
    if (this._stopped || process.platform !== "win32") return null;
    if (this._proc && !this._proc.killed) return this._proc;
    if (Date.now() < this._cooldownUntil) return null;
    try {
      const proc = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", PS_FG_HELPER_SCRIPT],
        { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }
      );
      proc.unref?.();
      this._proc = proc;
      this._ready = false;
      this._buffer = "";

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        this._buffer += chunk;
        let idx;
        while ((idx = this._buffer.indexOf("\n")) !== -1) {
          const line = this._buffer.slice(0, idx).trim();
          this._buffer = this._buffer.slice(idx + 1);
          if (line === "READY") {
            this._ready = true;
            if (this._pendingResolve && proc.stdin && !proc.stdin.destroyed) {
              try { proc.stdin.write("Q\n"); } catch { this._resolvePending(""); }
            }
            continue;
          }
          this._resolvePending(line);
        }
      });

      const handleExit = () => {
        if (this._proc === proc) {
          this._proc = null;
          this._ready = false;
          this._cooldownUntil = Date.now() + HELPER_RETRY_COOLDOWN_MS;
        }
        this._resolvePending("");
      };
      proc.on("error", handleExit);
      proc.on("exit", handleExit);
      return proc;
    } catch {
      this._cooldownUntil = Date.now() + HELPER_RETRY_COOLDOWN_MS;
      return null;
    }
  }

  _resolvePending(value) {
    if (this._pendingTimer) {
      clearTimeout(this._pendingTimer);
      this._pendingTimer = null;
    }
    const resolve = this._pendingResolve;
    this._pendingResolve = null;
    if (resolve) resolve(value);
  }

  _queryForegroundProcess() {
    if (this._stopped || process.platform !== "win32") {
      return Promise.resolve("");
    }
    const proc = this._ensureHelper();
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return Promise.resolve("");
    }
    return new Promise((resolve) => {
      this._pendingResolve = resolve;
      this._pendingTimer = setTimeout(() => this._resolvePending(""), QUERY_TIMEOUT_MS);
      if (this._ready) {
        try { proc.stdin.write("Q\n"); } catch { this._resolvePending(""); }
      }
    });
  }

  _stopTimer() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _stopHelper() {
    this._resolvePending("");
    const proc = this._proc;
    this._proc = null;
    this._ready = false;
    if (proc && !proc.killed) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write("QUIT\n");
          proc.stdin.end();
        }
      } catch {}
      try { proc.kill(); } catch {}
    }
  }

  stop() {
    this._stopped = true;
    this._stopTimer();
    this._stopHelper();
  }
}

module.exports = {
  ActivityMonitor,
  ACTIVITY_CATEGORIES,
  categorizeProcessName,
};

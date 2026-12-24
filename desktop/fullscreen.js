/**
 * Companion Desktop — Full-Screen & Windows Quiet-Time Detector
 *
 * Uses Windows' official SHQueryUserNotificationState API (shell32.dll)
 * to detect:
 *   - QUNS_BUSY (2)                    → Full-screen app / presentation
 *   - QUNS_RUNNING_D3D_FULL_SCREEN (3) → Full-screen Direct3D game
 *   - QUNS_PRESENTATION_MODE (4)       → Presentation mode
 *   - QUNS_QUIET_TIME (6)              → Windows Focus Assist / Quiet Time
 *
 * Non-blocking, throttled, and safely falls back to false on errors
 * or non-Windows platforms.
 */

const { spawn } = require("child_process");

const PS_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinUserState {
  [DllImport("shell32.dll")]
  public static extern int SHQueryUserNotificationState(out int pquns);
  public static int Query() {
    int state = 0;
    int hr = SHQueryUserNotificationState(out state);
    return hr == 0 ? state : 5;
  }
}
"@
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq "QUIT") { break }
  try {
    [Console]::Out.WriteLine([WinUserState]::Query())
  } catch {
    [Console]::Out.WriteLine("5")
  }
  [Console]::Out.Flush()
}
`.trim();

/**
 * Notification state codes returned by SHQueryUserNotificationState:
 *  1 = QUNS_NOT_PRESENT
 *  2 = QUNS_BUSY
 *  3 = QUNS_RUNNING_D3D_FULL_SCREEN
 *  4 = QUNS_PRESENTATION_MODE
 *  5 = QUNS_ACCEPTS_NOTIFICATIONS
 *  6 = QUNS_QUIET_TIME
 *  7 = QUNS_APP
 *
 * Only suppress for true exclusive fullscreen / presentation modes (3 and 4).
 * QUNS_BUSY (2) and QUNS_QUIET_TIME (6) are frequently returned during normal
 * Windows desktop/IDE usage and Focus Assist hours, which would hide Nikki.
 */
const SUPPRESSED_STATES = new Set([3, 4]);
const HELPER_RETRY_COOLDOWN_MS = 60_000;
const QUERY_TIMEOUT_MS = 3500;

class FullscreenDetector {
  /**
   * @param {object} [options]
   * @param {() => Promise<{ suppressed: boolean, quietTime: boolean, stateCode: number }>} [options.queryFn]
   */
  constructor(options = {}) {
    this.queryFn = options.queryFn || (() => this._queryWindowsState());
    this.inFlight = false;
    this.lastResult = { suppressed: false, quietTime: false, stateCode: 5 };
    this._proc = null;
    this._ready = false;
    this._buffer = "";
    this._pendingResolve = null;
    this._pendingTimer = null;
    this._cooldownUntil = 0;
    this._stopped = false;
  }

  /**
   * Query current Windows notification/full-screen state.
   * Never throws; returns cached state if a query is already in flight.
   * @returns {Promise<{ suppressed: boolean, quietTime: boolean, stateCode: number }>}
   */
  async check() {
    if (this._stopped || this.inFlight) return this.lastResult;
    this.inFlight = true;
    try {
      const result = await this.queryFn();
      this.lastResult = result;
      return result;
    } catch {
      return this.lastResult;
    } finally {
      this.inFlight = false;
    }
  }

  _ensureHelper() {
    if (this._stopped || process.platform !== "win32") return null;
    if (this._proc && !this._proc.killed) return this._proc;
    if (Date.now() < this._cooldownUntil) return null;

    try {
      const proc = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", PS_HELPER_SCRIPT],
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
          if (!line) continue;
          if (line === "READY") {
            this._ready = true;
            if (this._pendingResolve && proc.stdin && !proc.stdin.destroyed) {
              try {
                proc.stdin.write("Q\n");
              } catch {
                this._resolvePending(this.lastResult);
              }
            }
            continue;
          }
          const code = parseInt(line, 10);
          if (Number.isNaN(code)) {
            this._resolvePending({ suppressed: false, quietTime: false, stateCode: 5 });
          } else {
            this._resolvePending({
              suppressed: SUPPRESSED_STATES.has(code),
              quietTime: code === 6,
              stateCode: code,
            });
          }
        }
      });

      const handleExit = () => {
        if (this._proc === proc) {
          this._proc = null;
          this._ready = false;
          this._cooldownUntil = Date.now() + HELPER_RETRY_COOLDOWN_MS;
        }
        this._resolvePending(this.lastResult);
      };
      proc.on("error", handleExit);
      proc.on("exit", handleExit);
      return proc;
    } catch {
      this._cooldownUntil = Date.now() + HELPER_RETRY_COOLDOWN_MS;
      return null;
    }
  }

  _resolvePending(result) {
    if (this._pendingTimer) {
      clearTimeout(this._pendingTimer);
      this._pendingTimer = null;
    }
    const resolve = this._pendingResolve;
    this._pendingResolve = null;
    if (resolve) resolve(result);
  }

  /**
   * Executes the Windows SHQueryUserNotificationState check via a single
   * persistent PowerShell helper so Add-Type / csc.exe runs only ONCE.
   * @returns {Promise<{ suppressed: boolean, quietTime: boolean, stateCode: number }>}
   */
  _queryWindowsState() {
    if (this._stopped || process.platform !== "win32") {
      return Promise.resolve({ suppressed: false, quietTime: false, stateCode: 5 });
    }

    const proc = this._ensureHelper();
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return Promise.resolve(this.lastResult);
    }

    return new Promise((resolve) => {
      this._pendingResolve = resolve;
      this._pendingTimer = setTimeout(() => {
        this._resolvePending(this.lastResult);
      }, QUERY_TIMEOUT_MS);

      if (this._ready) {
        try {
          proc.stdin.write("Q\n");
        } catch {
          this._resolvePending(this.lastResult);
        }
      }
    });
  }

  stop() {
    this._stopped = true;
    this._resolvePending(this.lastResult);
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
      try {
        proc.kill();
      } catch {}
    }
  }
}

module.exports = { FullscreenDetector, SUPPRESSED_STATES };

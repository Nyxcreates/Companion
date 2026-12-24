"use client";

/**
 * DesktopBridge — Integrates the Companion web app with the Electron desktop shell.
 *
 * This component is rendered once in the app layout and handles:
 *   1. Reporting Firebase auth state changes to the desktop main process.
 *   2. Reporting online/offline status.
 *   3. Listening for tray commands (Nikki visibility, pause/resume).
 *   4. Dispatching custom events that NikkiProactivePresence listens to.
 *
 * When running in the browser (not Electron), this component renders nothing
 * and performs no side effects.
 */

import { useEffect } from "react";
import { useAuth } from "@/context/AuthContext";
import type {} from "@/types/desktop"; // Import for Window augmentation

/** Returns true if we're running inside the Electron desktop shell. */
export function isDesktopApp(): boolean {
  return typeof window !== "undefined" && Boolean(window.companionDesktop?.isDesktop);
}

export function DesktopBridge() {
  const { firebaseUser, loading } = useAuth();

  // ── 1. Report auth state to desktop shell ──────────────────────────────────
  useEffect(() => {
    if (!isDesktopApp() || loading) return;

    window.companionDesktop!.reportAuthState({
      authenticated: Boolean(firebaseUser),
      uid: firebaseUser?.uid ?? null,
    });
  }, [firebaseUser, loading]);

  // The main process uses the current ID token for its own background API
  // requests. Refresh it on demand after a rejected request and before expiry.
  useEffect(() => {
    if (!isDesktopApp()) return;
    const desktop = window.companionDesktop!;
    if (!firebaseUser) {
      desktop.reportAuthToken?.(null);
      return;
    }

    let active = true;
    const FATAL_TOKEN_ERRORS = new Set([
      "auth/user-token-expired",
      "auth/user-disabled",
      "auth/invalid-user-token",
    ]);
    const refreshToken = async (forceRefresh: boolean) => {
      try {
        const token = await firebaseUser.getIdToken(forceRefresh);
        if (active) desktop.reportAuthToken?.(token);
      } catch (error) {
        const code = (error as { code?: string })?.code || "unknown";
        console.warn("[Companion Desktop] Firebase token refresh failed.", code);
        // Only clear the token on unrecoverable auth failures, never on transient offline/sleep errors.
        if (active && FATAL_TOKEN_ERRORS.has(code)) {
          desktop.reportAuthToken?.(null);
        }
      }
    };

    const handleOnline = () => void refreshToken(true);
    const unsubscribe = desktop.onAuthTokenRefreshRequest?.(() => void refreshToken(true));
    window.addEventListener("online", handleOnline);
    void refreshToken(false);
    const timer = setInterval(() => void refreshToken(true), 45 * 60_000);
    return () => {
      active = false;
      unsubscribe?.();
      window.removeEventListener("online", handleOnline);
      clearInterval(timer);
    };
  }, [firebaseUser]);

  // ── 2. Report online/offline status ────────────────────────────────────────
  useEffect(() => {
    if (!isDesktopApp()) return;

    const report = () => {
      window.companionDesktop!.reportOnlineStatus(navigator.onLine);
    };

    report(); // initial
    window.addEventListener("online", report);
    window.addEventListener("offline", report);

    return () => {
      window.removeEventListener("online", report);
      window.removeEventListener("offline", report);
    };
  }, []);

  // ── 3. Listen for tray → renderer commands ─────────────────────────────────
  useEffect(() => {
    if (!isDesktopApp()) return;

    const cleanups: (() => void)[] = [];

    // Nikki visibility toggle from tray
    const unsubVis = window.companionDesktop!.onNikkiVisibility((visible) => {
      window.dispatchEvent(
        new CustomEvent("companion:desktop-nikki-visibility", {
          detail: { visible },
        })
      );
    });
    cleanups.push(unsubVis);

    // Nikki pause/resume from tray
    const unsubPause = window.companionDesktop!.onNikkiPause((paused) => {
      window.dispatchEvent(
        new CustomEvent("companion:desktop-nikki-pause", {
          detail: { paused },
        })
      );
    });
    cleanups.push(unsubPause);

    // Forward meaningful nudges from NikkiProactivePresence → native floating Nikki window
    const handleNudgeForward = (e: Event) => {
      const nudge = (e as CustomEvent).detail;
      if (nudge && window.companionDesktop?.forwardNudgeToFloating) {
        window.companionDesktop.forwardNudgeToFloating(nudge);
      }
    };
    window.addEventListener("companion:nudge-received", handleNudgeForward);
    cleanups.push(() =>
      window.removeEventListener("companion:nudge-received", handleNudgeForward)
    );

    // Listen for main-process requests to navigate to a newly created conversation
    if (window.companionDesktop?.onOpenConversationId) {
      const unsubConv = window.companionDesktop.onOpenConversationId((conversationId) => {
        window.dispatchEvent(
          new CustomEvent("companion:open-conversation-id", {
            detail: { conversationId },
          })
        );
      });
      cleanups.push(unsubConv);
    }

    return () => {
      cleanups.forEach((fn) => fn());
    };
  }, []);

  // This component has no visible UI.
  return null;
}

"use client";

/**
 * Floating Nikki Desktop Overlay Route (/desktop/floating)
 *
 * Rendered inside Electron's transparent, frameless, always-on-top BrowserWindow.
 * Compact proactive desktop companion: displays Nikki's animated character,
 * a short contextual reminder or check-in, and relevant action buttons.
 *
 * Does NOT contain any chat input, message composer, or conversation history.
 * Clicking "Talk to Nikki" creates a NEW conversation in the main Companion app.
 *
 * Electron requirements met:
 *  - No window.open / popup requirement (uses companionDesktop.openMainConversation IPC).
 *  - localStorage usage is guarded for Electron's sandboxed context.
 *  - CSS background is set transparent intentionally via inline style (not CSS class).
 *  - Falls back to an opaque "Nikki is loading…" card until auth resolves.
 *  - Shows a "Sign in" prompt if the user is not authenticated.
 */

import React, { useEffect, useRef, useState, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { MessageCircle, Minimize2, Maximize2, X, Move, Clock, Check, WifiOff, LogIn } from "lucide-react";
import { CompanionCharacter, type CompanionPose } from "@/components/character/CompanionCharacter";
import { useAuth } from "@/context/AuthContext";
import { authFetch } from "@/lib/api/authFetch";
import type { FloatingNudgePayload, FloatingOverlayState } from "@/types/desktop";

const AUTO_COLLAPSE_MS = 90_000;
const NUDGE_POLL_MS = 45_000;

type ReminderKind = "sleep" | "timetable" | "overdue_goal" | "study" | "hobby" | "upcoming" | "checkin";

function classifyTrigger(trigger?: string | null, metadata?: Record<string, unknown>): ReminderKind {
  switch (trigger) {
    case "sleep_reminder":
    case "late_night":
    case "unusually_late":
      return "sleep";
    case "timetable_unstarted":
    case "activity_missed":
      return "timetable";
    case "long_session":
      return metadata?.isLongLaptopSession ? "timetable" : "checkin";
    case "goal_neglected":
    case "task_overdue":
      return "overdue_goal";
    case "study_reminder":
    case "deadline_approaching":
    case "task_unfinished":
      return "study";
    case "hobby_reminder":
      return "hobby";
    case "upcoming_activity":
      return "upcoming";
    default:
      return "checkin";
  }
}

function mapPose(raw?: string): CompanionPose {
  const valid: CompanionPose[] = [
    "idle",
    "walk",
    "turn",
    "wave",
    "lookAhead",
    "sit",
    "think",
    "celebrate",
    "sleepy",
    "concerned",
    "happy",
    "curious",
    "speaking",
  ];
  if (raw && valid.includes(raw as CompanionPose)) {
    return raw as CompanionPose;
  }
  return "idle";
}

function getTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const FLOATING_SHOWN_KEYS_STORAGE = "companion:shown-floating-nudge-keys";
const FLOATING_SHOWN_TTL_MS = 48 * 60 * 60 * 1000;

/** localStorage helpers — guarded so they never throw in Electron's sandboxed renderer */
function readFloatingShownKeys(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(FLOATING_SHOWN_KEYS_STORAGE);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    const cutoff = Date.now() - FLOATING_SHOWN_TTL_MS;
    const pruned: Record<string, number> = {};
    for (const [k, ts] of Object.entries(parsed)) {
      if (typeof ts === "number" && ts >= cutoff) pruned[k] = ts;
    }
    return pruned;
  } catch {
    // localStorage may throw in some sandboxed Electron contexts; degrade gracefully
    return {};
  }
}

function hasShownFloatingKey(key: string): boolean {
  if (!key) return false;
  return Boolean(readFloatingShownKeys()[key]);
}

function markFloatingKeyShown(key: string): void {
  if (!key || typeof window === "undefined") return;
  try {
    const map = readFloatingShownKeys();
    map[key] = Date.now();
    localStorage.setItem(FLOATING_SHOWN_KEYS_STORAGE, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function unmarkFloatingKeyShown(key: string): void {
  if (!key || typeof window === "undefined") return;
  try {
    const map = readFloatingShownKeys();
    if (!Object.prototype.hasOwnProperty.call(map, key)) return;
    delete map[key];
    localStorage.setItem(FLOATING_SHOWN_KEYS_STORAGE, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export default function FloatingNikkiPage() {
  const { firebaseUser, loading: authLoading } = useAuth();

  const [nudge, setNudge] = useState<FloatingNudgePayload | null>(null);
  const [overlayState, setOverlayState] = useState<FloatingOverlayState>({
    visible: true,
    paused: false,
    dnd: false,
    minimized: false,
    allowOverFullscreen: false,
    suppressedByFullscreen: false,
    authenticated: true,
  });
  const [isHovered, setIsHovered] = useState(false);
  const [isOnline, setIsOnline] = useState(true);
  const [isActing, setIsActing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const floatingRootRef = useRef<HTMLDivElement | null>(null);

  const isDraggingRef = useRef(false);
  const dragMovedRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pointerStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pendingMoveRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const moveFrameRef = useRef<number | null>(null);
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snoozeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSeenNudgeIdRef = useRef<string | null>(null);

  // ── Task 2: Force html, body and every wrapper to background: transparent
  //   immediately on mount (overrides globals.css background & background-image).
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prevHtmlBg = html.style.background;
    const prevHtmlBgImg = html.style.backgroundImage;
    const prevBodyBg = body.style.background;
    const prevBodyBgImg = body.style.backgroundImage;
    html.style.background = "transparent";
    html.style.backgroundImage = "none";
    body.style.background = "transparent";
    body.style.backgroundImage = "none";
    body.style.overflow = "hidden";
    return () => {
      html.style.background = prevHtmlBg;
      html.style.backgroundImage = prevHtmlBgImg;
      body.style.background = prevBodyBg;
      body.style.backgroundImage = prevBodyBgImg;
    };
  }, []);

  // Keep Electron's transparent window tight to the actual visible UI so its
  // hit-test area does not cover unrelated desktop controls.
  useEffect(() => {
    const root = floatingRootRef.current;
    const desktop = window.companionDesktop;
    if (!root || !desktop || typeof ResizeObserver === "undefined") return;
    let lastWidth = 0;
    let lastHeight = 0;
    const resize = () => {
      const rect = root.getBoundingClientRect();
      const width = Math.ceil(rect.width);
      const height = Math.ceil(rect.height);
      if (!width || !height || (width === lastWidth && height === lastHeight)) return;
      lastWidth = width;
      lastHeight = height;
      desktop.setFloatingContentSize(width, height);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(root);
    requestAnimationFrame(resize);
    return () => observer.disconnect();
  }, [authLoading, firebaseUser, nudge, overlayState.minimized, isHovered, actionError]);

  // Report auth state directly from floating window so it works even if main window is closed
  useEffect(() => {
    if (authLoading) return;
    const isAuth = Boolean(firebaseUser);
    setOverlayState((prev) => ({ ...prev, authenticated: isAuth }));
    window.companionDesktop?.reportAuthState({
      authenticated: isAuth,
      uid: firebaseUser?.uid ?? null,
    });
    if (!firebaseUser) {
      window.companionDesktop?.reportAuthToken?.(null);
      return;
    }
    let active = true;
    const refreshToken = async (forceRefresh = false) => {
      try {
        const token = await firebaseUser.getIdToken(forceRefresh);
        if (active) window.companionDesktop?.reportAuthToken?.(token);
      } catch {
        if (active) window.companionDesktop?.reportAuthToken?.(null);
      }
    };
    void refreshToken();
    const refreshTimer = setInterval(() => void refreshToken(true), 45 * 60_000);
    return () => {
      active = false;
      clearInterval(refreshTimer);
    };
  }, [firebaseUser, authLoading]);

  // Poll /api/nikki/nudge?evaluate=1
  const pollPendingNudge = useCallback(async () => {
    if (!firebaseUser || !navigator.onLine || Boolean(window.companionDesktop)) return;
    try {
      const tz = encodeURIComponent(getTimezone());
      const res = await authFetch(`/api/nikki/nudge?evaluate=1&timezone=${tz}`);
      if (!res.ok) return;
      const json = await res.json();
      const data = json?.data;
      const dedupeKey = String(data?.idempotencyKey || data?.id || "");
      if (
        data?.id &&
        data.id !== lastSeenNudgeIdRef.current &&
        (!dedupeKey || !hasShownFloatingKey(dedupeKey))
      ) {
        lastSeenNudgeIdRef.current = data.id;
        if (dedupeKey) markFloatingKeyShown(dedupeKey);
        setActionError(null);
        setOverlayState((prev) => ({ ...prev, minimized: false }));
        window.companionDesktop?.setFloatingMinimized(false);
        const payload: FloatingNudgePayload = {
          id: data.id,
          trigger: data.trigger,
          message: data.message,
          pose: data.pose || "speaking",
          strictness: data.strictness,
          metadata: {
            ...(data.metadata || {}),
            idempotencyKey: data.idempotencyKey,
          },
        };
        setNudge(payload);
        // Fire native Windows toast notification independently of the main website
        window.companionDesktop?.forwardNudgeToFloating?.(payload);
      }
    } catch {
      // Ignore transient offline / network errors
    }
  }, [firebaseUser]);

  // Online / offline handling with automatic reconnect poll
  useEffect(() => {
    const syncOnline = () => {
      const online = navigator.onLine;
      setIsOnline(online);
      window.companionDesktop?.reportOnlineStatus(online);
      if (online) {
        pollPendingNudge();
      }
    };
    syncOnline();
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    return () => {
      window.removeEventListener("online", syncOnline);
      window.removeEventListener("offline", syncOnline);
    };
  }, [pollPendingNudge]);

  // Auto-collapse bubble after inactivity so Nikki never obstructs desktop work
  useEffect(() => {
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (nudge && !isActing) {
      collapseTimerRef.current = setTimeout(() => {
        setNudge(null);
      }, AUTO_COLLAPSE_MS);
    }
    return () => {
      if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current);
    };
  }, [nudge, isActing]);

  // Clean up snooze backup timer on unmount
  useEffect(() => {
    return () => {
      if (snoozeTimerRef.current) clearTimeout(snoozeTimerRef.current);
    };
  }, []);

  // Listen to Electron main-process state & forwarded nudges
  useEffect(() => {
    const desktop = window.companionDesktop;
    if (!desktop) return;
    const unsubWarning = desktop.onNotificationWarning?.((message) => {
      setActionError(message);
      setOverlayState((prev) => ({ ...prev, minimized: false }));
      setNudge({ id: "notification-warning", trigger: "general_checkin", message, pose: "concerned" });
    });

    const unsubNudge = desktop.onFloatingNudge((incoming) => {
      if (incoming?.id) {
        lastSeenNudgeIdRef.current = incoming.id;
      }
      setActionError(null);
      setNudge(incoming);
    });

    const unsubState = desktop.onFloatingState((state) => {
      setOverlayState((prev) => ({ ...prev, ...state }));
      if (state.paused || state.dnd || !state.visible) {
        setNudge(null);
      }
    });

    const unsubLongSession = desktop.onLongSessionTrigger?.(async ({ activeMinutes }) => {
      if (!firebaseUser || !navigator.onLine) return;
      try {
        const res = await authFetch("/api/nikki/nudge", {
          method: "POST",
          body: JSON.stringify({
            activeMinutes,
            timezone: getTimezone(),
          }),
        });
        if (!res.ok) return;
        const json = await res.json();
        const data = json?.data;
        const runningInElectron = Boolean(window.companionDesktop);
        if (runningInElectron) return; // Main process polls and delivers native notifications.
        if (data?.id) {
          lastSeenNudgeIdRef.current = data.id;
          setActionError(null);
          setOverlayState((prev) => ({ ...prev, minimized: false }));
          window.companionDesktop?.setFloatingMinimized(false);
          setNudge({
            id: data.id,
            trigger: data.trigger,
            message: data.message,
            pose: data.pose || "concerned",
            strictness: data.strictness,
            metadata: data.metadata || {},
          });
        }
      } catch {
        // Ignore transient network errors
      }
    });

    return () => {
      unsubNudge();
      unsubState();
      unsubLongSession?.();
      unsubWarning?.();
    };
  }, [firebaseUser]);

  // Background polling independent of whether the Companion website is open
  useEffect(() => {
    if (
      !firebaseUser ||
      window.companionDesktop ||
      overlayState.paused ||
      overlayState.dnd ||
      !overlayState.visible ||
      overlayState.suppressedByFullscreen
    ) {
      return;
    }

    pollPendingNudge();
    const timer = setInterval(pollPendingNudge, NUDGE_POLL_MS);
    return () => clearInterval(timer);
  }, [
    firebaseUser,
    overlayState.paused,
    overlayState.dnd,
    overlayState.visible,
    overlayState.suppressedByFullscreen,
    pollPendingNudge,
  ]);

  // Hover only changes Nikki's pose and toolbar visibility. Mouse input stays on.
  const handleMouseEnterInteractive = useCallback(() => {
    setIsHovered(true);
  }, []);

  const handleMouseLeaveInteractive = useCallback(() => {
    if (isDraggingRef.current) return;
    setIsHovered(false);
  }, []);

  // Drag-to-reposition using screen coordinates
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    isDraggingRef.current = true;
    dragMovedRef.current = false;
    lastPointerRef.current = { x: e.screenX, y: e.screenY };
    pointerStartRef.current = { x: e.screenX, y: e.screenY };
    pendingMoveRef.current = { dx: 0, dy: 0 };
    window.companionDesktop?.beginFloatingMove(e.screenX, e.screenY);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (!isDraggingRef.current) return;
    const totalX = e.screenX - pointerStartRef.current.x;
    const totalY = e.screenY - pointerStartRef.current.y;
    if (!dragMovedRef.current && Math.hypot(totalX, totalY) < 4) return;
    dragMovedRef.current = true;
    const dx = e.screenX - lastPointerRef.current.x;
    const dy = e.screenY - lastPointerRef.current.y;
    if (dx !== 0 || dy !== 0) {
      lastPointerRef.current = { x: e.screenX, y: e.screenY };
      pendingMoveRef.current.dx += dx;
      pendingMoveRef.current.dy += dy;
      if (moveFrameRef.current === null) {
        moveFrameRef.current = requestAnimationFrame(() => {
          moveFrameRef.current = null;
          const pending = pendingMoveRef.current;
          pendingMoveRef.current = { dx: 0, dy: 0 };
          window.companionDesktop?.moveFloatingWindow(pending.dx, pending.dy);
        });
      }
    }
  }, []);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    if (moveFrameRef.current !== null) {
      cancelAnimationFrame(moveFrameRef.current);
      moveFrameRef.current = null;
      const pending = pendingMoveRef.current;
      pendingMoveRef.current = { dx: 0, dy: 0 };
      if (pending.dx || pending.dy) window.companionDesktop?.moveFloatingWindow(pending.dx, pending.dy);
    }
    window.companionDesktop?.finishFloatingMove();
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {}
    window.setTimeout(() => { dragMovedRef.current = false; }, 0);
  }, []);

  const clearLocalSnoozeTimer = () => {
    if (snoozeTimerRef.current) {
      clearTimeout(snoozeTimerRef.current);
      snoozeTimerRef.current = null;
    }
  };

  // Contextual Action Handlers
  const handleTalkToNikki = useCallback(
    async (e?: React.MouseEvent) => {
      e?.stopPropagation();
      if (dragMovedRef.current || isActing) return;
      console.info("[Nikki UI] button click: Talk to Nikki");

      clearLocalSnoozeTimer();
      setIsActing(true);
      setActionError(null);

      try {
        if (!firebaseUser) {
          if (window.companionDesktop?.openMainConversation) {
            const result = await window.companionDesktop.openMainConversation({ nudgeId: nudge?.id });
            if (!result?.ok) throw new Error(result?.error || "Companion could not be opened.");
          } else {
            window.open("/dashboard", "_blank");
          }
          setNudge(null);
          return;
        }

        let conversationId: string | undefined;
        try {
          const res = await authFetch("/api/nikki/nudge/action", {
            method: "POST",
            body: JSON.stringify({
              action: "talk",
              nudgeId: nudge?.id || undefined,
              trigger: nudge?.trigger || "general_checkin",
              message: nudge?.message || undefined,
              metadata: nudge?.metadata || {},
              timezone: getTimezone(),
            }),
          });
          const json = await res.json().catch(() => ({}));
          if (res.ok && json?.data?.conversationId) {
            conversationId = json.data.conversationId as string;
          }
        } catch {
          // Fall back to opening the existing Companion chat page directly
        }

        setNudge(null);

        if (window.companionDesktop?.openMainConversation) {
          const result = await window.companionDesktop.openMainConversation({
            conversationId: conversationId || undefined,
            nudgeId: nudge?.id,
          });
          if (!result?.ok) throw new Error(result?.error || "Companion could not be opened.");
        } else {
          const target = conversationId
            ? `/dashboard?conversationId=${encodeURIComponent(conversationId)}`
            : "/dashboard";
          window.open(target, "_blank");
        }
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "Couldn't open Companion. Try Open Companion from the tray.");
      } finally {
        setIsActing(false);
      }
    },
    [firebaseUser, isActing, nudge]
  );

  const handleSnooze = useCallback(
    async (e: React.MouseEvent, minutes?: number) => {
      e.stopPropagation();
      if (isActing) return;
      console.info(`[Nikki UI] button click: Snooze ${minutes ?? "default"} minutes`);
      setIsActing(true);
      setActionError(null);

      const activeNudge = nudge;
      try {
        if (!firebaseUser) throw new Error("Sign in to snooze this reminder.");
        const res = await authFetch("/api/nikki/nudge/action", {
          method: "POST",
          body: JSON.stringify({
            action: "snooze",
            nudgeId: activeNudge?.id || undefined,
            trigger: activeNudge?.trigger || "general_checkin",
            minutes: 25,
            timezone: getTimezone(),
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json?.success === false) throw new Error(json?.error?.message || "Snooze request failed.");
        const snoozedUntilIso = json?.data?.snoozedUntil;
        clearLocalSnoozeTimer();
        if (snoozedUntilIso) {
          const delayMs = Math.max(5_000, new Date(snoozedUntilIso).getTime() - Date.now() + 1500);
          snoozeTimerRef.current = setTimeout(() => {
            pollPendingNudge();
          }, delayMs);
        }
        const metadataKey = activeNudge?.metadata?.idempotencyKey;
        const reminderKey =
          (typeof metadataKey === "string" && metadataKey) || activeNudge?.id;
        if (reminderKey) {
          unmarkFloatingKeyShown(reminderKey);
          window.companionDesktop?.releaseFloatingReminder?.(reminderKey);
        }
        lastSeenNudgeIdRef.current = null;
        setNudge(null);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "Snooze failed — check connection.");
      } finally {
        setIsActing(false);
      }
    },
    [firebaseUser, isActing, nudge, pollPendingNudge]
  );

  const handleAcknowledge = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (isActing) return;
      console.info("[Nikki UI] button click: Done");
      setIsActing(true);
      setActionError(null);
      const id = nudge?.id;
      const trigger = nudge?.trigger;
      try {
        if (!firebaseUser) throw new Error("Sign in to acknowledge this reminder.");
        const response = await authFetch("/api/nikki/nudge/action", {
          method: "POST",
          body: JSON.stringify({
            action: "acknowledge",
            nudgeId: id || undefined,
            trigger: trigger || "general_checkin",
            timezone: getTimezone(),
          }),
        });
        if (!response.ok) throw new Error("Could not acknowledge reminder.");
        clearLocalSnoozeTimer();
        setNudge(null);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "Could not acknowledge reminder.");
      } finally {
        setIsActing(false);
      }
    },
    [firebaseUser, isActing, nudge]
  );

  const handleTimetableAction = useCallback(
    async (e: React.MouseEvent, actionType: "start" | "done" | "skip") => {
      e.stopPropagation();
      if (isActing) return;
      console.info(`[Nikki UI] button click: ${actionType}`);
      clearLocalSnoozeTimer();
      setIsActing(true);
      setActionError(null);
      const activeNudge = nudge;
      setNudge(null);
      try {
        if (firebaseUser) {
          await authFetch("/api/nikki/nudge/action", {
            method: "POST",
            body: JSON.stringify({
              action: actionType,
              nudgeId: activeNudge?.id || undefined,
              trigger: activeNudge?.trigger || "timetable_unstarted",
              metadata: activeNudge?.metadata || {},
              timezone: getTimezone(),
            }),
          });
        }
      } catch {
        setActionError("Action failed — check connection.");
      } finally {
        setIsActing(false);
      }
    },
    [firebaseUser, isActing, nudge]
  );

  const handleDismiss = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (isActing) return;
      console.info("[Nikki UI] button click: Maybe later / close bubble");
      clearLocalSnoozeTimer();
      const id = nudge?.id;
      const trigger = nudge?.trigger;
      setNudge(null);
      try {
        if (firebaseUser) {
          await authFetch("/api/nikki/nudge/action", {
            method: "POST",
            body: JSON.stringify({
              action: "dismiss",
              nudgeId: id || undefined,
              trigger: trigger || "general_checkin",
              timezone: getTimezone(),
            }),
          });
        }
      } catch {
        // best-effort
      }
    },
    [firebaseUser, isActing, nudge]
  );

  const handleAvatarClick = useCallback(() => {
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    console.info("[Nikki UI] avatar click: toggle bubble");
    if (overlayState.minimized) {
      setOverlayState((prev) => ({ ...prev, minimized: false }));
      window.companionDesktop?.setFloatingMinimized(false);
      return;
    }
    if (!nudge) {
      setActionError(null);
      setNudge({
        id: "",
        trigger: "general_checkin",
        message: firebaseUser
          ? "Heyyy, how have you been? Want to check in or open a chat?"
          : "Sign in to Companion to connect Nikki with your day.",
        pose: "wave",
      });
    }
  }, [firebaseUser, nudge, overlayState.minimized]);

  const handleToggleMinimize = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      console.info("[Nikki UI] button click: minimize/expand");
      const next = !overlayState.minimized;
      setOverlayState((prev) => ({ ...prev, minimized: next }));
      window.companionDesktop?.setFloatingMinimized(next);
      if (next) setNudge(null);
    },
    [overlayState.minimized]
  );

  const handleHideToTray = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    console.info("[Nikki UI] button click: close Nikki bubble");
    setNudge(null);
    window.companionDesktop?.hideFloatingNikki();
  }, []);

  const reminderKind = classifyTrigger(nudge?.trigger, nudge?.metadata);
  const currentPose: CompanionPose = isActing
    ? "think"
    : nudge
    ? mapPose(nudge.pose || "speaking")
    : isHovered
    ? "wave"
    : "idle";

  const floatingTransparencyStyle = (
    <style>{`
      html, body {
        background: transparent !important;
        background-image: none !important;
        background-color: transparent !important;
        overflow: hidden !important;
      }
      button {
        -webkit-app-region: no-drag !important;
      }
    `}</style>
  );

  // Loading state: transparent background with Nikki's avatar + small loading bubble
  if (authLoading) {
    return (
      <div
        ref={floatingRootRef}
        className="relative inline-flex h-fit w-fit max-w-[336px] flex-col items-end justify-end p-3 select-none pointer-events-none"
        style={{ background: "transparent" }}
      >
        {floatingTransparencyStyle}
        <div
          onMouseEnter={handleMouseEnterInteractive}
          onMouseLeave={handleMouseLeaveInteractive}
          className="pointer-events-auto relative z-20 mb-2 flex items-center gap-2 rounded-2xl border border-violet-400/40 bg-[#14132a]/95 px-3.5 py-2.5 text-xs text-white shadow-2xl backdrop-blur-md"
        >
          <span className="h-2 w-2 animate-pulse rounded-full bg-violet-400" />
          <span className="text-white/85">Nikki is loading…</span>
        </div>
        <div
          onMouseEnter={handleMouseEnterInteractive}
          onMouseLeave={handleMouseLeaveInteractive}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onClick={handleAvatarClick}
          className="pointer-events-auto relative z-10 cursor-grab drop-shadow-[0_8px_20px_rgba(124,92,255,0.35)] active:cursor-grabbing"
        >
          <CompanionCharacter pose="idle" className="h-24 w-24" />
        </div>
      </div>
    );
  }

  // Not signed in: render Nikki's avatar + small "Open Companion to sign in" bubble
  if (!firebaseUser) {
    return (
      <div
        ref={floatingRootRef}
        className="relative inline-flex h-fit w-fit max-w-[336px] flex-col items-end justify-end p-3 select-none pointer-events-none"
        style={{ background: "transparent" }}
      >
        {floatingTransparencyStyle}
        <div
          onMouseEnter={handleMouseEnterInteractive}
          onMouseLeave={handleMouseLeaveInteractive}
          className="pointer-events-auto relative z-20 mb-2 flex flex-col items-end gap-2 rounded-2xl border border-violet-400/40 bg-[#14132a]/95 px-3.5 py-3 text-sm text-white shadow-2xl backdrop-blur-md"
        >
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-violet-400" />
            <span className="text-[12.5px] text-white/90">Open Companion to sign in</span>
          </div>
          <button
            type="button"
            disabled={isActing}
            onClick={(e) => void handleTalkToNikki(e)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-violet-500 px-3 py-1.5 text-[11.5px] font-medium text-white transition hover:bg-violet-400"
          >
            <LogIn className="h-3.5 w-3.5" />
            Open Companion
          </button>
        </div>
        <div
          onMouseEnter={handleMouseEnterInteractive}
          onMouseLeave={handleMouseLeaveInteractive}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onClick={handleAvatarClick}
          className="pointer-events-auto relative z-10 cursor-grab drop-shadow-[0_8px_20px_rgba(124,92,255,0.35)] active:cursor-grabbing"
        >
          <CompanionCharacter pose="wave" className="h-24 w-24" />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={floatingRootRef}
      className="relative inline-flex h-fit w-fit max-w-[336px] flex-col items-end justify-end p-3 select-none pointer-events-none"
      style={{ background: "transparent" }}
    >
      {floatingTransparencyStyle}
      {/* Compact Contextual Reminder / Check-in Card (NO chat input or history) */}
      <AnimatePresence>
        {nudge && !overlayState.minimized && (
          <motion.div
            initial={{ opacity: 0, y: 10, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.94 }}
            onMouseEnter={handleMouseEnterInteractive}
            onMouseLeave={handleMouseLeaveInteractive}
            className="pointer-events-auto relative z-20 mb-2 w-[288px] rounded-2xl border border-white/15 bg-[#14132a]/95 p-3.5 text-sm text-white shadow-2xl backdrop-blur-md"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="text-[13px] leading-snug text-white/95">{nudge.message}</p>
              <button
                type="button"
                aria-label="Dismiss reminder"
                onClick={handleDismiss}
                className="shrink-0 rounded-full p-1 text-white/50 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {actionError && (
              <p className="mt-1.5 text-[11px] text-rose-300">{actionError}</p>
            )}

            {/* Contextual Action Buttons */}
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {reminderKind === "sleep" && (
                <>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3 text-indigo-300" />
                    Snooze 25 min
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleAcknowledge}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-400/30 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-100 transition hover:bg-emerald-500/30 disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    I&apos;m going to sleep
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleTalkToNikki}
                    className="inline-flex items-center gap-1 rounded-xl bg-violet-500 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    <MessageCircle className="h-3 w-3" />
                    Talk to Nikki
                  </button>
                </>
              )}

              {reminderKind === "timetable" && (
                <>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleTimetableAction(e, "start")}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-400/30 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-100 transition hover:bg-emerald-500/30 disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    I&apos;m doing it now
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3" />
                    Remind me in 25 min
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3" />
                    Remind me in 25 min
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleTimetableAction(e, "done")}
                    className="inline-flex items-center gap-1 rounded-xl bg-violet-500 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    Done already
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleTimetableAction(e, "skip")}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/75 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    Skip today
                  </button>
                </>
              )}

              {reminderKind === "overdue_goal" && (
                <>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleTalkToNikki}
                    className="inline-flex items-center gap-1 rounded-xl bg-violet-500 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    <MessageCircle className="h-3 w-3" />
                    Work on it now
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3" />
                    Remind me later
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleDismiss}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/75 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    Not today
                  </button>
                </>
              )}

              {reminderKind === "study" && (
                <>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleAcknowledge}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-400/30 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-100 transition hover:bg-emerald-500/30 disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    Start studying
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3" />
                    Snooze
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleTalkToNikki}
                    className="inline-flex items-center gap-1 rounded-xl bg-violet-500 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    <MessageCircle className="h-3 w-3" />
                    Talk to Nikki
                  </button>
                </>
              )}

              {reminderKind === "hobby" && (
                <>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleAcknowledge}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-400/30 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-100 transition hover:bg-emerald-500/30 disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    Let&apos;s do it
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3" />
                    Remind me later
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleTalkToNikki}
                    className="inline-flex items-center gap-1 rounded-xl bg-violet-500 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    <MessageCircle className="h-3 w-3" />
                    Talk to Nikki
                  </button>
                </>
              )}

              {reminderKind === "upcoming" && (
                <>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleAcknowledge}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-400/30 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-100 transition hover:bg-emerald-500/30 disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    I&apos;m ready
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3" />
                    Snooze
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleTalkToNikki}
                    className="inline-flex items-center gap-1 rounded-xl bg-violet-500 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    <MessageCircle className="h-3 w-3" />
                    Talk to Nikki
                  </button>
                </>
              )}

              {reminderKind === "checkin" && (
                <>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleAcknowledge}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-400/30 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-100 transition hover:bg-emerald-500/30 disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    Done
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => handleSnooze(e, 25)}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/90 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    <Clock className="h-3 w-3" />
                    Snooze 25 min
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleTalkToNikki}
                    className="inline-flex items-center gap-1 rounded-xl bg-violet-500 px-3 py-1.5 text-[11px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    <MessageCircle className="h-3 w-3" />
                    Talk to Nikki
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={handleDismiss}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/80 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    Maybe later
                  </button>
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating Nikki Avatar + Hover Controls */}
      <div
        onMouseEnter={handleMouseEnterInteractive}
        onMouseLeave={handleMouseLeaveInteractive}
        onClick={handleAvatarClick}
        className="group pointer-events-auto relative z-10 flex flex-col items-center"
      >
        {/* Subtle hover control bar (no-drag so all buttons remain clickable) */}
        <div
          className={`mb-1 flex items-center gap-1 rounded-full border border-white/15 bg-[#14132a]/90 px-2 py-0.5 shadow-lg backdrop-blur-md transition-opacity duration-150 ${
            isHovered ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
        >
          <span className="px-1 text-white/50" title="Drag to move Nikki">
            <Move className="h-3 w-3" />
          </span>
          {actionError && <span role="alert" className="max-w-48 px-1 text-[10px] text-rose-300">{actionError}</span>}
          {!isOnline && (
            <span className="px-1 text-amber-300" title="Offline — waiting to reconnect">
              <WifiOff className="h-3 w-3" />
            </span>
          )}
          <button
            type="button"
            onClick={handleTalkToNikki}
            title="Talk to Nikki (open Companion chat)"
            className="inline-flex items-center gap-1 rounded-full bg-violet-500/80 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-violet-500"
          >
            <MessageCircle className="h-2.5 w-2.5" />
            Talk
          </button>
          <button
            type="button"
            onClick={handleToggleMinimize}
            title={overlayState.minimized ? "Expand Nikki" : "Minimize Nikki"}
            className="rounded-full p-1 text-white/70 hover:bg-white/10 hover:text-white"
          >
            {overlayState.minimized ? (
              <Maximize2 className="h-3 w-3" />
            ) : (
              <Minimize2 className="h-3 w-3" />
            )}
          </button>
          <button
            type="button"
            onClick={handleHideToTray}
            title="Minimize Nikki to system tray"
            className="rounded-full p-1 text-white/70 hover:bg-white/10 hover:text-rose-300"
          >
            <X className="h-3 w-3" />
          </button>
        </div>

        {/* The avatar is the only draggable surface; renderer pointer events move it via IPC. */}
        {overlayState.minimized ? (
          <div
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            className="flex h-12 w-12 cursor-grab items-center justify-center rounded-full border border-violet-400/40 bg-[#161533]/90 shadow-lg backdrop-blur-md active:cursor-grabbing"
          >
            <CompanionCharacter pose="idle" className="h-10 w-10" />
          </div>
        ) : (
          <div
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            className="relative cursor-grab drop-shadow-[0_8px_20px_rgba(124,92,255,0.35)] active:cursor-grabbing"
          >
            <CompanionCharacter pose={currentPose} className="h-24 w-24" />
          </div>
        )}
      </div>
    </div>
  );
}

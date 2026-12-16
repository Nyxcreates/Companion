"use client";

/**
 * Floating Nikki Desktop Overlay Route (/desktop/floating)
 *
 * Rendered inside Electron's transparent, frameless, always-on-top BrowserWindow.
 * Compact proactive desktop companion: displays Nikki's animated character,
 * a short contextual reminder or check-in, and relevant action buttons.
 *
 * Does NOT contain any chat input, message composer, or conversation history.
 * "Talk to Nikki" opens the existing full Companion chat in the main window.
 *
 * Electron requirements met:
 *  - No window.open / popup requirement (uses companionDesktop.openMainConversation IPC).
 *  - localStorage usage is guarded for Electron's sandboxed context.
 *  - CSS background is set transparent intentionally via inline style (not CSS class).
 *  - Keeps Nikki visible while auth resolves and opens the existing login page only on request.
 */

import React, { useEffect, useRef, useState, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { MessageCircle, Clock, Check, X } from "lucide-react";
import { CompanionCharacter, type CompanionPose } from "@/components/character/CompanionCharacter";
import { useAuth } from "@/context/AuthContext";
import { authFetch } from "@/lib/api/authFetch";
import type { FloatingNudgePayload, FloatingOverlayState } from "@/types/desktop";

const AUTO_COLLAPSE_MS = 25_000;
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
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
  }, [authLoading, firebaseUser, nudge, menuOpen, snoozeOpen, overlayState.minimized, isHovered, actionError]);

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
      } catch (error) {
        const code = (error as { code?: string })?.code || "unknown";
        console.warn("[Companion Desktop] Floating Nikki token refresh failed.", code);
        if (active) window.companionDesktop?.reportAuthToken?.(null);
      }
    };
    void refreshToken();
    const unsubscribeRefreshRequest = window.companionDesktop?.onAuthTokenRefreshRequest?.(() => {
      void refreshToken(true);
    });
    const refreshTimer = setInterval(() => void refreshToken(true), 45 * 60_000);
    return () => {
      active = false;
      unsubscribeRefreshRequest?.();
      clearInterval(refreshTimer);
    };
  }, [firebaseUser, authLoading]);

  // Poll /api/nikki/nudge?evaluate=1
  const pollPendingNudge = useCallback(async () => {
    if (!firebaseUser || !navigator.onLine) return;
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
            const result = await window.companionDesktop.openMainConversation({ loginRequired: true });
            if (!result?.ok) throw new Error(result?.error || "Companion could not be opened.");
          } else {
            window.open("/login", "_blank");
          }
          setNudge(null);
          setMenuOpen(false);
          return;
        }

        let conversationId = typeof nudge?.metadata?.conversationId === "string"
          ? nudge.metadata.conversationId
          : undefined;

        if (!conversationId && nudge) {
          try {
            const res = await authFetch("/api/nikki/nudge/action", {
              method: "POST",
              body: JSON.stringify({
                action: "talk",
                nudgeId: nudge.id || undefined,
                trigger: nudge.trigger || "general_checkin",
                message: nudge.message || undefined,
                metadata: nudge.metadata || {},
                timezone: getTimezone(),
              }),
            });
            const json = await res.json().catch(() => ({}));
            if (res.ok && json?.data?.conversationId) {
              conversationId = json.data.conversationId as string;
            }
          } catch {
            // Fall back to opening the existing Companion chat
          }
        }

        if (window.companionDesktop?.openMainConversation) {
          const result = await window.companionDesktop.openMainConversation({
            conversationId,
          });
          if (!result?.ok) throw new Error(result?.error || "Companion could not be opened.");
        } else {
          const target = conversationId
            ? `/dashboard?conversationId=${encodeURIComponent(conversationId)}`
            : "/dashboard";
          window.open(target, "_blank");
        }
        setNudge(null);
        setMenuOpen(false);
        setSnoozeOpen(false);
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
        const snoozeMins = typeof minutes === "number" ? minutes : 25;
        const res = await authFetch("/api/nikki/nudge/action", {
          method: "POST",
          body: JSON.stringify({
            action: "snooze",
            nudgeId: activeNudge?.id || undefined,
            trigger: activeNudge?.trigger || "general_checkin",
            metadata: activeNudge?.metadata || {},
            minutes: snoozeMins,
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
        setMenuOpen(false);
        setSnoozeOpen(false);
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
        setMenuOpen(false);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "Could not acknowledge reminder.");
      } finally {
        setIsActing(false);
      }
    },
    [firebaseUser, isActing, nudge]
  );

  const handleDoingNow = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (isActing) return;
      console.info("[Nikki UI] button click: Doing Now");
      setIsActing(true);
      setActionError(null);
      const activeNudge = nudge;
      try {
        if (!firebaseUser) {
          if (window.companionDesktop?.openMainConversation) {
            await window.companionDesktop.openMainConversation({ loginRequired: true });
          } else {
            window.open("/login", "_blank");
          }
          return;
        }
        const meta = (activeNudge?.metadata || {}) as Record<string, unknown>;
        const taskId = typeof meta.taskId === "string" ? meta.taskId : typeof meta.targetId === "string" ? meta.targetId : undefined;
        const itemTitle =
          (typeof meta.itemTitle === "string" && meta.itemTitle) ||
          (typeof meta.taskTitle === "string" && meta.taskTitle) ||
          (typeof meta.targetTitle === "string" && meta.targetTitle) ||
          (typeof meta.activityTitle === "string" && meta.activityTitle) ||
          undefined;

        if (activeNudge) {
          await authFetch("/api/nikki/nudge/action", {
            method: "POST",
            body: JSON.stringify({
              action: "start",
              nudgeId: activeNudge.id || undefined,
              trigger: activeNudge.trigger || "timetable_unstarted",
              metadata: meta,
              timezone: getTimezone(),
            }),
          }).catch(() => {});
        }

        const params = new URLSearchParams({ autostart: "1" });
        if (taskId) params.set("taskId", taskId);
        if (itemTitle) params.set("title", itemTitle);
        const focusPath = `/focus?${params.toString()}`;

        if (window.companionDesktop?.openMainConversation) {
          const result = await window.companionDesktop.openMainConversation({ path: focusPath });
          if (!result?.ok) throw new Error(result?.error || "Companion could not be opened.");
        } else {
          window.open(focusPath, "_blank");
        }
        clearLocalSnoozeTimer();
        setNudge(null);
        setMenuOpen(false);
        setSnoozeOpen(false);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "Could not start Focus Mode.");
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
      setIsActing(true);
      setActionError(null);
      const activeNudge = nudge;
      try {
        if (!firebaseUser) throw new Error("Sign in to update this reminder.");
        const response = await authFetch("/api/nikki/nudge/action", {
          method: "POST",
          body: JSON.stringify({
            action: actionType,
            nudgeId: activeNudge?.id || undefined,
            trigger: activeNudge?.trigger || "timetable_unstarted",
            metadata: activeNudge?.metadata || {},
            timezone: getTimezone(),
          }),
        });
        if (!response.ok) throw new Error("Action failed.");
        clearLocalSnoozeTimer();
        setNudge(null);
        setMenuOpen(false);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "Action failed.");
      } finally {
        setIsActing(false);
      }
    },
    [firebaseUser, isActing, nudge]
  );

  const handleAvatarClick = useCallback(() => {
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    console.info("[Nikki UI] avatar click: toggle interaction menu");
    if (overlayState.minimized) {
      setOverlayState((prev) => ({ ...prev, minimized: false }));
      window.companionDesktop?.setFloatingMinimized(false);
      return;
    }
    setActionError(null);
    setMenuOpen((open) => !open);
  }, [overlayState.minimized]);

  const handleHideToTray = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    console.info("[Nikki UI] button click: hide to system tray");
    setNudge(null);
    setMenuOpen(false);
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

  return (
    <div
      ref={floatingRootRef}
      className="relative inline-flex h-fit w-fit max-w-[340px] flex-col items-end gap-1.5 p-2 select-none pointer-events-none"
      style={{ background: "transparent" }}
    >
      {floatingTransparencyStyle}

      <AnimatePresence initial={false}>
        {menuOpen && (
          <motion.div
            initial={{ opacity: 0, y: 5, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.97 }}
            className="pointer-events-auto relative z-30 flex w-40 flex-col gap-1 rounded-2xl border border-white/15 bg-slate-950/90 p-1.5 text-white shadow-xl backdrop-blur-md"
            aria-label="Nikki actions"
          >
            <button
              type="button"
              disabled={isActing}
              onClick={handleTalkToNikki}
              className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium hover:bg-white/10 disabled:opacity-50"
            >
              <MessageCircle className="h-3.5 w-3.5 text-violet-300" />
              Talk to Nikki
            </button>
            {nudge && (
              <>
                <button
                  type="button"
                  disabled={isActing}
                  onClick={handleDoingNow}
                  className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-emerald-200 hover:bg-white/10 disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5 text-emerald-300" />
                  Doing Now
                </button>
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSnoozeOpen((open) => !open);
                    }}
                    className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium hover:bg-white/10 disabled:opacity-50"
                  >
                    <Clock className="h-3.5 w-3.5 text-sky-300" />
                    Snooze
                  </button>
                  {snoozeOpen && (
                    <div className="flex items-center gap-1 px-1.5 pb-1">
                      {[10, 25, 30].map((mins) => (
                        <button
                          key={mins}
                          type="button"
                          disabled={isActing}
                          onClick={(e) => handleSnooze(e, mins)}
                          className="flex-1 rounded-lg border border-white/15 bg-white/5 py-1 text-[10px] font-medium text-sky-200 hover:bg-white/15 disabled:opacity-50"
                        >
                          {mins}m
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  disabled={isActing}
                  onClick={(e) => reminderKind === "timetable"
                    ? handleTimetableAction(e, "done")
                    : handleAcknowledge(e)}
                  className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium hover:bg-white/10 disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5 text-emerald-300" />
                  Done
                </button>
              </>
            )}
            <button
              type="button"
              onClick={handleHideToTray}
              className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-white/75 hover:bg-white/10 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
              Hide
            </button>
            {actionError && (
              <p role="alert" className="px-2.5 pb-1 text-[10px] leading-snug text-rose-300">
                {actionError}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <div className="flex items-end gap-2">
        <AnimatePresence initial={false}>
          {nudge && !overlayState.minimized && (
            <motion.div
              initial={{ opacity: 0, x: 8, scale: 0.97 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: 6, scale: 0.97 }}
              onMouseEnter={handleMouseEnterInteractive}
              onMouseLeave={handleMouseLeaveInteractive}
              className="pointer-events-auto mb-1 max-w-[230px] rounded-xl border border-white/15 bg-slate-950/90 px-3 py-2 text-[11px] leading-snug text-white shadow-lg backdrop-blur-md"
            >
              <p>{nudge.message}</p>
              <div className="mt-2 flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  disabled={isActing}
                  onClick={handleTalkToNikki}
                  className="rounded-lg bg-violet-500/85 px-2 py-1 text-[10px] font-medium text-white hover:bg-violet-400 disabled:opacity-50"
                >
                  Talk to me
                </button>
                <button
                  type="button"
                  disabled={isActing}
                  onClick={handleDoingNow}
                  className="rounded-lg bg-emerald-500/25 border border-emerald-400/35 px-2 py-1 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/35 disabled:opacity-50"
                >
                  Doing Now
                </button>
                <button
                  type="button"
                  disabled={isActing}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSnoozeOpen((open) => !open);
                  }}
                  className="rounded-lg bg-white/10 px-2 py-1 text-[10px] font-medium text-sky-200 hover:bg-white/20 disabled:opacity-50"
                >
                  Snooze
                </button>
              </div>
              {snoozeOpen && (
                <div className="mt-1.5 flex items-center gap-1">
                  {[10, 25, 30].map((mins) => (
                    <button
                      key={mins}
                      type="button"
                      disabled={isActing}
                      onClick={(e) => handleSnooze(e, mins)}
                      className="flex-1 rounded-md border border-white/15 bg-white/5 py-0.5 text-[10px] font-medium text-sky-200 hover:bg-white/15 disabled:opacity-50"
                    >
                      {mins}m
                    </button>
                  ))}
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        <div
          onMouseEnter={handleMouseEnterInteractive}
          onMouseLeave={handleMouseLeaveInteractive}
          className="pointer-events-auto relative z-10 flex flex-col items-center"
        >
          <div
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onClick={handleAvatarClick}
            title="Click Nikki for actions; drag to move"
            className="relative cursor-grab drop-shadow-[0_5px_14px_rgba(124,92,255,0.32)] active:cursor-grabbing"
          >
            <CompanionCharacter pose={currentPose} className="h-24 w-24" />
          </div>
          {!isOnline && (
            <span className="sr-only">Offline; waiting to reconnect</span>
          )}
        </div>
      </div>
    </div>
  );
}

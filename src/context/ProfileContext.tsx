"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "@/context/AuthContext";
import { authFetch, AuthFetchError } from "@/lib/api/authFetch";
import type { ProfileUpdatePayload, UserProfile } from "@/types/profile";

interface ProfileContextValue {
  profile: UserProfile | null;
  /** True while auth is resolving OR the profile fetch is in flight. */
  loading: boolean;
  error: ProfileLoadError | null;
  refetch: () => Promise<void>;
  updateProfile: (payload: ProfileUpdatePayload) => Promise<UserProfile>;
}

export interface ProfileLoadError {
  kind: "auth" | "network" | "database" | "not-found" | "server";
  message: string;
}

class ProfileRequestError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "ProfileRequestError";
  }
}

function profileLoadError(error: unknown): ProfileLoadError {
  if (error instanceof AuthFetchError) {
    if (error.status === 401 || /signed in|sign in again|refresh your session/i.test(error.message)) {
      return { kind: "auth", message: "Your sign-in has expired. Sign in again, then retry your profile." };
    }
    if (/couldn't reach|check your connection/i.test(error.message)) {
      return { kind: "network", message: "Companion is offline or unreachable. Check your connection and retry." };
    }
  }

  if (error instanceof ProfileRequestError) {
    if (error.code === "DB_CONNECTION_ERROR" || error.code === "DB_NOT_CONFIGURED") {
      return { kind: "database", message: error.message };
    }
    if (error.code === "PROFILE_NOT_FOUND") {
      return { kind: "not-found", message: "No profile is linked to this signed-in account yet. Retry to reconnect it." };
    }
    if (error.status === 401) {
      return { kind: "auth", message: "Your sign-in has expired. Sign in again, then retry your profile." };
    }
    return { kind: "server", message: error.message || "The profile service returned an error. Retry shortly." };
  }

  return { kind: "server", message: "The profile could not be loaded. Retry, and try again shortly if it persists." };
}

const ProfileContext = createContext<ProfileContextValue | undefined>(undefined);

/**
 * Loads the authenticated user's MongoDB profile (never localStorage)
 * and exposes it app-wide. `loading` here already factors in auth's
 * own loading state, so consumers only need to check one flag.
 */
export function ProfileProvider({ children }: { children: ReactNode }) {
  const { firebaseUser, loading: authLoading } = useAuth();
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<ProfileLoadError | null>(null);
  const requestSequence = useRef(0);

  const fetchProfile = useCallback(async () => {
    if (!firebaseUser) {
      setProfile(null);
      setError({ kind: "auth", message: "Sign in to load your profile." });
      setFetching(false);
      return;
    }

    const requestId = ++requestSequence.current;
    setFetching(true);
    setError(null);
    try {
      let res = await authFetch("/api/user/profile", { method: "GET" });
      let json = await res.json().catch(() => null);

      // AuthContext syncs this Firebase UID on sign-in. A first profile load
      // can race that request; use the existing idempotent sync route once,
      // then retry the UID-scoped profile read. Its unique UID index prevents
      // duplicate user documents and $setOnInsert preserves existing fields.
      if (res.status === 404 && json?.error?.code === "PROFILE_NOT_FOUND") {
        const sync = await authFetch("/api/auth/sync", {
          method: "POST",
          body: JSON.stringify({}),
        });
        if (!sync.ok) {
          const syncJson = await sync.json().catch(() => null);
          throw new ProfileRequestError(
            syncJson?.error?.message ?? "Companion could not reconnect your account profile.",
            sync.status,
            syncJson?.error?.code
          );
        }
        res = await authFetch("/api/user/profile", { method: "GET" });
        json = await res.json().catch(() => null);
      }

      if (!res.ok) {
        throw new ProfileRequestError(
          json?.error?.message ?? "The profile service returned an error. Retry shortly.",
          res.status,
          json?.error?.code
        );
      }
      if (!json?.data) {
        throw new ProfileRequestError(
          "No profile is linked to this signed-in account yet. Retry to reconnect it.",
          404,
          "PROFILE_NOT_FOUND"
        );
      }
      if (requestId === requestSequence.current) {
        setProfile(json.data as UserProfile);
        setError(null);
      }
    } catch (err) {
      if (requestId === requestSequence.current) {
        const loadError = profileLoadError(err);
        setError(loadError);
        console.error("[Companion Profile] Profile load failed.", loadError.kind, err);
      }
    } finally {
      if (requestId === requestSequence.current) setFetching(false);
    }
  }, [firebaseUser]);

  useEffect(() => {
    if (authLoading) return;
    if (!firebaseUser) {
      requestSequence.current += 1;
      setProfile(null);
      setError(null);
      setFetching(false);
      return;
    }
    setProfile((current) => current?.firebaseUid === firebaseUser.uid ? current : null);
    void fetchProfile();
  }, [firebaseUser, authLoading, fetchProfile]);

  // A transient outage can happen after Firebase has restored its durable
  // session. Retry network and server failures only after the real backend
  // health endpoint (including MongoDB) responds successfully. A 401 remains
  // an authentication error and continues through the normal login flow.
  useEffect(() => {
    if (!firebaseUser || (error?.kind !== "network" && error?.kind !== "server")) return;
    let active = true;
    let delay = 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reconnect = async () => {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        let response: Response;
        try {
          response = await fetch("/api/health", {
            cache: "no-store",
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeout);
        }
        const health = response.ok ? await response.json().catch(() => null) : null;
        if (health?.data?.status === "ok" && health?.data?.database === "connected") {
          if (active) await fetchProfile();
          return;
        }
      } catch {
        // Retry below; connectivity is determined by the backend health route.
      }
      if (!active) return;
      timer = setTimeout(() => void reconnect(), delay);
      delay = Math.min(Math.round(delay * 1.7), 30000);
    };
    timer = setTimeout(() => void reconnect(), delay);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [firebaseUser, error?.kind, fetchProfile]);

  const updateProfile = useCallback(async (payload: ProfileUpdatePayload): Promise<UserProfile> => {
    const res = await authFetch("/api/user/profile", {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok) {
      throw new ProfileRequestError(
        json?.error?.message ?? "The profile could not be saved. Retry shortly.",
        res.status,
        json?.error?.code
      );
    }
    if (!json?.data) throw new ProfileRequestError("The profile service returned no saved profile.", 500);
    setProfile(json.data);
    setError(null);
    return json.data as UserProfile;
  }, []);

  return (
    <ProfileContext.Provider
      value={{ profile, loading: authLoading || fetching, error, refetch: fetchProfile, updateProfile }}
    >
      {children}
    </ProfileContext.Provider>
  );
}

export function useProfile(): ProfileContextValue {
  const ctx = useContext(ProfileContext);
  if (!ctx) {
    throw new Error("useProfile must be used within a ProfileProvider");
  }
  return ctx;
}

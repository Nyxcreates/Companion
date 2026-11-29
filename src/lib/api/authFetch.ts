"use client";

import { firebaseAuth } from "@/lib/firebase/client";

export class AuthFetchError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "AuthFetchError";
    this.status = status;
  }
}

/**
 * The one place in the app that attaches a Firebase ID token to an
 * outgoing API request. Every authenticated client call should go
 * through this instead of hand-building headers — reused by
 * AuthContext (profile sync) and ProfileContext (profile GET/PATCH).
 */
export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const user = firebaseAuth?.currentUser;
  if (!user) {
    throw new AuthFetchError("You need to be signed in to do that.");
  }

  const readToken = async (forceRefresh: boolean) => {
    try {
      return await user.getIdToken(forceRefresh);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "auth/network-request-failed") {
        throw new AuthFetchError("Couldn't reach Firebase to refresh your session. Check your connection and try again.");
      }
      throw new AuthFetchError("Firebase couldn't refresh your session. Please sign in again.");
    }
  };

  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const requestWithToken = (token: string) => {
    const authenticatedHeaders = new Headers(headers);
    authenticatedHeaders.set("Authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers: authenticatedHeaders });
  };

  let token: string;
  try {
    token = await readToken(false);
  } catch (error) {
    if (error instanceof AuthFetchError) throw error;
    throw new AuthFetchError("Couldn't reach Firebase to check your session. Check your connection and try again.");
  }

  let response: Response;
  try {
    response = await requestWithToken(token);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new AuthFetchError("Couldn't reach Companion. Check your connection and try again.");
  }

  if (response.status !== 401) return response;

  // A Firebase ID token can be rejected after server-side clock/key changes
  // even while the Firebase user session is still valid. Force one refresh and
  // retry before telling the user that reauthentication is necessary.
  token = await readToken(true);
  try {
    response = await requestWithToken(token);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new AuthFetchError("Couldn't reach Companion. Check your connection and try again.");
  }

  if (response.status === 401) {
    throw new AuthFetchError("Your Firebase session was rejected after token refresh. Please sign in again.", 401);
  }
  return response;
}

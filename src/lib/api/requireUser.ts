import type { NextRequest } from "next/server";
import { verifyIdToken } from "@/lib/firebase/admin";

export class ApiAuthError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 401, code = "UNAUTHORIZED") {
    super(message);
    this.name = "ApiAuthError";
    this.status = status;
    this.code = code;
  }
}

export interface VerifiedUser {
  uid: string;
  email: string | null;
  name: string | null;
}

/**
 * The single place every authenticated API route derives identity
 * from. Reads the Authorization header, verifies it with Firebase
 * Admin, and returns the verified UID. Never trust a UID supplied in
 * a request body or query string for ownership — only this.
 */
export async function requireAuthenticatedUser(request: NextRequest): Promise<VerifiedUser> {
  const authHeader = request.headers.get("authorization") ?? request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    throw new ApiAuthError("Missing or invalid Authorization header.");
  }

  const idToken = authHeader.slice("Bearer ".length).trim();
  if (!idToken) {
    throw new ApiAuthError("Missing bearer token.");
  }

  try {
    const decoded = await verifyIdToken(idToken);
    return { uid: decoded.uid, email: decoded.email ?? null, name: decoded.name ?? null };
  } catch (error) {
    // Always log the real cause server-side.
    // eslint-disable-next-line no-console
    console.error("[Companion] Firebase token verification failed:", error);

    const message = error instanceof Error ? error.message : String(error);
    const code = typeof (error as { code?: unknown })?.code === "string"
      ? (error as { code: string }).code
      : "";

    // Server misconfiguration (missing env vars) — safe to surface
    // exactly, since it only names variables, never values.
    if (message.startsWith("Firebase Admin credentials are missing")) {
      throw new ApiAuthError(message, 500, "ADMIN_NOT_CONFIGURED");
    }

    // Malformed private key — a very common copy/paste issue with
    // FIREBASE_ADMIN_PRIVATE_KEY. Detected from the error text, never
    // from the key value itself.
    if (
      message.toLowerCase().includes("failed to parse private key") ||
      message.toLowerCase().includes("invalid pem")
    ) {
      throw new ApiAuthError(
        "FIREBASE_ADMIN_PRIVATE_KEY looks malformed. Re-copy it from the Firebase console, wrap the whole value in double quotes, keep its \\n sequences, then restart the dev server.",
        500,
        "ADMIN_KEY_MALFORMED"
      );
    }

    // The token audience is the Firebase project ID. A deployment pointed at
    // a different Admin project is a server configuration issue, not a bad
    // password or expired user session.
    if (/incorrect ["'](?:aud|iss)["']/i.test(message)) {
      throw new ApiAuthError("Firebase client and Admin project configuration do not match.", 500, "FIREBASE_PROJECT_MISMATCH");
    }

    const normalizedCode = code.toLowerCase();
    const isTemporaryVerificationFailure =
      normalizedCode === "app/network-error" ||
      normalizedCode === "auth/network-request-failed" ||
      normalizedCode === "auth/internal-error" ||
      /network|eacces|econnreset|econnrefused|enotfound|etimedout|socket|temporar/i.test(message);
    if (isTemporaryVerificationFailure) {
      throw new ApiAuthError("Firebase could not verify this session right now. Please retry shortly.", 503, "AUTH_VERIFICATION_UNAVAILABLE");
    }

    if (normalizedCode === "auth/insufficient-permission" || normalizedCode === "auth/invalid-credential") {
      throw new ApiAuthError("Firebase Admin credentials cannot verify users in this project.", 500, "ADMIN_CREDENTIALS_INVALID");
    }

    const isInvalidToken = new Set([
      "auth/argument-error",
      "auth/id-token-expired",
      "auth/id-token-revoked",
      "auth/invalid-id-token",
      "auth/user-disabled",
      "auth/user-not-found",
    ]).has(normalizedCode);
    if (isInvalidToken) {
      throw new ApiAuthError("Your Firebase session is invalid or expired. Please sign in again.", 401, "UNAUTHORIZED");
    }

    // Unknown verification failures are server-side failures. Returning 401
    // here makes clients sign users out for outages or Admin SDK regressions.
    throw new ApiAuthError("Firebase could not verify this session right now. Please retry shortly.", 503, "AUTH_VERIFICATION_UNAVAILABLE");
  }
}

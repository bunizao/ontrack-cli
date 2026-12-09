import type { Cookie } from "okta-auth-cli";

// Runtime-neutral Okta state helpers that need no runtime import of okta-auth-cli.
// Keeping these separate lets auth.ts read stored sessions without loading okta-auth-cli
// until an Okta sign-in or renewal actually runs.

export const OKTA_SETUP = "`okta-auth setup` (`okta setup` with the Python okta-auth-cli)";

/** Re-sign in this long before the seven-day refresh cookie lapses. */
export const RENEW_BEFORE_REFRESH_EXPIRY_MS = 48 * 60 * 60 * 1_000;

export type OktaBlockCode =
  | "credentials_rejected"
  | "passcode_rejected"
  | "mfa_unsupported"
  | "invalid_secret"
  | "account_mismatch"
  | "retries_exhausted";

export interface OktaState {
  /** SHA-256 of the credentials the fields below belong to. New credentials start over. */
  readonly secrets: string;
  /** A refusal no retry can fix, or too many transient failures. Nothing runs while set. */
  readonly blocked?: OktaBlockCode;
  readonly failures: number;
  /** Milliseconds since the epoch. */
  readonly next_attempt_at?: number;
  readonly device_token?: string;
  readonly okta_session?: Cookie[];
}

/** True when the refresh cookie is gone or has under 48 hours left. */
export function oktaRenewalDue(refreshExpiresAt: Date | null | "missing", nowMs: number): boolean {
  if (refreshExpiresAt === "missing") return true;
  return refreshExpiresAt !== null && refreshExpiresAt.valueOf() - nowMs < RENEW_BEFORE_REFRESH_EXPIRY_MS;
}

const BLOCK_CODES = new Set<string>([
  "credentials_rejected",
  "passcode_rejected",
  "mfa_unsupported",
  "invalid_secret",
  "account_mismatch",
  "retries_exhausted",
]);

function isCookie(value: unknown): value is Cookie {
  if (typeof value !== "object" || value === null) return false;
  const cookie = value as Record<string, unknown>;
  return typeof cookie.name === "string" && typeof cookie.value === "string" && typeof cookie.domain === "string"
    && typeof cookie.path === "string" && typeof cookie.secure === "boolean" && typeof cookie.httpOnly === "boolean"
    && (cookie.expires === undefined || typeof cookie.expires === "number");
}

/** Reads a stored OktaState back, or undefined when it is not one. */
export function readOktaState(value: unknown): OktaState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  if (typeof data.secrets !== "string" || typeof data.failures !== "number") return undefined;
  const blocked = typeof data.blocked === "string" && BLOCK_CODES.has(data.blocked) ? data.blocked as OktaBlockCode : undefined;
  const session = Array.isArray(data.okta_session) ? data.okta_session.filter(isCookie) : undefined;
  return {
    secrets: data.secrets,
    failures: data.failures,
    ...(blocked ? { blocked } : {}),
    ...(typeof data.next_attempt_at === "number" ? { next_attempt_at: data.next_attempt_at } : {}),
    ...(typeof data.device_token === "string" && data.device_token ? { device_token: data.device_token } : {}),
    ...(session?.length ? { okta_session: session } : {}),
  };
}

import type { SignedInUser } from './accounts';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  OPENROUTER_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  /** The one address of the app (sign-in cookies and GAuth's answers belong to it). */
  APP_ORIGIN: string;
  GAUTH_ORIGIN: string;
  GAUTH_CERTS: string;
  BETTER_AUTH_SECRET?: string;
  /**
   * Calendizer's key for GAuth's status check (a secret, from its page in GAuth).
   * Without it GAuth sessions aren't renewed and end 30 days after sign-in.
   */
  GAUTH_STATUS_KEY?: string;
  /** The code a new password account needs; without one, nobody can register. */
  INVITE_CODE?: string;
}

/** Hono context variables set by middleware. */
export type Vars = {
  userId: string;
  user: SignedInUser;
};

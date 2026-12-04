/**
 * Better Auth for the accounts module (./index.ts loads this with import(), so a
 * request that doesn't touch an account never evaluates Better Auth or the SAML
 * libraries).
 *
 * Two kinds of account, never both on one user (GAuth's README, "Registering an app"):
 * - password accounts: a username and a password, made by anyone (or, with
 *   `signUp`, by whoever has the invite code). Better Auth wants
 *   an email on every user, so theirs is a stand-in under `.invalid` (never a real
 *   address, so it can't collide with a GAuth one);
 * - GAuth accounts (https://auth.gpeake.com, passkeys over SAML): an account row with
 *   providerId "gauth", keyed on the permanent GAuth user id. Made on first sign-in,
 *   or by linking an existing account (scripts/link-gauth.mjs). Password sign-in
 *   refuses them (USE_GAUTH), so a password can never get around their passkeys.
 *
 * Configured as GAuth's admin snippet says, for better-auth / @better-auth/sso
 * 1.7.18; recheck on upgrade.
 */
import { sso } from "@better-auth/sso";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { username } from "better-auth/plugins";
import * as z from "zod";
import { hashPassword, verifyPassword } from "./password";

export const GAUTH_PROVIDER = "gauth";
/**
 * Sessions slide: one used at least once a month never ends. Better Auth renews it
 * at most once a day (SESSION_RENEW_SECONDS), and a GAuth session's renewal asks
 * GAuth first (databaseHooks below), so disabling someone, removing their role, or
 * recovering their account in GAuth reaches the app within a day.
 */
const SESSION_SECONDS = 60 * 60 * 24 * 30;
const SESSION_RENEW_SECONDS = 60 * 60 * 24;
export const USERNAME = /^[a-zA-Z0-9_]{3,30}$/;

export interface AuthConfig {
  db: D1Database;
  /** This app's origin, e.g. https://decklister.gpeake.com. */
  appOrigin: string;
  secret: string | undefined;
  /** GAuth's origin, e.g. https://auth.gpeake.com. */
  gauthOrigin: string | undefined;
  /** GAuth's signing certificate(s), PEM, all in one string. */
  gauthCerts: string | undefined;
  /**
   * This app's key for GAuth's status check (made on the app's page in GAuth; a
   * secret, GAUTH_STATUS_KEY). Unset, GAuth sessions aren't renewed and end 30 days
   * after their last renewal.
   */
  gauthStatusKey: string | undefined;
  /**
   * Who may make a password account. Left out: anyone. `{ inviteCode }`: whoever
   * sends that code as `invite` with the sign-up. `{}` (a missing code): nobody.
   */
  signUp?: { inviteCode?: string | undefined };
}

/** The PEM certificates in a string (a var can't hold a list). */
export const parseCerts = (pems: string | undefined) =>
  (pems ?? "").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];

/** Where GAuth must send sign-ins, and what it knows this app as: register both in GAuth. */
export const gauthEndpoints = (appOrigin: string) => ({
  entityId: `${appOrigin}/api/auth/sso/saml2/sp/metadata?providerId=${GAUTH_PROVIDER}`,
  acsUrl: `${appOrigin}/api/auth/sso/saml2/sp/acs/${GAUTH_PROVIDER}`,
});

/** The stand-in email of a password account. */
export const standInEmail = (appOrigin: string, name: string) => `${name.toLowerCase()}@users.${new URL(appOrigin).hostname}.invalid`;

type Adapter = {
  findOne: <T>(q: { model: string; where: { field: string; value: string }[] }) => Promise<T | null>;
};

/** The user an email (anything with an @) or a username names, if any. */
async function findUser(adapter: Adapter, identifier: string): Promise<{ id: string } | null> {
  const value = identifier.trim().toLowerCase();
  if (!value) return null;
  return adapter.findOne<{ id: string }>({ model: "user", where: [{ field: value.includes("@") ? "email" : "username", value }] });
}

export async function signsInWithGAuth(adapter: Adapter, userId: string): Promise<boolean> {
  const row = await adapter.findOne({ model: "account", where: [{ field: "userId", value: userId }, { field: "providerId", value: GAUTH_PROVIDER }] });
  return row !== null;
}

/** Whether two strings are equal, in time that doesn't depend on where they differ. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

type GAuthStatus = { active: false } | { active: true; roles: string[]; email: string; emailVerified: boolean; name: string };

/**
 * Whether a GAuth sign-in this app accepted at `signedInAt` still stands (GAuth's
 * README, "Status check"): no if the person was disabled, lost their role here, or
 * recovered their account or removed a passkey since. null if GAuth didn't answer
 * (down, too many checks, a wrong or missing key): keep what there is, don't extend
 * it, and ask again later.
 */
async function gauthStatus(config: AuthConfig, uid: string, signedInAt: Date): Promise<GAuthStatus | null> {
  if (!config.gauthStatusKey) {
    console.error("GAuth status check skipped: GAUTH_STATUS_KEY is not set");
    return null;
  }
  try {
    const res = await fetch(`${config.gauthOrigin}/api/status?uid=${encodeURIComponent(uid)}&since=${signedInAt.getTime()}`, {
      headers: { authorization: `Bearer ${config.gauthStatusKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) return (await res.json()) as GAuthStatus;
    console.error("GAuth status check failed", res.status, await res.text());
  } catch (error) {
    console.error("GAuth status check failed", String(error));
  }
  return null;
}

/** GAuth's roles for this app as a list (one role arrives as a string, several as an array). */
const roleList = (raw: unknown): string[] => (Array.isArray(raw) ? raw : [raw]).filter((r): r is string => typeof r === "string" && r !== "");

/** Password sign-in endpoints, and the field each names the account by. */
const PASSWORD_SIGN_IN: Record<string, "email" | "username"> = { "/sign-in/email": "email", "/sign-in/username": "username" };

/**
 * `/sign-in/discover`, the USE_GAUTH rule, and sign-up by username alone.
 *
 * Discovery says "gauth" only for an account linked to GAuth; anything else, an
 * address nobody uses included, gets "password". So it reveals which addresses use
 * GAuth here, not which accounts exist.
 */
const accountRules = ({ appOrigin, signUp }: AuthConfig) =>
  ({
    id: "account-rules",
    endpoints: {
      discoverSignIn: createAuthEndpoint(
        "/sign-in/discover",
        { method: "POST", body: z.object({ identifier: z.string().max(320) }) },
        async (ctx) => {
          const adapter = ctx.context.adapter as unknown as Adapter;
          const user = await findUser(adapter, ctx.body.identifier);
          const gauth = user !== null && (await signsInWithGAuth(adapter, user.id));
          return ctx.json(gauth ? { method: "gauth" as const } : { method: "password" as const });
        },
      ),
    },
    hooks: {
      before: [
        {
          // A password can't get into a GAuth account.
          matcher: (ctx) => ctx.path !== undefined && ctx.path in PASSWORD_SIGN_IN,
          handler: createAuthMiddleware(async (ctx) => {
            const field = PASSWORD_SIGN_IN[ctx.path ?? ""];
            const identifier = (ctx.body as Record<string, unknown> | undefined)?.[field ?? ""];
            if (typeof identifier !== "string") return;
            const adapter = ctx.context.adapter as unknown as Adapter;
            const user = await findUser(adapter, identifier);
            if (user && (await signsInWithGAuth(adapter, user.id))) {
              throw new APIError("FORBIDDEN", { code: "USE_GAUTH", message: "This account signs in with GAuth." });
            }
          }),
        },
        {
          // Sign-up takes a username and a password (and the invite code, when
          // `signUp` asks for one), nothing else. The email is
          // always the stand-in, so nobody can sign up as a real address (which
          // would also block that address's GAuth sign-in: accounts never link by email).
          matcher: (ctx) => ctx.path === "/sign-up/email",
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as Record<string, unknown>;
            if (signUp) {
              if (!signUp.inviteCode) throw new APIError("FORBIDDEN", { code: "SIGN_UP_CLOSED", message: "Registration is closed." });
              const invite = typeof body.invite === "string" ? body.invite.trim() : "";
              if (!invite || !(await sameSecret(invite, signUp.inviteCode))) {
                throw new APIError("FORBIDDEN", { code: "INVALID_INVITE", message: "That invite code isn't valid." });
              }
            }
            const name = body.username;
            if (typeof name !== "string" || !USERNAME.test(name)) {
              throw new APIError("BAD_REQUEST", { code: "INVALID_USERNAME", message: "Usernames are 3–30 letters, numbers or underscores." });
            }
            // In place: the endpoint reads this same object.
            for (const key of Object.keys(body)) if (key !== "username" && key !== "password") delete body[key];
            Object.assign(body, { name, displayUsername: name, email: standInEmail(appOrigin, name) });
          }),
        },
        {
          // Emails come from GAuth or are stand-ins; nobody changes them here.
          matcher: (ctx) => ctx.path === "/update-user",
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as Record<string, unknown>;
            if ("email" in body || "username" in body) {
              throw new APIError("BAD_REQUEST", { message: "That can't be changed." });
            }
          }),
        },
      ],
    },
    rateLimit: [{ pathMatcher: (path: string) => path === "/sign-in/discover", window: 60, max: 20 }],
  }) satisfies BetterAuthPlugin;

/** Better Auth's Location for a GAuth sign-in this app turns away. */
export const GAUTH_REFUSED = "/auth/error?error=no_role";

export function buildAuth(config: AuthConfig) {
  const { appOrigin } = config;
  const certs = parseCerts(config.gauthCerts);
  if (!config.secret) throw new Error("BETTER_AUTH_SECRET is not set");
  if (!appOrigin || !config.gauthOrigin || certs.length === 0) throw new Error("APP_ORIGIN / GAUTH_ORIGIN / GAUTH_CERTS are not set");
  const { entityId } = gauthEndpoints(appOrigin);

  const auth = betterAuth({
    appName: new URL(appOrigin).hostname,
    baseURL: appOrigin,
    basePath: "/api/auth",
    secret: config.secret,
    database: config.db,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      password: { hash: hashPassword, verify: verifyPassword },
    },
    // Sliding, for both kinds of account (SESSION_SECONDS). Leave cookieCache off, or
    // at most a few minutes: a cached session isn't looked up, so it isn't checked.
    // Server-side getSession() renews too, so its Set-Cookie has to reach the
    // browser (./index.ts, userOf), or the cookie still runs out a month after sign-in.
    session: { expiresIn: SESSION_SECONDS, updateAge: SESSION_RENEW_SECONDS },
    databaseHooks: {
      session: {
        update: {
          before: async (data, ctx) => {
            // Only a renewal (it moves expiresAt), with the session being renewed.
            const current = ctx?.context.session;
            if (!data.expiresAt || !current) return;
            const account = await ctx.context.adapter.findOne<{ accountId: string }>({
              model: "account",
              where: [{ field: "userId", value: current.user.id }, { field: "providerId", value: GAUTH_PROVIDER }],
            });
            // A password account has nothing upstream to ask: it renews.
            if (!account) return;
            // createdAt is when GAuth signed the person in here; renewals don't change it.
            const status = await gauthStatus(config, account.accountId, new Date(current.session.createdAt));
            // No answer: the session carries on until its current expiry, unrenewed,
            // and the next request asks again.
            if (!status) return { data: { expiresAt: current.session.expiresAt } };
            const roles = status.active ? roleList(status.roles) : [];
            // A no, or no role here (the same rule as a sign-in, provisionUser below):
            // ended here and now. The request gets a 401 and the session is gone, so
            // a copy of the cookie is no use either.
            if (!status.active || roles.length === 0) {
              await ctx.context.internalAdapter.deleteSession(current.session.token);
              return false;
            }
            // Roles, email and name follow GAuth between sign-ins too, as at a sign-in.
            await ctx.context.internalAdapter.updateUser(current.user.id, {
              roles,
              email: String(status.email),
              emailVerified: status.emailVerified === true,
              name: String(status.name ?? status.email),
            });
          },
        },
      },
    },
    // A GAuth sign-in attaches only to the account it created (keyed on the permanent
    // GAuth user id) or one linked on purpose, never to a user with the same email.
    account: { accountLinking: { disableImplicitLinking: true } },
    // GAuth's roles for this app, kept for the record; only the server sets them.
    user: { additionalFields: { roles: { type: "string[]", required: false, input: false } } },
    rateLimit: { enabled: true, storage: "database", customRules: { "/sign-in/sso": { window: 60, max: 10 } } },
    // Cookies stay host-only (Better Auth's default); never crossSubDomainCookies.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    plugins: [
      username({ minUsernameLength: 3, maxUsernameLength: 30, usernameValidator: (name) => USERNAME.test(name) }),
      accountRules(config),
      sso({
        // GAuth is the only identity provider. Nobody can register another one
        // through the API (which would let them sign in as anyone).
        providersLimit: 0,
        defaultSSO: [
          {
            providerId: GAUTH_PROVIDER,
            // Don't turn on domainVerification for this provider: it would make
            // GAuth trusted for every address at this domain.
            domain: new URL(appOrigin).hostname,
            samlConfig: {
              // In Better Auth this names the app (the service provider), not GAuth.
              issuer: entityId,
              entryPoint: `${config.gauthOrigin}/saml/sso`,
              idpMetadata: { entityID: `${config.gauthOrigin}/saml/metadata`, cert: certs },
              spMetadata: { entityID: entityId },
              wantAssertionsSigned: true,
              identifierFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
              mapping: {
                email: "email",
                emailVerified: "emailVerified",
                // Chosen by the person: render it as text.
                name: "displayName",
                extraFields: { roles: "roles" },
              },
              // Required by the types; only used in metadata Better Auth generates.
              callbackUrl: `${appOrigin}/`,
            },
          },
        ],
        // Answers must match a request this app sent (no unsolicited sign-ins), and
        // carry their validity window, with at most a minute of clock difference.
        saml: { enableInResponseToValidation: true, allowIdpInitiated: false, requireTimestamps: true, clockSkew: 60_000 },
        // Safe because accounts never link on email (disableImplicitLinking).
        trustEmailVerified: true,
        // Roles, email and name change in GAuth, so copy them at every sign-in.
        provisionUserOnEveryLogin: true,
        provisionUser: async ({ user, userInfo, provider }) => {
          if (provider.providerId !== GAUTH_PROVIDER) return;
          const roles = roleList(userInfo.roles);
          const ctx = await auth.$context;
          if (roles.length === 0) {
            // GAuth sends no answer for someone without a role here; don't take one anyway.
            await ctx.internalAdapter.deleteUserSessions(user.id);
            throw new APIError("FOUND", undefined, { Location: GAUTH_REFUSED });
          }
          // If the new email belongs to another user, the update fails and so does
          // the sign-in, rather than merging them.
          await ctx.internalAdapter.updateUser(user.id, {
            roles,
            email: String(userInfo.email),
            emailVerified: userInfo.emailVerified === true || userInfo.emailVerified === "true",
            name: String(userInfo.name ?? userInfo.email),
          });
        },
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof buildAuth>;

// The Worker's sign-in wiring: legacy accounts moving to Better Auth (migrations 0004,
// 0005), invite-only registration, cookie sessions, and the feed staying cookie-less on
// any host. src/accounts itself is tested where it lives (Decklister, Pyre).
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/env";
import { d1 } from "./d1.ts";

const ORIGIN = "https://calendizer.test";
const MIGRATIONS = new URL("../migrations/", import.meta.url).pathname;
const CERTS = JSON.parse(`"${/GAUTH_CERTS = "([^"]+)"/.exec(readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8"))![1]}"`);

let sqlite: DatabaseSync;
let env: Env;
let ip = 0;

/** A database with the migrations whose number passes `keep` applied. */
function migrate(db: DatabaseSync, keep: (n: number) => boolean) {
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    if (keep(Number(f.slice(0, 4)))) db.exec(readFileSync(MIGRATIONS + f, "utf8"));
  }
}

function makeEnv(db: DatabaseSync, over: Partial<Env> = {}): Env {
  return {
    DB: d1(db),
    ASSETS: { fetch: async () => new Response("the page", { status: 200 }) } as unknown as Fetcher,
    APP_ORIGIN: ORIGIN,
    GAUTH_ORIGIN: "https://auth.test",
    GAUTH_CERTS: CERTS,
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123456789",
    INVITE_CODE: "LET-ME-IN",
    GAUTH_STATUS_KEY: "test-status-key",
    ...over,
  };
}

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  migrate(sqlite, () => true);
  env = makeEnv(sqlite);
  ip++;
});

/** A browser on ORIGIN: keeps its cookies. */
function browser() {
  const jar = new Map<string, string>();
  const addr = `10.1.${ip}.${Math.floor(Math.random() * 250)}`;
  return async (path: string, init: RequestInit & { json?: unknown; origin?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Origin", init.origin ?? ORIGIN);
    headers.set("CF-Connecting-IP", addr);
    if (jar.size) headers.set("Cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.json !== undefined) headers.set("Content-Type", "application/json");
    const body = init.json !== undefined ? JSON.stringify(init.json) : init.body;
    const res = await app.fetch(new Request(ORIGIN + path, { ...init, headers, body }), env);
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(";");
      const [k, v] = pair.split("=");
      if (attrs.some((a) => /max-age=0\b/i.test(a.trim())) || v === "") jar.delete(k);
      else jar.set(k, v);
    }
    return res;
  };
}

const signIn = (b: ReturnType<typeof browser>, username: string, password: string) =>
  b("/api/auth/sign-in/username", { method: "POST", json: { username, password } });

describe("accounts from before Better Auth", () => {
  it("keep their id, data, feed and password, and the old password columns are cleared", async () => {
    // Before: migrations 0001-0003 and an account made by the old api/src/auth.ts.
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON");
    migrate(sqlite, (n) => n <= 3);
    const saltBytes = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("old calendar pw"), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: saltBytes, iterations: 100_000, hash: "SHA-256" }, key, 256);
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
    const id = "81ce3b49-5e4c-4bd5-8fb7-6ee04c185dc9";
    sqlite
      .prepare(`INSERT INTO users VALUES (?, 'GPeake', ?, ?, 'feed-secret-1', '2026-07-01T00:00:00.000Z', '2026-06-29T02:44:50.715Z')`)
      .run(id, b64(new Uint8Array(bits)), b64(saltBytes));
    sqlite.prepare(`INSERT INTO user_config VALUES (?, ?)`).run(id, JSON.stringify({ wakeup: "06:00", sleep: "22:00", padding: 0, grid: 5, min_break: 15, max_block: 180 }));
    sqlite.prepare(`INSERT INTO intents VALUES ('i1', ?, '{"id":"i1","subject":"guitar"}', 'x', 'x')`).run(id);

    migrate(sqlite, (n) => n === 4);
    env = makeEnv(sqlite);
    const b = browser();
    expect((await signIn(b, "gpeake", "wrong")).status).toBe(401);
    expect((await signIn(b, "GPeake", "old calendar pw")).status).toBe(200);
    expect(await (await b("/api/intents")).json()).toEqual([{ id: "i1", subject: "guitar" }]);
    expect((await (await b("/api/config")).json()).wakeup).toBe("06:00");
    expect(await (await b("/api/feed")).json()).toMatchObject({ url: `${ORIGIN}/feed/feed-secret-1.ics` });
    expect(await (await b("/api/account")).json()).toEqual({ signedIn: true, user: { name: "GPeake", username: "gpeake", method: "password" }, links: [] });

    migrate(sqlite, (n) => n === 5);
    expect(sqlite.prepare(`SELECT password_hash, password_salt FROM users`).all()).toEqual([{ password_hash: "", password_salt: "" }]);
    expect((await signIn(browser(), "gpeake", "old calendar pw")).status).toBe(200);
  });
});

describe("registering", () => {
  it("needs the invite code, and a new account gets a profile, settings and a feed", async () => {
    const b = browser();
    const json = { username: "newbie", password: "correct horse", email: "", name: "" };
    expect((await b("/api/auth/sign-up/email", { method: "POST", json })).status).toBe(403);
    expect((await b("/api/auth/sign-up/email", { method: "POST", json: { ...json, invite: "nope" } })).status).toBe(403);
    expect((await b("/api/auth/sign-up/email", { method: "POST", json: { ...json, invite: "LET-ME-IN" } })).status).toBe(200);
    expect((await (await b("/api/config")).json()).wakeup).toBe("07:00");
    const feed = (await (await b("/api/feed")).json()) as { url: string };
    expect(feed.url).toMatch(new RegExp(`^${ORIGIN}/feed/[0-9a-f-]{36}\\.ics$`));
    const profile = sqlite.prepare(`SELECT u.username, u.password_hash FROM users u JOIN "user" a ON a.id = u.id`).get();
    expect(profile).toEqual({ username: "newbie", password_hash: "" });
  });

  it("is closed without an INVITE_CODE", async () => {
    env = makeEnv(sqlite, { INVITE_CODE: undefined });
    const res = await browser()("/api/auth/sign-up/email", { method: "POST", json: { username: "x_y_z", password: "correct horse", invite: "" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("SIGN_UP_CLOSED");
  });
});

describe("sessions", () => {
  it("everything but the feed needs a session cookie (a bearer token from before is ignored)", async () => {
    const b = browser();
    expect((await b("/api/config")).status).toBe(401);
    expect((await b("/api/intents", { headers: { Authorization: "Bearer abc.def" } })).status).toBe(401);
    expect((await b("/api/auth/login", { method: "POST", json: { username: "a", password: "b" } })).status).toBe(404);
    expect(await (await b("/api/account")).json()).toEqual({ signedIn: false });
  });

  it("refuses writes from other origins", async () => {
    const b = browser();
    await b("/api/auth/sign-up/email", { method: "POST", json: { username: "mallory_target", password: "correct horse", invite: "LET-ME-IN" } });
    const res = await b("/api/feed/rotate", { method: "POST", origin: "https://evil.gpeake.com" });
    expect(res.status).toBe(403);
    expect((await b("/api/feed/rotate", { method: "POST" })).status).toBe(200);
  });

  it("signing out ends the session", async () => {
    const b = browser();
    await b("/api/auth/sign-up/email", { method: "POST", json: { username: "leaver", password: "correct horse", invite: "LET-ME-IN" } });
    expect((await b("/api/config")).status).toBe(200);
    expect((await b("/api/auth/sign-out", { method: "POST", json: {} })).status).toBe(200);
    expect((await b("/api/config")).status).toBe(401);
  });
});

describe("GAuth sessions slide, and GAuth decides at each daily renewal", () => {
  const DAY = 86_400_000;
  let answer: () => Response | Promise<Response>;
  let asked: { url: URL; authorization: string | null }[];
  beforeEach(() => {
    asked = [];
    answer = () => Response.json({ active: true, roles: ["owner"], email: "me@example.com", emailVerified: true, name: "Me" });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push({ url: new URL(String(input)), authorization: new Headers(init?.headers).get("authorization") });
      return answer();
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A signed-in GAuth account (made directly in D1), its session last renewed two days ago. */
  async function gauthUser(username: string) {
    const b = browser();
    await b("/api/auth/sign-up/email", { method: "POST", json: { username, password: "correct horse", invite: "LET-ME-IN" } });
    const { id } = sqlite.prepare(`SELECT "id" FROM "user" WHERE "username" = ?`).get(username) as { id: string };
    const now = new Date().toISOString();
    sqlite.prepare(`DELETE FROM "account" WHERE "userId" = ?`).run(id);
    sqlite.prepare(`INSERT INTO "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, 'gauth', ?, ?, ?)`).run(`acct-${id}`, `uid-${id}`, id, now, now);
    sqlite.prepare(`UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?`).run(new Date(Date.now() + 28 * DAY).toISOString(), id);
    const session = () => sqlite.prepare(`SELECT "createdAt", "expiresAt" FROM "session" WHERE "userId" = ?`).get(id) as { createdAt: string; expiresAt: string } | undefined;
    return { b, id, session };
  }

  it("a request after a day asks GAuth, renews, and sends the renewed cookie with the answer", async () => {
    const { b, id, session } = await gauthUser("gauth_owner");
    const res = await b("/api/config");
    expect(res.status).toBe(200);
    expect(asked).toHaveLength(1);
    expect(asked[0].url.origin + asked[0].url.pathname).toBe("https://auth.test/api/status");
    expect(asked[0].url.searchParams.get("uid")).toBe(`uid-${id}`);
    expect(Number(asked[0].url.searchParams.get("since"))).toBe(new Date(session()!.createdAt).getTime());
    expect(asked[0].authorization).toBe("Bearer test-status-key");
    expect(new Date(session()!.expiresAt).getTime() - Date.now()).toBeGreaterThan(30 * DAY - 60_000);
    expect(res.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c) && /Max-Age=2592000/i.test(c))).toBe(true);
    // Renewed: the next request within the day asks nothing.
    expect((await b("/api/config")).status).toBe(200);
    expect(asked).toHaveLength(1);
  });

  it("signs out when GAuth says no, or leaves no role here", async () => {
    for (const [username, status] of [
      ["gauth_gone", { active: false }],
      ["gauth_norole", { active: true, roles: [], email: "x@example.com", emailVerified: true, name: "X" }],
    ] as const) {
      const { b, session } = await gauthUser(username);
      answer = () => Response.json(status);
      expect((await b("/api/config")).status).toBe(401);
      expect(session()).toBeUndefined();
    }
  });

  it("stays signed in, unrenewed, while GAuth doesn't answer", async () => {
    const { b, session } = await gauthUser("gauth_waiting");
    const expiry = session()!.expiresAt;
    answer = () => new Response("down", { status: 503 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await b("/api/config")).status).toBe(200);
    expect(session()!.expiresAt).toBe(expiry);
  });
});

describe("hosts", () => {
  it("serves the feed on any host without a cookie; everything else moves to APP_ORIGIN", async () => {
    const b = browser();
    await b("/api/auth/sign-up/email", { method: "POST", json: { username: "subscriber", password: "correct horse", invite: "LET-ME-IN" } });
    const { url } = (await (await b("/api/feed")).json()) as { url: string };
    const path = new URL(url).pathname;
    const old = await app.fetch(new Request(`https://calendizer.someone.workers.dev${path}`), env);
    expect(old.status).toBe(200);
    expect(old.headers.get("Content-Type")).toMatch(/^text\/calendar/);
    expect(await old.text()).toMatch(/^BEGIN:VCALENDAR/);
    expect((await app.fetch(new Request(`${ORIGIN}/feed/not-a-secret.ics`), env)).status).toBe(404);

    const page = await app.fetch(new Request("https://calendizer.someone.workers.dev/?x=1"), env);
    expect(page.status).toBe(301);
    expect(page.headers.get("Location")).toBe(`${ORIGIN}/?x=1`);
    expect((await app.fetch(new Request(`${ORIGIN}/`), env)).status).toBe(200);
  });
});

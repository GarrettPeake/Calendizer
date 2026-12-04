# Calendizer

A deterministic calendar **manager** — not a calendar you fill in by hand, but one
you manage by **delegation**. You describe *what* you want ("find me 3 spots of
1–2 hours this week to practice guitar"); an LLM (out of scope here) translates that
into structured **intents**; this library's **solver** deterministically places
concrete **instances** that satisfy the constraints and emits the set of **updates**
to apply to your published calendar.

> **Intents are the source of truth. Instances are derived.**

The solver **always produces a placement**. It never returns "infeasible": when it
cannot satisfy everything it places anyway (overlapping if forced) and attaches a
**conflict report** naming the constraints in tension. Given the same inputs it
always yields the same output.

The authoritative domain spec is [`calendar-intent-schema.md`](./calendar-intent-schema.md);
the type definitions in `src/types.ts` mirror it.

## Install / build

```bash
npm install
npm run build      # compiles the library to dist/
npm run typecheck  # type-checks src + the Cucumber suite
npm test           # runs the full Cucumber suite
```

## Usage

```ts
import { solve } from 'calendizer';

const out = solve({
  config: {
    wakeup: '07:00', sleep: '23:00',
    padding: 0, grid: 5, min_break: 15, max_block: 180,
    location: { lat: 40.7, lon: -74.0 }, utcOffsetMinutes: -240,
  },
  intents: [
    {
      subject: 'guitar practice', mode: 'default', priority: 50,
      duration: [60, 120],
      window: { not_before: '17:00', not_after: '22:00' },
      cardinality: { period: { unit: 'week', interval: 1 }, days: { count: [3, 3] } },
    },
  ],
  modes: [],
  existingCalendar: [],
  horizon: { start: '2026-07-06', end: '2026-07-12' },
});

out.instances; // concrete placed events (stable UIDs)
out.updates;   // create / update / delete / unchanged, keyed by UID
out.conflicts; // constraints in tension, if any
```

`renderICS(out.instances)` flattens the result into an ICS feed.

## Backend (`api/` — Cloudflare Worker)

A Cloudflare Worker (Hono + D1) that persists each user's intents/modes/config,
solves **on the backend over a rolling 12-month horizon** (cached, recomputed when
inputs change, with compute-time metrics), publishes a secret ICS feed, and serves
the frontend as static assets. The AI endpoint runs server-side via OpenRouter
(`deepseek/deepseek-v4-flash`). It lives at https://calendizer.gpeake.com (attached in
the Cloudflare dashboard); the workers.dev address redirects there, except feed URLs,
which keep working on whichever host they were handed out.

**Accounts** are `api/src/accounts` + `web/src/accounts`, the module shared with
Decklister and Pyre (Better Auth on D1; see `api/src/accounts/README.md`). Copy changes
between the apps; don't edit one copy alone.

- A username and password (registering needs `INVITE_CODE`), or
- GAuth (https://auth.gpeake.com, passkeys) for people it gives the `owner` role on
  Calendizer. Typing the email of a GAuth account on the login
  page goes there, and a browser that last signed in with GAuth goes back by itself
  when its session ends. A password account moves to GAuth with
  `node scripts/link-gauth.mjs --remote --user <username> --gauth-id <GAuth user id> --email <GAuth email>`
  (from `api/`); its calendar and feed stay.
- Sessions last 30 days from their last renewal (at most daily, when used). A GAuth
  session's renewal asks GAuth first (`GAUTH_STATUS_KEY`), so disabling someone or
  removing their role there reaches Calendizer within a day.
- The session is a cookie on APP_ORIGIN. Accounts made before this (2026-11) kept their
  ids and passwords (migration 0004). Each account's `users` row is its profile (the
  feed secret), made on first use.
- The feed (`/feed/<secret>.ics`) is the one thing that needs no session: calendar apps
  fetch it as is.

```bash
cd api
npm install
cp .dev.vars.example .dev.vars     # set BETTER_AUTH_SECRET, INVITE_CODE, OPENROUTER_API_KEY (+ a local GAuth's origin/certs)
npm run db:migrate                  # apply D1 schema locally
npm test                            # sign-in wiring (vitest, D1 as node:sqlite)
cd ../web && npm install && npm run build   # build the SPA the Worker serves
cd ../api && npm run dev            # http://localhost:8790 (API + SPA + feed)
```

Endpoints (all `/api/*` need a session cookie, except the account ones):

| Group | Routes |
|-------|--------|
| Accounts | `GET /api/account`; Better Auth under `/api/auth/*` (`sign-up/email` with `invite`, `sign-in/username`, `sign-in/discover`, `sign-out`, SAML); `GET /auth/gauth?next=` |
| Config | `GET/PUT /api/config` |
| Intents | `GET/POST /api/intents`, `GET/PUT/DELETE /api/intents/:id` |
| Modes | `GET/POST /api/modes`, `PUT/DELETE /api/modes/:id` |
| Smart | `POST /api/smart {query}` → parses + persists a new intent |
| Solve | `GET /api/solve` (instances+conflicts, `X-Solve-Ms`), `GET /api/metrics` |
| Feed | `GET /api/feed`, `POST /api/feed/rotate`, public `GET /feed/:secret.ics` |

Deploy (by hand; nothing deploys on push): `git fetch` and make sure you're on
origin/main, build `web/`, then from `api/` run `npm test`, `npm run db:migrate:remote`
(new migrations first: the deployed code may need them), and `npm run deploy`. Secrets
(`wrangler secret put`): `BETTER_AUTH_SECRET`, `INVITE_CODE`, `OPENROUTER_API_KEY`,
`GAUTH_STATUS_KEY` (made on Calendizer's page in GAuth).
GAuth registration (Admin → Service providers): entity ID
`https://calendizer.gpeake.com/api/auth/sso/saml2/sp/metadata?providerId=gauth`, ACS URL
`https://calendizer.gpeake.com/api/auth/sso/saml2/sp/acs/gauth`, role `owner`.

## Frontend (`web/`)

A React + Vite SPA — an authenticated client of the Worker (no client-side solving;
it renders what `GET /api/solve` returns). Log in/register, manage intents (form
editor or one-click presets), describe events in natural language (→ `/api/smart`),
edit config & modes, navigate the 12-month-solved week view, and copy/rotate the
secret ICS feed URL. The Worker serves the built SPA in production; in dev, run
`wrangler dev` (`:8790`) and `web` Vite (`:5173`, which proxies `/api`, `/auth` and
`/feed`). A GAuth sign-in comes back to `:8790` itself.

## Architecture (`src/`)

| Module | Responsibility |
|--------|----------------|
| `types.ts`    | The data model (Intent, Mode, Window, Cardinality, Instance, Update, ConflictReport). |
| `time.ts`     | Pure date/time helpers (ISO ⇄ minutes, ISO weeks, weekday codes) with no host-tz drift. |
| `solar.ts`    | Deterministic NOAA sunrise/sunset/dawn/dusk from lat/lon/date/offset. |
| `markers.ts`  | Resolve symbolic time values + per-date windows (incl. weekday overrides). |
| `modes.ts`    | Active-set rules per date; mode-overlap detection. |
| `expand.ts`   | Expand an intent's cardinality into deterministic placement *slots*. |
| `children.ts` | Tile ordered children into a parent block (fixed + weight slack). |
| `solver.ts`   | The deterministic placer: priority-ordered, earliest-fit, sleep-yielding, conflict-reporting. |
| `ics.ts`      | Render instances to an ICS feed. |

## Determinism contract

The solver places the guaranteed **floor** of every range (`duration[0]`, the `min`
of a day/per_day count, `total.min`), spreads an intent's repetitions evenly across
days (load-balancing) and across the waking day (per_day banding), takes the
**earliest grid-aligned** free slot within each band (compact, habitual,
re-solve-stable), and yields the sleep blackout only when an event can land nowhere
else. `max` is treated as a weak aspiration not filled in this deterministic MVP.
The precise, testable rules are documented in [`features/DSL.md`](./features/DSL.md).

## Test suite

The behaviour is pinned by an extensive **Cucumber** suite — **284 scenarios** across
27 situation files plus seed examples, all sharing one step-definition vocabulary
(`features/step_definitions/steps.ts`, documented in `features/DSL.md`). Each file
sets up a calendar in its `Background` and asserts exactly how placements change as
intents are added: flexible/fixed durations, pinned times, ordered children, modes
(suppression, `all`, overlaps), sleep-yielding, solar & wakeup/sleep markers, window
overrides, per-day stacking, every cardinality shape (weekday/date/count/period/
interval/total), filler intents, priority contention, fixed-event obstacles, forced
overlaps, padding, grid snapping, re-solve update diffs, horizon boundaries, and
full-day integration.

```bash
npm test
```

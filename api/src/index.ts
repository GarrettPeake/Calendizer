import { Hono, type MiddlewareHandler } from 'hono';
import type { Env, Vars } from './env';
import { createAccounts, type Accounts } from './accounts';
import type { GlobalConfig, Instance, Intent, Mode, ValidationResult } from '../../src/index';
import { validateIntent, validateMode, validateConfig } from '../../src/index';
import * as repo from './repo';
import {
  getStoredCalendar,
  storeCalendar,
  resolveCalendar,
  storedCalendarAgeDays,
  type CalendarPayload,
} from './solveService';
import { parseSmart, parseSmartEdit } from './smart';

// Feed re-solves server-side only if the stored calendar is older than this.
// 10 weeks: the horizon is a year, so a feed stays useful for months without a
// client publish — the fallback exists for truly abandoned-but-subscribed
// calendars, not a one-week vacation (which its greedy re-solve handled badly
// enough to lose the planned week before storeCalendar retro-froze history).
const STALE_FEED_DAYS = 70;

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

/* ------------------------------ accounts ------------------------------ */

// Accounts are src/accounts (shared with Decklister and Pyre; see its README): a
// username and password (registering needs INVITE_CODE), or GAuth for people it gives a
// role here. Sessions are a cookie on APP_ORIGIN.
const accountsByEnv = new WeakMap<Env, Accounts>();
function accountsFor(env: Env): Accounts {
  let accounts = accountsByEnv.get(env);
  if (!accounts) {
    accounts = createAccounts({
      db: env.DB,
      appOrigin: env.APP_ORIGIN,
      secret: env.BETTER_AUTH_SECRET,
      gauthOrigin: env.GAUTH_ORIGIN,
      gauthCerts: env.GAUTH_CERTS,
      gauthStatusKey: env.GAUTH_STATUS_KEY,
      signUp: { inviteCode: env.INVITE_CODE },
      // Everything here needs a sign-in; the only secret link is the feed, which
      // calendar apps fetch without one.
      isLinkId: () => false,
      linkPath: () => '/',
    });
    accountsByEnv.set(env, accounts);
  }
  return accounts;
}

app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  // A calendar app keeps the feed URL it subscribed to, whichever host that names
  // (feeds handed out before calendizer.gpeake.com are on workers.dev).
  if (url.pathname.startsWith('/feed/')) return next();
  // One address: sessions and GAuth's answers belong to APP_ORIGIN.
  if (c.env.APP_ORIGIN && url.origin !== c.env.APP_ORIGIN) {
    return c.redirect(c.env.APP_ORIGIN + url.pathname + url.search, 301);
  }
  const accounts = accountsFor(c.env);
  const refused = accounts.crossOriginPost(c.req.raw);
  if (refused) return refused;
  const res = await accounts.route(c.req.raw);
  if (res) return res;
  await next();
});

/** The signed-in account (401 without one), with its profile made on first use. */
const requireAuth: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  const user = await accountsFor(c.env).userOf(c.req.raw);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  await repo.ensureProfile(c.env.DB, user.id, user.username ?? user.id);
  c.set('userId', user.id);
  c.set('user', user);
  await next();
};

function feedUrl(c: { env: Env; req: { url: string } }, secret: string): string {
  return `${c.env.APP_ORIGIN || new URL(c.req.url).origin}/feed/${secret}.ics`;
}
/** First blocking error message, or null. Server rejects on errors; warnings pass. */
function firstError(r: ValidationResult): string | null {
  return r.errors.length ? r.errors[0].message : null;
}

/* --------------------------------- config --------------------------------- */

app.get('/api/config', requireAuth, async (c) => c.json(await repo.getConfig(c.env.DB, c.get('userId'))));

/* --------------------------------- intents / modes (reads) --------------------------------- */

app.get('/api/intents', requireAuth, async (c) => c.json(await repo.listIntents(c.env.DB, c.get('userId'))));

app.get('/api/intents/:id', requireAuth, async (c) => {
  const intent = await repo.getIntent(c.env.DB, c.get('userId'), c.req.param('id'));
  return intent ? c.json(intent) : c.json({ error: 'Not found' }, 404);
});

app.get('/api/modes', requireAuth, async (c) => c.json(await repo.listModes(c.env.DB, c.get('userId'))));

/* --------------------------------- calendar (read + atomic publish) --------------------------------- */

// The stored published calendar (no solve). Empty payload before the first publish.
app.get('/api/calendar', requireAuth, async (c) => {
  const stored = await getStoredCalendar(c.env.DB, c.get('userId'));
  if (!stored) return c.json({ instances: [], conflicts: [], horizon: null, computedAt: null, cached: false });
  return c.json({
    instances: stored.instances,
    conflicts: stored.conflicts,
    horizon: stored.horizon,
    solveMs: stored.solveMs,
    computedAt: stored.computedAt,
    cached: true,
  });
});

interface PublishBody {
  state: { config: GlobalConfig; intents: Intent[]; modes: (Mode & { id: string })[] };
  calendar: CalendarPayload;
}

// Atomic save: replace the full input state (config/intents/modes) AND store the
// client-recomputed calendar in ONE request, so the inputs and the published
// calendar can't diverge. Full-state (not deltas) so rapid client edits coalesce
// to "latest wins" with no merge logic.
app.post('/api/publish', requireAuth, async (c) => {
  const userId = c.get('userId');
  const body = (await c.req.json().catch(() => ({}))) as PublishBody;
  const cal = body.calendar;
  const state = body.state;
  if (!cal || !Array.isArray(cal.instances) || !cal.horizon) {
    return c.json({ error: 'A calendar (instances + horizon) is required' }, 400);
  }
  if (!state || !state.config || !Array.isArray(state.intents) || !Array.isArray(state.modes)) {
    return c.json({ error: 'state (config + intents + modes) is required' }, 400);
  }

  // --- Validate the full state; reject all-or-nothing.
  const ce = firstError(validateConfig(state.config));
  if (ce) return c.json({ error: ce }, 400);
  for (const md of state.modes) {
    const e = firstError(validateMode(md, { others: state.modes.filter((o) => o.id !== md.id) }));
    if (e) return c.json({ error: e }, 400);
  }
  for (const it of state.intents) {
    const e = firstError(validateIntent(it, { config: state.config, modes: state.modes }));
    if (e) return c.json({ error: e }, 400);
  }

  // --- Replace inputs wholesale, then store the calendar (freeze + overlay + render ICS).
  await repo.setConfig(c.env.DB, userId, state.config);
  await repo.replaceModes(c.env.DB, userId, state.modes);
  await repo.replaceIntents(c.env.DB, userId, state.intents);

  const result = await storeCalendar(c.env.DB, userId, state.config, cal);
  return c.json({
    instances: result.instances,
    conflicts: result.conflicts,
    horizon: result.horizon,
    solveMs: result.solveMs,
    computedAt: result.computedAt,
    cached: false,
  });
});

/* --------------------------------- smart --------------------------------- */

app.post('/api/smart', requireAuth, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { query?: string };
  const query = (body.query || '').trim();
  if (!query) return c.json({ error: 'Empty query' }, 400);

  const userId = c.get('userId');
  const config = await repo.getConfig(c.env.DB, userId);
  const today = new Date(Date.now() + (config.utcOffsetMinutes ?? 0) * 60_000).toISOString().slice(0, 10);

  let parsed;
  try {
    parsed = await parseSmart(c.env, query, {
      today,
      wakeup: String(config.wakeup),
      sleep: String(config.sleep),
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }

  // Does NOT persist — the client adds the intent (and any new mode) to its state
  // and publishes atomically. The model returns mode as a NAME (or "default"/"all");
  // resolve it to an existing mode id, or surface a new-mode DRAFT the client will
  // create (assigning an id) and link the intent to.
  let modeDraft: { name: string; span: [string, string] } | null = null;
  let modeRef = parsed.intent.mode;
  if (modeRef && modeRef !== 'default' && modeRef !== 'all') {
    const modes = await repo.listModes(c.env.DB, userId);
    const existing = modes.find((m) => m.name === modeRef);
    if (existing) modeRef = existing.id;
    else if (parsed.mode?.name) modeDraft = { name: parsed.mode.name, span: parsed.mode.span }; // keep modeRef = name
    else modeRef = 'default';
  }
  const intent = { ...parsed.intent, mode: modeRef };
  return c.json({ intent, mode: modeDraft, explanation: parsed.explanation });
});

// Propose an edit to an intent from a natural-language instruction. Does NOT
// persist — returns the updated intent to populate the editor for review, plus a
// summary and any parts of the request that could not be represented.
app.post('/api/smart/edit', requireAuth, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { intent?: Intent; instruction?: string };
  if (!body.intent || !body.instruction?.trim()) return c.json({ error: 'intent and instruction are required' }, 400);

  const userId = c.get('userId');
  const config = await repo.getConfig(c.env.DB, userId);
  const today = new Date(Date.now() + (config.utcOffsetMinutes ?? 0) * 60_000).toISOString().slice(0, 10);

  // Keep the model in name-space: translate the intent's mode id → name on the
  // way in, and the returned name → id on the way out (preserving the original
  // link if the model names a mode that doesn't exist).
  const modes = await repo.listModes(c.env.DB, userId);
  const idToName = new Map(modes.map((m) => [m.id, m.name] as const));
  const nameToId = new Map(modes.map((m) => [m.name, m.id] as const));
  const original = body.intent;
  const forLLM: Intent = {
    ...original,
    mode: original.mode === 'default' || original.mode === 'all' ? original.mode : idToName.get(original.mode) ?? original.mode,
  };

  try {
    const result = await parseSmartEdit(c.env, forLLM, body.instruction.trim(), {
      today,
      wakeup: String(config.wakeup),
      sleep: String(config.sleep),
    });
    const rm = result.intent.mode;
    result.intent.mode = rm === 'default' || rm === 'all' ? rm : nameToId.get(rm) ?? original.mode;
    return c.json(result);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

/* --------------------------------- geo (IP-based, no browser prompt) --------------------------------- */

app.get('/api/geo', requireAuth, (c) => {
  const cf = ((c.req.raw as any).cf ?? {}) as { latitude?: string; longitude?: string; city?: string; region?: string; country?: string; timezone?: string };
  const lat = cf.latitude != null ? Math.round(parseFloat(cf.latitude) * 100) / 100 : undefined;
  const lon = cf.longitude != null ? Math.round(parseFloat(cf.longitude) * 100) / 100 : undefined;
  return c.json({
    lat: Number.isFinite(lat) ? lat : undefined,
    lon: Number.isFinite(lon) ? lon : undefined,
    city: cf.city,
    region: cf.region,
    country: cf.country,
    timezone: cf.timezone,
  });
});

/* --------------------------------- metrics --------------------------------- */

app.get('/api/metrics', requireAuth, async (c) => {
  const recent = await repo.listMetrics(c.env.DB, c.get('userId'), 50);
  const lastMs = recent[0]?.solve_ms ?? null;
  const avgMs = recent.length ? Math.round(recent.reduce((a, r) => a + r.solve_ms, 0) / recent.length) : null;
  return c.json({ recent, lastMs, avgMs });
});

/* --------------------------------- bug reports --------------------------------- */

app.post('/api/bugs', requireAuth, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    description?: string;
    clientDatetime?: string;
    timezone?: string;
    config?: unknown;
    weekStart?: string;
    weekEnd?: string;
    schedule?: unknown;
  };
  const description = (body.description || '').trim();
  if (!description) return c.json({ error: 'A description is required' }, 400);

  const userId = c.get('userId');
  const user = c.get('user');
  const saved = await repo.createBugReport(c.env.DB, userId, user.username ?? user.name, {
    description,
    clientDatetime: body.clientDatetime,
    timezone: body.timezone,
    config: body.config ?? null,
    weekStart: body.weekStart,
    weekEnd: body.weekEnd,
    schedule: body.schedule ?? [],
  });
  return c.json({ ok: true, id: saved.id }, 201);
});

/* --------------------------------- feed mgmt + public feed --------------------------------- */

app.get('/api/feed', requireAuth, async (c) => {
  const user = await repo.getUserById(c.env.DB, c.get('userId'));
  if (!user) return c.json({ error: 'Not found' }, 404);
  return c.json({ url: feedUrl(c, user.feed_secret), rotatedAt: user.feed_rotated_at });
});

app.post('/api/feed/rotate', requireAuth, async (c) => {
  const secret = await repo.rotateFeedSecret(c.env.DB, c.get('userId'));
  return c.json({ url: feedUrl(c, secret), rotatedAt: new Date().toISOString() });
});

app.get('/feed/:file', async (c) => {
  const file = c.req.param('file');
  const secret = file.replace(/\.ics$/i, '');
  const user = await repo.getUserByFeedSecret(c.env.DB, secret);
  if (!user) return c.text('Not found', 404);
  // Serve the client-published calendar; only re-solve server-side (the fallback)
  // if it's missing or older than the staleness threshold.
  const config = await repo.getConfig(c.env.DB, user.id);
  const age = await storedCalendarAgeDays(c.env.DB, user.id, config.utcOffsetMinutes ?? 0);
  let r = await getStoredCalendar(c.env.DB, user.id);
  if (!r || age > STALE_FEED_DAYS) r = await resolveCalendar(c.env.DB, user.id);
  const headers: Record<string, string> = {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': `inline; filename="calendizer.ics"`,
    'X-Solve-Ms': String(r.solveMs),
    'Cache-Control': 'public, max-age=300',
    Vary: 'Accept-Encoding',
  };
  // Return plain text and let Cloudflare's edge compress it. We used to gzip here,
  // but the edge now also compresses the response, which double-gzipped the body
  // (two layers, one Content-Encoding header) and broke calendar-app parsing.
  return new Response(r.ics, { status: 200, headers });
});

/* --------------------------------- static assets (SPA) --------------------------------- */

app.get('/api/*', (c) => c.json({ error: 'Not found' }, 404));
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  // A session renewed while answering (requireAuth looks it up, and once a day that
  // renews it): its new cookie goes out with the response, or the browser's copy
  // still expires a month after sign-in. Outside Hono, because setting c.res in a
  // middleware replaces the new response's Set-Cookie with the old one's.
  fetch: async (request: Request, env: Env, ctx?: ExecutionContext) =>
    accountsFor(env).withSessionCookies(request, await app.fetch(request, env, ctx)),
} satisfies ExportedHandler<Env>;

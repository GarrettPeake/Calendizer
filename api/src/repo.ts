/**
 * D1 data access + mappers between rows and the shared library types.
 */
import type { GlobalConfig, Instance, Intent, Mode } from '../../src/index';

/**
 * An account's profile: its feed secret. The account itself (name, password or GAuth)
 * is Better Auth's "user" row with the same id (src/accounts). password_hash and
 * password_salt are what accounts were before that; they're always '' now.
 */
export interface UserRow {
  id: string;
  username: string;
  feed_secret: string;
  feed_rotated_at: string | null;
  created_at: string;
}

export interface ModeRecord extends Mode {
  id: string;
}

export function defaultConfig(): GlobalConfig {
  return {
    wakeup: '07:00',
    sleep: '23:00',
    padding: 0,
    grid: 5,
    min_break: 15,
    max_block: 180,
    utcOffsetMinutes: 0,
    fillToMax: true,
    subtasksAsEvents: false,
  };
}

const now = () => new Date().toISOString();

/* ----------------------------- users ----------------------------- */

/**
 * Make the profile and default settings of a signed-in account that has none yet (a
 * new account; the ones from before Better Auth already have theirs).
 * `username` only has to be unique: the account's username, or its id.
 */
export async function ensureProfile(db: D1Database, userId: string, username: string): Promise<void> {
  if (await db.prepare(`SELECT 1 FROM users WHERE id = ?`).bind(userId).first()) return;
  const createdAt = now();
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO users (id, username, password_hash, password_salt, feed_secret, feed_rotated_at, created_at)
         VALUES (?, ?, '', '', ?, ?, ?)`
      )
      .bind(userId, username, crypto.randomUUID(), createdAt, createdAt),
    db.prepare(`INSERT OR IGNORE INTO user_config (user_id, json) VALUES (?, ?)`).bind(userId, JSON.stringify(defaultConfig())),
  ]);
}

export function getUserById(db: D1Database, id: string): Promise<UserRow | null> {
  return db.prepare(`SELECT id, username, feed_secret, feed_rotated_at, created_at FROM users WHERE id = ?`).bind(id).first<UserRow>();
}
export function getUserByFeedSecret(db: D1Database, secret: string): Promise<UserRow | null> {
  return db.prepare(`SELECT id, username, feed_secret, feed_rotated_at, created_at FROM users WHERE feed_secret = ?`).bind(secret).first<UserRow>();
}

export async function rotateFeedSecret(db: D1Database, userId: string): Promise<string> {
  const secret = crypto.randomUUID();
  await db
    .prepare(`UPDATE users SET feed_secret = ?, feed_rotated_at = ? WHERE id = ?`)
    .bind(secret, now(), userId)
    .run();
  return secret;
}

/* ----------------------------- config ----------------------------- */

export async function getConfig(db: D1Database, userId: string): Promise<GlobalConfig> {
  const row = await db.prepare(`SELECT json FROM user_config WHERE user_id = ?`).bind(userId).first<{ json: string }>();
  return row ? (JSON.parse(row.json) as GlobalConfig) : defaultConfig();
}
export async function setConfig(db: D1Database, userId: string, config: GlobalConfig): Promise<void> {
  await db
    .prepare(`INSERT INTO user_config (user_id, json) VALUES (?, ?)
              ON CONFLICT(user_id) DO UPDATE SET json = excluded.json`)
    .bind(userId, JSON.stringify(config))
    .run();
}

/* ----------------------------- intents ----------------------------- */

export async function listIntents(db: D1Database, userId: string): Promise<Intent[]> {
  const res = await db.prepare(`SELECT json FROM intents WHERE user_id = ? ORDER BY created_at`).bind(userId).all<{ json: string }>();
  return (res.results ?? []).map((r) => JSON.parse(r.json) as Intent);
}
export async function getIntent(db: D1Database, userId: string, id: string): Promise<Intent | null> {
  const row = await db.prepare(`SELECT json FROM intents WHERE user_id = ? AND id = ?`).bind(userId, id).first<{ json: string }>();
  return row ? (JSON.parse(row.json) as Intent) : null;
}
export async function createIntent(db: D1Database, userId: string, intent: Intent): Promise<Intent> {
  const id = intent.id ?? crypto.randomUUID();
  const stored: Intent = { ...intent, id };
  const ts = now();
  await db
    .prepare(`INSERT INTO intents (id, user_id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, userId, JSON.stringify(stored), ts, ts)
    .run();
  return stored;
}
export async function updateIntent(db: D1Database, userId: string, id: string, intent: Intent): Promise<Intent | null> {
  const existing = await getIntent(db, userId, id);
  if (!existing) return null;
  const stored: Intent = { ...intent, id };
  await db
    .prepare(`UPDATE intents SET json = ?, updated_at = ? WHERE user_id = ? AND id = ?`)
    .bind(JSON.stringify(stored), now(), userId, id)
    .run();
  return stored;
}
/** Replace a user's whole intent set atomically (the /publish full-state path). */
export async function replaceIntents(db: D1Database, userId: string, intents: Intent[]): Promise<void> {
  const ts = now();
  const stmts = [db.prepare(`DELETE FROM intents WHERE user_id = ?`).bind(userId)];
  for (const it of intents) {
    const id = it.id ?? crypto.randomUUID();
    stmts.push(
      db
        .prepare(`INSERT INTO intents (id, user_id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(id, userId, JSON.stringify({ ...it, id }), ts, ts)
    );
  }
  await db.batch(stmts);
}

/** Replace a user's whole mode set atomically (the /publish full-state path). */
export async function replaceModes(db: D1Database, userId: string, modes: ModeRecord[]): Promise<void> {
  const stmts = [db.prepare(`DELETE FROM modes WHERE user_id = ?`).bind(userId)];
  for (const m of modes) {
    stmts.push(
      db
        .prepare(`INSERT INTO modes (id, user_id, name, start_date, end_date) VALUES (?, ?, ?, ?, ?)`)
        .bind(m.id ?? crypto.randomUUID(), userId, m.name, m.span[0], m.span[1])
    );
  }
  await db.batch(stmts);
}

/** Create-or-update an intent by id (the atomic /publish path). Returns the stored intent. */
export async function upsertIntent(db: D1Database, userId: string, intent: Intent): Promise<Intent> {
  const id = intent.id ?? crypto.randomUUID();
  const stored: Intent = { ...intent, id };
  const ts = now();
  await db
    .prepare(
      `INSERT INTO intents (id, user_id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`
    )
    .bind(id, userId, JSON.stringify(stored), ts, ts)
    .run();
  return stored;
}

export async function deleteIntent(db: D1Database, userId: string, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM intents WHERE user_id = ? AND id = ?`).bind(userId, id).run();
  return (res.meta.changes ?? 0) > 0;
}

/* ----------------------------- modes ----------------------------- */

function rowToMode(r: { id: string; name: string; start_date: string; end_date: string }): ModeRecord {
  return { id: r.id, name: r.name, span: [r.start_date, r.end_date] };
}

export async function listModes(db: D1Database, userId: string): Promise<ModeRecord[]> {
  const res = await db
    .prepare(`SELECT id, name, start_date, end_date FROM modes WHERE user_id = ? ORDER BY start_date`)
    .bind(userId)
    .all<{ id: string; name: string; start_date: string; end_date: string }>();
  return (res.results ?? []).map(rowToMode);
}
export async function createMode(db: D1Database, userId: string, mode: Mode): Promise<ModeRecord> {
  const id = crypto.randomUUID();
  await db
    .prepare(`INSERT INTO modes (id, user_id, name, start_date, end_date) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, userId, mode.name, mode.span[0], mode.span[1])
    .run();
  return { id, name: mode.name, span: mode.span };
}
export async function updateMode(db: D1Database, userId: string, id: string, mode: Mode): Promise<ModeRecord | null> {
  const res = await db
    .prepare(`UPDATE modes SET name = ?, start_date = ?, end_date = ? WHERE user_id = ? AND id = ?`)
    .bind(mode.name, mode.span[0], mode.span[1], userId, id)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return { id, name: mode.name, span: mode.span };
}
/** Create-or-update a mode by id (the atomic /publish path). */
export async function upsertMode(db: D1Database, userId: string, id: string, mode: Mode): Promise<ModeRecord> {
  await db
    .prepare(
      `INSERT INTO modes (id, user_id, name, start_date, end_date) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, start_date = excluded.start_date, end_date = excluded.end_date`
    )
    .bind(id, userId, mode.name, mode.span[0], mode.span[1])
    .run();
  return { id, name: mode.name, span: mode.span };
}

export async function deleteMode(db: D1Database, userId: string, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM modes WHERE user_id = ? AND id = ?`).bind(userId, id).run();
  return (res.meta.changes ?? 0) > 0;
}

/* ----------------------------- solve cache + metrics ----------------------------- */

export interface SolveCacheRow {
  user_id: string;
  instances_json: string;
  conflicts_json: string;
  ics: string;
  horizon_start: string;
  horizon_end: string;
  solve_ms: number;
  instance_count: number;
  computed_at: string;
  stale: number;
}

export function getCache(db: D1Database, userId: string): Promise<SolveCacheRow | null> {
  return db.prepare(`SELECT * FROM solve_cache WHERE user_id = ?`).bind(userId).first<SolveCacheRow>();
}

export async function setCache(db: D1Database, row: SolveCacheRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO solve_cache
         (user_id, instances_json, conflicts_json, ics, horizon_start, horizon_end, solve_ms, instance_count, computed_at, stale)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(user_id) DO UPDATE SET
         instances_json = excluded.instances_json,
         conflicts_json = excluded.conflicts_json,
         ics = excluded.ics,
         horizon_start = excluded.horizon_start,
         horizon_end = excluded.horizon_end,
         solve_ms = excluded.solve_ms,
         instance_count = excluded.instance_count,
         computed_at = excluded.computed_at,
         stale = 0`
    )
    .bind(
      row.user_id,
      row.instances_json,
      row.conflicts_json,
      row.ics,
      row.horizon_start,
      row.horizon_end,
      row.solve_ms,
      row.instance_count,
      row.computed_at
    )
    .run();
}

/** Mark the cached solve dirty — called after any input change. */
export async function invalidateCache(db: D1Database, userId: string): Promise<void> {
  await db.prepare(`UPDATE solve_cache SET stale = 1 WHERE user_id = ?`).bind(userId).run();
}

/* ----------------------------- frozen (immutable) past ----------------------------- */

interface FrozenRow {
  uid: string;
  intent_id: string;
  subject: string;
  date: string;
  start: string;
  end: string;
  duration_min: number;
  children_json: string | null;
  placed_during_sleep: number;
}

function rowToInstance(r: FrozenRow): Instance {
  const inst: Instance = {
    uid: r.uid,
    intentId: r.intent_id,
    subject: r.subject,
    date: r.date,
    start: r.start,
    end: r.end,
    durationMin: r.duration_min,
  };
  if (r.children_json) inst.children = JSON.parse(r.children_json);
  if (r.placed_during_sleep) inst.placedDuringSleep = true;
  return inst;
}

/** Frozen occurrences on or after `sinceDate` (retention window), oldest first. */
export async function listFrozen(db: D1Database, userId: string, sinceDate: string): Promise<Instance[]> {
  const res = await db
    .prepare(
      `SELECT uid, intent_id, subject, date, start, end, duration_min, children_json, placed_during_sleep
         FROM frozen_instances WHERE user_id = ? AND date >= ? ORDER BY start`
    )
    .bind(userId, sinceDate)
    .all<FrozenRow>();
  return (res.results ?? []).map(rowToInstance);
}

/** Persist elapsed occurrences immutably. INSERT OR IGNORE: a uid is frozen once. */
export async function freezeInstances(db: D1Database, userId: string, instances: Instance[]): Promise<void> {
  if (instances.length === 0) return;
  const ts = now();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO frozen_instances
       (user_id, uid, intent_id, subject, date, start, end, duration_min, children_json, placed_during_sleep, frozen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const batch = instances.map((i) =>
    stmt.bind(
      userId,
      i.uid,
      i.intentId,
      i.subject,
      i.date,
      i.start,
      i.end,
      i.durationMin,
      i.children ? JSON.stringify(i.children) : null,
      i.placedDuringSleep ? 1 : 0,
      ts
    )
  );
  await db.batch(batch);
}

/** Drop frozen rows older than the retention window. */
export async function pruneFrozen(db: D1Database, userId: string, beforeDate: string): Promise<void> {
  await db.prepare(`DELETE FROM frozen_instances WHERE user_id = ? AND date < ?`).bind(userId, beforeDate).run();
}

export async function recordMetric(
  db: D1Database,
  userId: string,
  solveMs: number,
  instanceCount: number,
  intentCount: number
): Promise<void> {
  await db
    .prepare(`INSERT INTO solve_metrics (user_id, solve_ms, instance_count, intent_count, computed_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(userId, solveMs, instanceCount, intentCount, now())
    .run();
}

export interface MetricRow {
  solve_ms: number;
  instance_count: number;
  intent_count: number;
  computed_at: string;
}
export async function listMetrics(db: D1Database, userId: string, limit = 50): Promise<MetricRow[]> {
  const res = await db
    .prepare(`SELECT solve_ms, instance_count, intent_count, computed_at FROM solve_metrics WHERE user_id = ? ORDER BY id DESC LIMIT ?`)
    .bind(userId, limit)
    .all<MetricRow>();
  return res.results ?? [];
}

/* ----------------------------- bug reports ----------------------------- */

export interface BugReportInput {
  description: string;
  clientDatetime?: string;
  timezone?: string;
  config: unknown;
  weekStart?: string;
  weekEnd?: string;
  schedule: unknown;
}

export async function createBugReport(
  db: D1Database,
  userId: string,
  username: string,
  r: BugReportInput
): Promise<{ id: string; createdAt: string }> {
  const id = crypto.randomUUID();
  const createdAt = now();
  await db
    .prepare(
      `INSERT INTO bug_reports
         (id, user_id, username, description, client_datetime, timezone, config_json, week_start, week_end, schedule_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      userId,
      username,
      r.description,
      r.clientDatetime ?? null,
      r.timezone ?? null,
      JSON.stringify(r.config ?? null),
      r.weekStart ?? null,
      r.weekEnd ?? null,
      JSON.stringify(r.schedule ?? null),
      createdAt
    )
    .run();
  return { id, createdAt };
}

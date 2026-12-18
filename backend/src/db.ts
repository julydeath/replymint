import postgres from "postgres";

/**
 * Thin data layer over Supabase Postgres (schema in schema.sql). Plain SQL via postgres.js —
 * three tables don't need an ORM.
 *
 * `prepare: false` is required: we connect through Supabase's transaction pooler (pgbouncer),
 * which doesn't support prepared statements.
 */
let client: postgres.Sql | undefined;

function sql(): postgres.Sql {
  if (!client) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    client = postgres(url, { prepare: false, max: 5 });
  }
  return client;
}

export interface User {
  id: string;
  email: string;
  name: string | null;
  plan: "free" | "pro";
  /** Platform of the token behind this request ('android' | 'macos' | 'windows' | 'desktop');
   *  only set by userForTokenHash — absent right after sign-up, null on pre-A3 tokens. */
  platform?: string | null;
  /** Personalization (P1): what the user does and how they write. Loaded on every
   *  authenticated request so /v1/reply can draft in their voice with no extra query. */
  role?: string | null;
  styleMemo?: string | null;
}

/**
 * Personalization columns, applied lazily exactly once per process (same pattern as
 * insertBetaRequest): a deploy never has to coordinate with a manual Supabase migration.
 * Failure resets the memo so the next request retries instead of wedging forever.
 */
let profileColumnsReady: Promise<void> | undefined;
function ensureProfileColumns(): Promise<void> {
  return (profileColumnsReady ??= (async () => {
    const s = sql();
    await s`alter table users add column if not exists role text`;
    await s`alter table users add column if not exists style_memo text`;
    await s`alter table users add column if not exists style_samples jsonb`;
    await s`alter table users add column if not exists profile_updated_at timestamptz`;
  })().catch((e) => {
    profileColumnsReady = undefined;
    throw e;
  }));
}

export async function upsertUserByGoogle(
  googleSub: string,
  email: string,
  name: string | null
): Promise<User> {
  await ensureProfileColumns();
  const rows = await sql()<User[]>`
    insert into users (google_sub, email, name)
    values (${googleSub}, ${email}, ${name})
    on conflict (google_sub) do update set email = excluded.email, name = excluded.name
    returning id, email, name, plan, role, style_memo as "styleMemo"
  `;
  const user = rows[0];
  if (!user) throw new Error("user upsert returned no row");
  return user;
}

export async function insertToken(
  tokenHash: string,
  userId: string,
  platform?: string,
  deviceName?: string
): Promise<void> {
  await sql()`
    insert into tokens (token_hash, user_id, platform, device_name)
    values (${tokenHash}, ${userId}, ${platform ?? null}, ${deviceName ?? null})
  `;
}

/** Look up the user for a token hash; touches last_used_at as a side effect. */
export async function userForTokenHash(tokenHash: string): Promise<User | null> {
  await ensureProfileColumns();
  const rows = await sql()<User[]>`
    update tokens set last_used_at = now()
    from users
    where tokens.token_hash = ${tokenHash} and users.id = tokens.user_id
    returning users.id, users.email, users.name, users.plan, tokens.platform,
              users.role, users.style_memo as "styleMemo"
  `;
  return rows[0] ?? null;
}

/** The full profile for the Settings UI: role, memo, and the samples behind it. */
export async function getProfile(
  userId: string
): Promise<{ role: string | null; styleMemo: string | null; samples: string[] }> {
  await ensureProfileColumns();
  const rows = await sql()<
    { role: string | null; styleMemo: string | null; samples: string[] | string | null }[]
  >`
    select role, style_memo as "styleMemo", style_samples as "samples"
    from users where id = ${userId}
  `;
  const row = rows[0];
  // Through pgbouncer's simple protocol, jsonb can come back as its text form.
  let samples = row?.samples ?? [];
  if (typeof samples === "string") {
    try {
      samples = JSON.parse(samples) as string[];
    } catch {
      samples = [];
    }
  }
  if (!Array.isArray(samples)) samples = [];
  return {
    role: row?.role ?? null,
    styleMemo: row?.styleMemo ?? null,
    samples,
  };
}

/** Partial profile update — only the fields that were sent change. */
export async function saveProfile(
  userId: string,
  p: { role?: string; samples?: string[]; memo?: string }
): Promise<void> {
  await ensureProfileColumns();
  const s = sql();
  if (p.role !== undefined) {
    await s`update users set role = ${p.role}, profile_updated_at = now() where id = ${userId}`;
  }
  if (p.samples !== undefined) {
    await s`
      update users set style_samples = ${JSON.stringify(p.samples)}::jsonb,
                       profile_updated_at = now()
      where id = ${userId}
    `;
  }
  if (p.memo !== undefined) {
    await s`update users set style_memo = ${p.memo}, profile_updated_at = now() where id = ${userId}`;
  }
}

export async function deleteToken(tokenHash: string): Promise<void> {
  await sql()`delete from tokens where token_hash = ${tokenHash}`;
}

export async function todayUsage(userId: string): Promise<number> {
  const rows = await sql()<{ count: number }[]>`
    select count from usage_daily
    where user_id = ${userId} and day = (now() at time zone 'utc')::date
  `;
  return rows[0]?.count ?? 0;
}

/** Today's cloud-STT usage for this user: audio seconds proxied and sessions started (0/0 if no row). */
export async function todaySttUsage(
  userId: string
): Promise<{ seconds: number; sessions: number }> {
  const rows = await sql()<{ stt_seconds: number; stt_sessions: number }[]>`
    select stt_seconds, stt_sessions from usage_daily
    where user_id = ${userId} and day = (now() at time zone 'utc')::date
  `;
  return { seconds: rows[0]?.stt_seconds ?? 0, sessions: rows[0]?.stt_sessions ?? 0 };
}

/** Connectivity probe for /health/db — returns the error message on failure, never throws. */
export async function pingDb(): Promise<{ ok: boolean; error?: string }> {
  try {
    await sql()`select 1`;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Adds cloud-STT audio seconds to today's usage row (duration only — content is never stored). */
export async function bumpSttSeconds(userId: string, seconds: number): Promise<void> {
  if (seconds <= 0) return;
  await sql()`
    insert into usage_daily (user_id, day, count, stt_seconds)
    values (${userId}, (now() at time zone 'utc')::date, 0, ${seconds})
    on conflict (user_id, day) do update set stt_seconds = usage_daily.stt_seconds + ${seconds}
  `;
}

/** Counts a cloud-STT session against today's usage row (sessions only — content is never stored). */
export async function bumpSttSessions(userId: string): Promise<void> {
  await sql()`
    insert into usage_daily (user_id, day, count, stt_sessions)
    values (${userId}, (now() at time zone 'utc')::date, 0, 1)
    on conflict (user_id, day) do update set stt_sessions = usage_daily.stt_sessions + 1
  `;
}

export async function bumpUsage(userId: string): Promise<number> {
  const rows = await sql()<{ count: number }[]>`
    insert into usage_daily (user_id, day, count)
    values (${userId}, (now() at time zone 'utc')::date, 1)
    on conflict (user_id, day) do update set count = usage_daily.count + 1
    returning count
  `;
  return rows[0]?.count ?? 0;
}

/**
 * Usage events (P2 learning loop + founder dashboard). PRIVACY: an event is
 * labels and lengths only — mode, app name, outcome, character count — never
 * message content, transcripts, or screen text. Table created lazily like the
 * other additive migrations.
 */
export interface UsageEvent {
  platform?: string | null;
  mode?: string | null;
  appName?: string | null;
  outcome?: string | null;
  hadContext?: boolean | null;
  draftChars?: number | null;
  latencyMs?: number | null;
}

let eventsReady: Promise<void> | undefined;
function ensureEventsTable(): Promise<void> {
  return (eventsReady ??= (async () => {
    await sql()`
      create table if not exists events (
        id         bigint generated always as identity primary key,
        user_id    uuid not null references users(id) on delete cascade,
        created_at timestamptz not null default now(),
        platform   text,
        mode       text,
        app_name   text,
        outcome    text,
        had_context boolean,
        draft_chars int,
        latency_ms  int
      )
    `;
    await sql()`create index if not exists events_user_time on events (user_id, created_at)`;
    await sql()`create index if not exists events_time on events (created_at)`;
  })().catch((e) => {
    eventsReady = undefined;
    throw e;
  }));
}

export async function insertEvent(userId: string, e: UsageEvent): Promise<void> {
  await ensureEventsTable();
  await sql()`
    insert into events (user_id, platform, mode, app_name, outcome, had_context, draft_chars, latency_ms)
    values (${userId}, ${e.platform ?? null}, ${e.mode ?? null}, ${e.appName ?? null},
            ${e.outcome ?? null}, ${e.hadContext ?? null}, ${e.draftChars ?? null}, ${e.latencyMs ?? null})
  `;
}

/* ---- Admin dashboard (P2): aggregates only, keyed by ADMIN_KEY in server.ts ---- */

export async function adminDaily(days: number): Promise<
  { day: string; activeUsers: number; drafts: number; sttSessions: number }[]
> {
  const rows = await sql()<
    { day: string; activeUsers: number; drafts: number; sttSessions: number }[]
  >`
    select to_char(day, 'YYYY-MM-DD') as "day",
           count(*) filter (where count > 0 or stt_sessions > 0)::int as "activeUsers",
           coalesce(sum(count), 0)::int as "drafts",
           coalesce(sum(stt_sessions), 0)::int as "sttSessions"
    from usage_daily
    where day > (now() at time zone 'utc')::date - ${days}::int
    group by day order by day
  `;
  return rows;
}

export async function adminBreakdowns(days: number): Promise<{
  outcomes: { key: string; count: number }[];
  modes: { key: string; count: number }[];
  apps: { key: string; count: number }[];
  avgLatencyMs: number | null;
}> {
  await ensureEventsTable();
  const since = sql()`created_at > now() - make_interval(days => ${days}::int)`;
  const outcomes = await sql()<{ key: string; count: number }[]>`
    select coalesce(outcome, 'unknown') as "key", count(*)::int as "count"
    from events where ${since} group by 1 order by 2 desc
  `;
  const modes = await sql()<{ key: string; count: number }[]>`
    select coalesce(mode, 'unknown') as "key", count(*)::int as "count"
    from events where ${since} group by 1 order by 2 desc
  `;
  const apps = await sql()<{ key: string; count: number }[]>`
    select coalesce(nullif(app_name, ''), 'unknown') as "key", count(*)::int as "count"
    from events where ${since} group by 1 order by 2 desc limit 10
  `;
  const latency = await sql()<{ avg: number | null }[]>`
    select avg(latency_ms)::int as "avg" from events
    where ${since} and latency_ms is not null and outcome like 'inserted%'
  `;
  return { outcomes, modes, apps, avgLatencyMs: latency[0]?.avg ?? null };
}

export async function adminUsers(): Promise<
  {
    email: string;
    role: string | null;
    plan: string;
    hasStyle: boolean;
    today: number;
    week: number;
    lastSeen: string | null;
  }[]
> {
  await ensureProfileColumns();
  await ensureEventsTable();
  return sql()<
    {
      email: string;
      role: string | null;
      plan: string;
      hasStyle: boolean;
      today: number;
      week: number;
      lastSeen: string | null;
    }[]
  >`
    select u.email,
           u.role,
           u.plan,
           (coalesce(u.style_memo, '') <> '') as "hasStyle",
           coalesce((select count from usage_daily d
                     where d.user_id = u.id and d.day = (now() at time zone 'utc')::date), 0)::int as "today",
           coalesce((select sum(count) from usage_daily d
                     where d.user_id = u.id and d.day > (now() at time zone 'utc')::date - 7), 0)::int as "week",
           to_char(greatest(
             (select max(e.created_at) from events e where e.user_id = u.id),
             (select max(t.last_used_at) from tokens t where t.user_id = u.id)
           ), 'YYYY-MM-DD HH24:MI') as "lastSeen"
    from users u
    order by "week" desc, u.email
    limit 200
  `;
}

/**
 * Website beta signups (email only, no account). The table is created lazily so a deploy
 * never has to coordinate with a manual schema migration; schema.sql documents it too.
 */
export async function insertBetaRequest(email: string, platform: string): Promise<void> {
  await sql()`
    create table if not exists beta_requests (
      email      text not null,
      platform   text not null,
      created_at timestamptz not null default now(),
      primary key (email, platform)
    )
  `;
  await sql()`
    insert into beta_requests (email, platform)
    values (${email}, ${platform})
    on conflict (email, platform) do nothing
  `;
}

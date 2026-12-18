-- ReplyMint schema. Run once in the Supabase SQL editor (idempotent).

create table if not exists users (
  id         uuid primary key default gen_random_uuid(),
  google_sub text unique not null,
  email      text not null,
  name       text,
  created_at timestamptz not null default now()
);

create table if not exists tokens (
  token_hash   text primary key,              -- sha256 hex of the opaque rt_ token
  user_id      uuid not null references users(id) on delete cascade,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);

create table if not exists usage_daily (
  user_id uuid not null references users(id) on delete cascade,
  day     date not null default (now() at time zone 'utc')::date,
  count   int  not null default 0,
  primary key (user_id, day)
);

-- Desktop sign-in (A3): which client minted a token, for future per-device management.
alter table tokens add column if not exists platform text;      -- 'android' | 'macos' | 'windows'
alter table tokens add column if not exists device_name text;

-- V3 cloud STT metering: seconds of audio proxied per day (content is never stored).
alter table usage_daily add column if not exists stt_seconds int not null default 0;

-- Beta free tier: cloud dictation sessions started per day (desktop free users get a daily allowance).
alter table usage_daily add column if not exists stt_sessions int not null default 0;

-- Plan: 'pro' means unlimited drafts and unlimited cloud-STT sessions (beta gives free
-- desktop users FREE_STT_DAILY_LIMIT sessions/day). Orthogonal to mode
-- (personal/professional). Until billing (B4) lands this is flipped by hand;
-- FREE_LIMIT_EXEMPT_EMAILS accounts are treated as pro at runtime.
alter table users add column if not exists plan text not null default 'free'
  check (plan in ('free', 'pro'));

-- Personalization (P1): who the user is and how they write. The backend also
-- applies these lazily (db.ts ensureProfileColumns) so deploys never wait on a
-- manual migration; listed here for reference.
alter table users add column if not exists role text;                -- 'recruiter'|'sales'|'founder'|'support'|'other'
alter table users add column if not exists style_memo text;          -- distilled writing-style memo, injected into prompts
alter table users add column if not exists style_samples jsonb;      -- the 1-3 sent emails the memo was distilled from
alter table users add column if not exists profile_updated_at timestamptz;

-- Usage events (P2): labels/lengths only, never content (created lazily too).
create table if not exists events (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  platform    text,        -- windows | macos | android
  mode        text,        -- dictation | dictation+polish | assistant
  app_name    text,        -- focused app at insertion (no content)
  outcome     text,        -- inserted_ax | inserted_paste | insert_failed | empty | draft_failed
  had_context boolean,     -- was screen context readable
  draft_chars int,         -- length of inserted text (count only)
  latency_ms  int          -- transcript-done -> inserted
);
create index if not exists events_user_time on events (user_id, created_at);
create index if not exists events_time on events (created_at);

-- Website beta signups (created lazily by the backend as well; listed here for reference).
create table if not exists beta_requests (
  email      text not null,
  platform   text not null,               -- 'android' | 'windows'
  created_at timestamptz not null default now(),
  primary key (email, platform)
);

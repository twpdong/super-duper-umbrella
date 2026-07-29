-- ─────────────────────────────────────────────────────────────────────────────
-- Climate & Geo-Risk Monitor — Database schema (Supabase / Postgres)
-- ใช้ในเฟส 2: เก็บข้อมูล time-series + ผูกความเสี่ยงกับโปรเจกต์ของผู้ใช้
-- รันด้วย Supabase MCP (apply_migration) หรือ psql
-- ─────────────────────────────────────────────────────────────────────────────

-- ดัชนีอนุกรมเวลา (ONI, SST anomaly, heat index, water level ฯลฯ)
create table if not exists indicators (
  id          bigserial primary key,
  indicator   text not null,           -- เช่น 'oni', 'sst_anom', 'reservoir_pct'
  region      text,                    -- เช่น 'nino3.4', 'thailand', 'chao_phraya'
  value       double precision not null,
  unit        text,
  observed_at timestamptz not null,
  source      text not null,
  created_at  timestamptz not null default now()
);
create index if not exists idx_indicators_lookup on indicators (indicator, region, observed_at desc);

-- เหตุการณ์ (แผ่นดินไหว พายุ คลื่นความร้อน)
create table if not exists events (
  id          text primary key,        -- เช่น USGS id
  category    text not null,           -- 'earthquake' | 'cyclone' | 'heatwave' | 'flood' | 'drought'
  magnitude   double precision,
  place       text,
  lat         double precision,
  lon         double precision,
  occurred_at timestamptz not null,
  source      text not null,
  url         text,
  raw         jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists idx_events_time on events (category, occurred_at desc);

-- พยากรณ์ที่ดึงจากสถาบัน
create table if not exists forecasts (
  id          bigserial primary key,
  topic       text not null,           -- 'enso' | 'typhoon_season' | 'seasonal_rain'
  horizon     text,                    -- เช่น 'SON 2026'
  summary     text,
  probability double precision,
  source      text not null,
  issued_at   timestamptz not null,
  raw         jsonb,
  created_at  timestamptz not null default now()
);

-- โปรเจกต์ของผู้ใช้ + พิกัด + ภาคส่วน (ใช้คิดความเสี่ยงเฉพาะตัว)
create table if not exists projects (
  id          bigserial primary key,
  name        text not null,
  sectors     text[] not null,         -- {'agri','finance','logistics','realestate','energy','health'}
  lat         double precision,
  lon         double precision,
  region      text,
  notes       text,
  created_at  timestamptz not null default now()
);

-- จุดเฝ้าระวังหลายจุด (multi-point) ผูกกับโปรเจกต์ — DESIGN.md §4
create table if not exists watch_points (
  id          bigserial primary key,
  project_id  bigint references projects(id) on delete cascade,
  name        text not null,
  lat         double precision not null,
  lon         double precision not null,
  radius_km   double precision default 25,
  scope       text not null default 'thailand', -- 'thailand'|'sea'|'global'
  sectors     text[] not null,
  note        text,
  created_at  timestamptz not null default now()
);
create index if not exists idx_watch_points_project on watch_points (project_id);

-- คะแนนความเสี่ยงที่คำนวณรายโปรเจกต์/ช่วงเวลา
create table if not exists risk_scores (
  id          bigserial primary key,
  project_id  bigint references projects(id) on delete cascade,
  sector      text not null,
  period      text not null,           -- เช่น '2026-Q4'
  level       text not null,           -- 'low'|'moderate'|'high'|'severe'
  score       double precision,
  rationale   text,
  computed_at timestamptz not null default now()
);

-- log ดิบของทุกการดึงข้อมูล (ตรวจสอบย้อนหลัง/debug) — DESIGN.md §6.3
create table if not exists sources_audit (
  id          bigserial primary key,
  source      text not null,
  url         text,
  status      text,                    -- 'ok'|'error'|'fallback'
  payload     jsonb,
  fetched_at  timestamptz not null default now()
);
create index if not exists idx_sources_audit_time on sources_audit (source, fetched_at desc);

-- log การแจ้งเตือน
create table if not exists alerts (
  id          bigserial primary key,
  level       text not null,
  title       text not null,
  body        text,
  channel     text,                    -- 'email'|'line'|'app'
  sent_at     timestamptz,
  created_at  timestamptz not null default now()
);

-- ─────────────────────────────────────────────────────────────────────────────
-- TTS automation (ElevenLabs) — ตารางสำหรับลูป check → revise → execute
-- ─────────────────────────────────────────────────────────────────────────────

-- ผลการเรนเดอร์เสียงแต่ละชิ้น — ตารางนี้คือ "ตัวกันจ่ายซ้ำ"
-- render_key = hash(ข้อความหลัง normalize + profile_hash + voice_id + model_id)
create table if not exists tts_renders (
  render_key      text primary key,
  source          text not null,           -- 'seedlings'
  item_id         text not null,           -- id ของบทเรียนในระบบต้นทาง
  title           text,
  profile_hash    text not null,           -- ลายเซ็นชุดคำสั่งที่ใช้เรนเดอร์
  profile_version text,
  model_id        text,
  voice_id        text,
  chars           integer not null default 0,
  segments        integer not null default 0,
  credits         integer not null default 0,
  audio_url       text,
  status          text not null default 'ok',   -- 'ok' | 'error'
  error           text,
  duration_ms     integer,
  created_at      timestamptz not null default now()
);
create index if not exists idx_tts_renders_item on tts_renders (source, item_id, created_at desc);
create index if not exists idx_tts_renders_profile on tts_renders (profile_hash);

-- log รอบการทำงาน (1 แถว = 1 cron tick) — ใช้เป็น watermark ของรอบถัดไปด้วย
create table if not exists tts_runs (
  id                bigserial primary key,
  run_id            text not null,
  source            text not null,
  started_at        timestamptz not null,
  finished_at       timestamptz,
  profile_hash      text not null,
  profile_version   text,
  code_revision     text,
  full_scan         boolean not null default false,
  dry_run           boolean not null default false,
  fetched           integer not null default 0,
  rendered          integer not null default 0,
  skipped_unchanged integer not null default 0,
  skipped_blocked   integer not null default 0,
  skipped_budget    integer not null default 0,
  credits_spent     integer not null default 0,
  quota_used        integer,
  quota_limit       integer,
  errors            jsonb,
  created_at        timestamptz not null default now()
);
create index if not exists idx_tts_runs_time on tts_runs (started_at desc);

-- (ทางเลือก) เนื้อหาต้นทางแบบเก็บใน Supabase — ใช้เมื่อ SEEDLINGS_MODE=supabase
create table if not exists seedlings_lessons (
  id         text primary key,
  title      text not null,
  content    text not null,
  lang       text default 'auto',      -- 'th' | 'en' | 'auto'
  priority   integer default 50,       -- 0–100 สูง = ทำก่อนเมื่องบจำกัด
  url        text,
  voice_id   text,
  updated_at timestamptz not null default now()
);
create index if not exists idx_seedlings_updated on seedlings_lessons (updated_at desc);

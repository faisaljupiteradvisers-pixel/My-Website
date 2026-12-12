-- ============================================================================
-- FollowFK Cloud — 004: each user brings their own Gemini key + chooses model
-- ============================================================================
alter table public.user_settings
  add column if not exists gemini_model text not null default 'gemini-3.5-flash';

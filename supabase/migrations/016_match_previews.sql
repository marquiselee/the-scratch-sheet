-- The Scratch Sheet — migration 016: Claude-written previews for upcoming matches.
-- Run once in Supabase → SQL Editor → New query → Run (after 015). Changes no existing data; safe to re-run.
--
-- One preview per upcoming match, shown on its match card. It's written the first time the card is shown,
-- and again only after another match in the season is locked (as_of = that lock) or the opponent changes.
-- Team members can read them; only the match-report Edge Function writes them.

create table if not exists public.match_previews (
  match_id   text primary key references public.matches (id) on delete cascade,
  team_id    uuid not null references public.teams (id) on delete cascade,
  as_of      bigint not null default 0,       -- lockedAt of the season's latest locked match when written (0 = none yet)
  data       jsonb not null default '{}',     -- { headline, summary, voice, opponent }
  model      text,
  gen_count  int not null default 0,          -- writes for this as_of (rewrites are capped for team admins)
  updated_at timestamptz not null default now()
);
create index if not exists match_previews_team on public.match_previews (team_id);

alter table public.match_previews enable row level security;
drop policy if exists match_previews_read on public.match_previews;
create policy match_previews_read on public.match_previews for select using (public.can_access_team(team_id));

revoke all on public.match_previews from anon, authenticated;
grant select on public.match_previews to authenticated;

alter table public.match_previews replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.match_previews;
exception when duplicate_object then null; when undefined_object then null; end $$;

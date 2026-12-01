-- The Scratch Sheet — migration 018: LeagueApps per season, divisions, standings.
-- Run once in Supabase → SQL Editor → New query → Run (after 017). Changes no match data; safe to re-run.
--
-- • Seasons are independent: each season has its own LeagueApps link, and each team its LeagueApps id and
--   division for that season. The link you saved on the league moves to the league's current season.
-- • season_standings(season) gives every team in the league the season's results (scores only, no lineups),
--   so the app can show standings to everyone.
-- • A league admin can set divisions, and settle a result two teams entered differently.
-- • standings_summaries holds the per-team Claude standings summary.

-- ---------- per-season LeagueApps link ----------
alter table public.league_seasons add column if not exists la_url text not null default '' check (char_length(la_url) <= 300);
alter table public.league_seasons add column if not exists la_site text check (la_site ~ '^[a-z0-9-]{1,63}$');
alter table public.league_seasons add column if not exists la_program text check (la_program ~ '^[0-9]{1,12}$');
alter table public.league_seasons add column if not exists la_auto boolean not null default true;
alter table public.league_seasons add column if not exists la_last_sync timestamptz;
alter table public.league_seasons add column if not exists la_last_error text;
alter table public.league_seasons add column if not exists la_auto_note text;

alter table public.season_teams add column if not exists la_team_id text check (la_team_id ~ '^[0-9]{1,15}$');
alter table public.season_teams add column if not exists division text not null default '' check (char_length(division) <= 40);
create unique index if not exists season_teams_la on public.season_teams (season_id, la_team_id) where la_team_id is not null;

-- move a league-level link (migration 017) onto the league's current season, with its teams' LeagueApps ids
update public.league_seasons s set la_url = l.la_url, la_site = l.la_site, la_program = l.la_program, la_auto = l.la_auto,
  la_last_sync = l.la_last_sync, la_last_error = l.la_last_error
  from public.leagues l where l.current_season_id = s.id and l.la_program is not null and s.la_program is null;
update public.season_teams st set la_team_id = t.la_team_id
  from public.teams t join public.leagues l on l.id = t.league_id
  where st.team_id = t.id and st.season_id = l.current_season_id and t.la_team_id is not null and st.la_team_id is null;
update public.leagues set la_url = '', la_site = null, la_program = null where la_program is not null;

create or replace function public.set_season_leagueapps(p_season text, p_url text, p_auto boolean default true) returns jsonb
language plpgsql security definer set search_path = public as $$
declare lg uuid := public.season_league(p_season); u text := trim(coalesce(p_url, '')); m text[]; site text; prog text;
begin
  if lg is null or not public.is_league_admin(lg) then raise exception 'Only a site admin or this league''s admin can change its LeagueApps link.'; end if;
  if u = '' then
    update league_seasons set la_url = '', la_site = null, la_program = null, la_last_error = null, la_auto_note = null where id = p_season;
    return jsonb_build_object('site', null, 'program', null);
  end if;
  m := regexp_match(u, '(?:https?://)?([A-Za-z0-9-]+)\.leagueapps\.com/(?:app/)?(?:leagues|programs|events|tournaments|camps|clubteams)/([0-9]{1,12})', 'i');
  if m is not null then site := lower(m[1]); prog := m[2];
  elsif u ~ '^[0-9]{1,12}$' then
    site := (select la_site from league_seasons where league_id = lg and la_site is not null order by (id = p_season) desc, created_at desc limit 1);
    if site is null then raise exception 'Paste the full LeagueApps link the first time (it tells the app which LeagueApps site to read).'; end if;
    prog := u;
  else raise exception 'That doesn''t look like a LeagueApps season link, like outloudphilly.leagueapps.com/leagues/5108707/schedule'; end if;
  update league_seasons set la_url = left(u, 300), la_site = site, la_program = prog, la_auto = coalesce(p_auto, true), la_last_error = null, la_auto_note = null where id = p_season;
  return jsonb_build_object('site', site, 'program', prog);
end $$;

-- ---------- divisions ----------
create or replace function public.set_team_division(p_season text, p_team uuid, p_division text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_league_admin(public.season_league(p_season)) then raise exception 'Only a site admin or this league''s admin can set divisions.'; end if;
  update season_teams set division = left(trim(coalesce(p_division, '')), 40) where season_id = p_season and team_id = p_team;
  if not found then raise exception 'That team isn''t in this season.'; end if;
end $$;

-- ---------- standings: the season's results for everyone in the league (scores only) ----------
create or replace function public.season_standings(p_season text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare lg uuid := public.season_league(p_season);
begin
  if lg is null then raise exception 'Season not found.'; end if;
  if not (public.is_league_admin(lg) or exists (select 1 from teams t where t.league_id = lg and public.can_access_team(t.id))) then
    raise exception 'Sign in to a team in this league to see its standings.';
  end if;
  return jsonb_build_object(
    'season', p_season,
    'teams', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'division', st.division, 'la', st.la_team_id) order by t.name)
                       from season_teams st join teams t on t.id = st.team_id where st.season_id = p_season), '[]'),
    'matches', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'team', m.team_id, 'date', m.data ->> 'date', 'time', m.data ->> 'time', 'opponent', m.data ->> 'opponent',
        'la_game', m.data -> 'la' ->> 'game', 'la_opp', m.data -> 'la' ->> 'opp', 'playoff', coalesce((m.data ->> 'playoff')::boolean, false),
        'locked', coalesce((m.data ->> 'locked')::boolean, false), 'cancelled', coalesce((m.data ->> 'cancelled')::boolean, false),
        'forfeit', nullif(m.data ->> 'forfeit', ''), 'official', m.data -> 'official',
        'w', (select count(*) from jsonb_array_elements(coalesce(m.data -> 'games', '[]')) g where g ->> 'result' = 'W'),
        'l', (select count(*) from jsonb_array_elements(coalesce(m.data -> 'games', '[]')) g where g ->> 'result' in ('L', 'FF')),
        'done', (select count(*) from jsonb_array_elements(coalesce(m.data -> 'games', '[]')) g where coalesce(g ->> 'result', '') <> '')))
      from matches m join season_teams st on st.team_id = m.team_id and st.season_id = p_season
      where m.data ->> 'seasonId' = p_season), '[]'));
end $$;

-- a league admin settles a result two teams entered differently: the chosen score becomes the official
-- score on both teams' matches (an undoable change, like a flag update)
create or replace function public.settle_result(p_match text, p_other text, p_w int, p_l int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d jsonb; lg uuid; ch jsonb := '[]'; bid uuid; id text; w int; l int; before jsonb;
begin
  select t.league_id into lg from matches m join teams t on t.id = m.team_id where m.id = p_match;
  if lg is null or not public.is_league_admin(lg) then raise exception 'Only a site admin or this league''s admin can settle results.'; end if;
  if p_w < 0 or p_l < 0 or p_w > 9 or p_l > 9 then raise exception 'That score doesn''t look right.'; end if;
  perform set_config('scratch.import', 'on', true);
  foreach id in array array[p_match, p_other] loop
    if id is null then continue; end if;
    select data into d from matches m join teams t on t.id = m.team_id where m.id = id and t.league_id = lg for update of m;
    if d is null then continue; end if;
    if id = p_match then w := p_w; l := p_l; else w := p_l; l := p_w; end if;
    before := jsonb_build_object('official', coalesce(d -> 'official', 'null'::jsonb));
    d := d || jsonb_build_object('official', jsonb_build_object('w', w, 'l', l, 'src', 'admin', 'override', true));
    update matches set data = d, updated_at = now() where matches.id = id;
    ch := ch || jsonb_build_object('t', 'fill', 'id', id, 'before', before, 'h', md5(d::text));
  end loop;
  insert into import_batches (league_id, season_id, source, created_by, summary, changes)
    values (lg, d ->> 'seasonId', 'settle', auth.uid(), jsonb_build_object('score', p_w || '–' || p_l), ch) returning import_batches.id into bid;
  return jsonb_build_object('batch', bid);
end $$;

-- ---------- per-team Claude standings summary ----------
create table if not exists public.standings_summaries (
  team_id    uuid not null references public.teams (id) on delete cascade,
  season_id  text not null references public.league_seasons (id) on delete cascade,
  round_key  text not null,                  -- the completed round it covers
  data       jsonb not null default '{}',    -- { headline, summary, voice, rank, division }
  model      text,
  gen_count  int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (team_id, season_id)
);
alter table public.standings_summaries enable row level security;
drop policy if exists standings_summaries_read on public.standings_summaries;
create policy standings_summaries_read on public.standings_summaries for select
  using (public.can_access_team(team_id) or public.is_league_admin(public.team_league(team_id)));
revoke all on public.standings_summaries from anon, authenticated;
grant select on public.standings_summaries to authenticated;
alter table public.standings_summaries replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.standings_summaries;
exception when duplicate_object then null; when undefined_object then null; end $$;

-- ---------- LeagueApps import, per season (replaces migration 017's versions) ----------
create or replace function public.la_apply(p_league uuid, p_season text, p_source text, p_user uuid,
  p_teams jsonb, p_creates jsonb, p_fills jsonb, p_flags jsonb, p_summary jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  t jsonb; c jsonb; f jsonb; fl jsonb; k text; v jsonb; tid uuid; ids jsonb := '{}'; d jsonb; before jsonb; bid uuid;
  ch jsonb := '[]'; n_teams int := 0; n_linked int := 0; n_created int := 0; n_filled int := 0; n_flags int := 0; n_skipped int := 0;
  safe_locked text[] := array['la', 'laNote'];
begin
  if public.season_league(p_season) is distinct from p_league then raise exception 'That season belongs to a different league.'; end if;
  perform set_config('scratch.import', 'on', true);
  insert into import_batches (league_id, season_id, source, created_by, summary) values (p_league, p_season, p_source, p_user, coalesce(p_summary, '{}')) returning id into bid;

  for t in select * from jsonb_array_elements(coalesce(p_teams, '[]')) loop
    if nullif(t ->> 'existing_id', '') is not null then
      tid := (t ->> 'existing_id')::uuid;
      if (select league_id from teams where id = tid) is distinct from p_league then raise exception 'A linked team is not in this league.'; end if;
      if coalesce((t ->> 'link')::boolean, false) then
        -- the LeagueApps team id belongs to this season (LeagueApps gives teams new ids every season)
        insert into season_teams (season_id, team_id) values (p_season, tid) on conflict do nothing;
        ch := ch || jsonb_build_object('t', 'slink', 'id', tid, 'season', p_season, 'before', (select la_team_id from season_teams where season_id = p_season and team_id = tid), 'aliases', (select to_jsonb(aliases) from teams where id = tid));
        update season_teams set la_team_id = t ->> 'la_team_id' where season_id = p_season and team_id = tid;
        update teams set aliases = (select coalesce(array_agg(distinct a), '{}') from unnest(aliases || array(select jsonb_array_elements_text(coalesce(t -> 'aliases', '[]')))) a where lower(a) <> lower(name))
          where id = tid;
        n_linked := n_linked + 1;
      end if;
    else
      insert into teams (league_id, name) values (p_league, left(trim(t ->> 'name'), 80)) returning id into tid;
      insert into team_pins (team_id, pin_hash, is_default) values (tid, crypt('0000', gen_salt('bf')), true);
      ch := ch || jsonb_build_object('t', 'team', 'id', tid);
      n_teams := n_teams + 1;
    end if;
    insert into season_teams (season_id, team_id, la_team_id) values (p_season, tid, nullif(t ->> 'la_team_id', ''))
      on conflict (season_id, team_id) do update set la_team_id = coalesce(season_teams.la_team_id, excluded.la_team_id);
    ids := ids || jsonb_build_object(t ->> 'key', tid::text);
  end loop;

  for c in select * from jsonb_array_elements(coalesce(p_creates, '[]')) loop
    tid := (ids ->> (c ->> 'team_key'))::uuid;
    if tid is null then continue; end if;
    d := (c -> 'data') || jsonb_build_object('seasonId', p_season, 'importBatch', bid);
    insert into matches (id, team_id, data) values (c ->> 'id', tid, d) on conflict (id) do nothing;
    if found then ch := ch || jsonb_build_object('t', 'match', 'id', c ->> 'id', 'h', md5(d::text)); n_created := n_created + 1; end if;
  end loop;

  for f in select * from jsonb_array_elements(coalesce(p_fills, '[]')) loop
    tid := (ids ->> (f ->> 'team_key'))::uuid;
    select data into d from matches where id = f ->> 'id' and team_id = tid for update;
    if d is null then continue; end if;
    before := '{}';
    for k, v in select * from jsonb_each(coalesce(f -> 'set', '{}')) loop
      -- a locked match only takes the LeagueApps link; everything else on it is the team's
      if coalesce((d ->> 'locked')::boolean, false) and not (k = any(safe_locked)) then n_skipped := n_skipped + 1; continue; end if;
      -- never overwrite: details and scores are only filled when missing (the planner checked; check again here)
      if k in ('date', 'time', 'table', 'official', 'poRound') and coalesce(d ->> k, '') <> '' then continue; end if;
      if k = 'opponent' and coalesce(d ->> k, '') !~* '^\s*(tbd|tba|opponent tbd)?\s*$' then continue; end if;
      before := before || jsonb_build_object(k, coalesce(d -> k, 'null'::jsonb));
      d := d || jsonb_build_object(k, v);
    end loop;
    if before <> '{}' then
      update matches set data = d, updated_at = now() where id = f ->> 'id';
      ch := ch || jsonb_build_object('t', 'fill', 'id', f ->> 'id', 'before', before, 'h', md5(d::text));
      if exists (select 1 from jsonb_object_keys(before) x where x not in ('la', 'laNote')) then n_filled := n_filled + 1; end if;
    end if;
  end loop;

  for fl in select * from jsonb_array_elements(coalesce(p_flags, '[]')) loop
    tid := (ids ->> (fl ->> 'team_key'))::uuid;
    if not exists (select 1 from matches where id = fl ->> 'match_id' and team_id = tid) then continue; end if;
    insert into import_flags (league_id, match_id, team_id, kind, la_game, app_value, la_value, batch_id)
      values (p_league, fl ->> 'match_id', tid, fl ->> 'kind', fl ->> 'la_game', coalesce(fl -> 'app_value', '{}'), coalesce(fl -> 'la_value', '{}'), bid)
      on conflict (match_id, kind) do update set la_value = excluded.la_value, app_value = excluded.app_value, la_game = excluded.la_game,
        status = 'open', batch_id = excluded.batch_id, updated_at = now(), resolved_by = null, resolved_at = null
      where import_flags.la_value is distinct from excluded.la_value or import_flags.status = 'updated';
    if found then n_flags := n_flags + 1; end if;
  end loop;

  update import_batches set changes = ch,
    summary = summary || jsonb_build_object('applied', jsonb_build_object('teams_created', n_teams, 'teams_linked', n_linked, 'matches_created', n_created, 'matches_filled', n_filled, 'flags', n_flags, 'locked_skipped', n_skipped))
    where id = bid;
  update league_seasons set la_last_sync = now(), la_last_error = null where id = p_season;
  -- a run that changed nothing isn't worth keeping in the history
  if ch = '[]'::jsonb and n_flags = 0 then delete from import_batches where id = bid; bid := null; end if;
  return jsonb_build_object('batch', bid, 'teams_created', n_teams, 'teams_linked', n_linked, 'matches_created', n_created, 'matches_filled', n_filled, 'flags', n_flags, 'locked_skipped', n_skipped);
end $$;

create or replace function public.undo_import(p_batch uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare b import_batches; x jsonb; d jsonb; k text; v jsonb; tid uuid;
  n_removed int := 0; n_restored int := 0; n_teams int := 0; n_unlinked int := 0; skipped jsonb := '[]'; r jsonb;
begin
  select * into b from import_batches where id = p_batch for update;
  if b.id is null then raise exception 'That import no longer exists.'; end if;
  if not public.is_league_admin(b.league_id) then raise exception 'Only a site admin or this league''s admin can undo its imports.'; end if;
  if b.undone_at is not null then raise exception 'That import was already undone.'; end if;
  perform set_config('scratch.import', 'on', true);
  -- newest change first
  for x in select value from jsonb_array_elements(b.changes) with ordinality e(value, n) order by n desc loop
    if x ->> 't' = 'match' then
      select data into d from matches where id = x ->> 'id';
      if d is null then continue; end if;
      if md5(d::text) = x ->> 'h' then delete from matches where id = x ->> 'id'; n_removed := n_removed + 1;
      else skipped := skipped || jsonb_build_object('match', x ->> 'id', 'date', d ->> 'date', 'opponent', d ->> 'opponent', 'team', (select name from teams t join matches m on m.team_id = t.id where m.id = x ->> 'id'), 'why', 'used since the import'); end if;
    elsif x ->> 't' = 'fill' then
      select data into d from matches where id = x ->> 'id';
      if d is null then continue; end if;
      if md5(d::text) = x ->> 'h' then
        for k, v in select * from jsonb_each(x -> 'before') loop
          d := case when v = 'null'::jsonb then d - k else d || jsonb_build_object(k, v) end;
        end loop;
        update matches set data = d, updated_at = now() where id = x ->> 'id'; n_restored := n_restored + 1;
      else skipped := skipped || jsonb_build_object('match', x ->> 'id', 'date', d ->> 'date', 'opponent', d ->> 'opponent', 'team', (select name from teams t join matches m on m.team_id = t.id where m.id = x ->> 'id'), 'why', 'changed since the import'); end if;
    elsif x ->> 't' = 'slink' then
      update season_teams set la_team_id = x ->> 'before' where season_id = x ->> 'season' and team_id = (x ->> 'id')::uuid;
      update teams set aliases = coalesce(array(select jsonb_array_elements_text(x -> 'aliases')), aliases) where id = (x ->> 'id')::uuid;
      n_unlinked := n_unlinked + 1;
    elsif x ->> 't' = 'link' then
      update teams set la_team_id = x ->> 'before', aliases = coalesce(array(select jsonb_array_elements_text(x -> 'aliases')), aliases) where id = (x ->> 'id')::uuid;
      n_unlinked := n_unlinked + 1;
    elsif x ->> 't' = 'team' then
      tid := (x ->> 'id')::uuid;
      -- only a team nobody has started using: no matches left, no roster, still on the temporary PIN
      if exists (select 1 from teams where id = tid)
         and not exists (select 1 from matches where team_id = tid)
         and not exists (select 1 from rosters where team_id = tid and jsonb_array_length(coalesce(data -> 'players', '[]')) > 0)
         and coalesce((select is_default from team_pins where team_id = tid), true) then
        delete from teams where id = tid; n_teams := n_teams + 1;
      elsif exists (select 1 from teams where id = tid) then
        skipped := skipped || jsonb_build_object('team', (select name from teams where id = tid), 'why', 'the team is in use');
      end if;
    end if;
  end loop;
  delete from import_flags where batch_id = p_batch and status = 'open';
  r := jsonb_build_object('matches_removed', n_removed, 'matches_restored', n_restored, 'teams_removed', n_teams, 'teams_unlinked', n_unlinked, 'skipped', skipped);
  update import_batches set undone_at = now(), undone_by = auth.uid(), undo_result = r where id = p_batch;
  return r;
end $$;

revoke all on function public.set_season_leagueapps(text, text, boolean), public.set_team_division(text, uuid, text), public.season_standings(text), public.settle_result(text, text, int, int) from public, anon;
grant execute on function public.set_season_leagueapps(text, text, boolean), public.set_team_division(text, uuid, text), public.season_standings(text), public.settle_result(text, text, int, int) to authenticated;
revoke all on function public.la_apply(uuid, text, text, uuid, jsonb, jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.la_apply(uuid, text, text, uuid, jsonb, jsonb, jsonb, jsonb, jsonb) to service_role;

-- ---------- sign-in: pick a past season to reach that season's teams ----------
create or replace function public.list_signin_seasons(p_league uuid) returns table (id text, name text, is_current boolean)
language sql stable security definer set search_path = public as $$
  select s.id, s.name, s.id = l.current_season_id
  from league_seasons s join leagues l on l.id = s.league_id
  where s.league_id = p_league order by s.created_at desc;
$$;
drop function if exists public.list_signin_teams(uuid);
create or replace function public.list_signin_teams(p_league uuid, p_season text default null) returns table (id uuid, name text, has_pin boolean)
language sql stable security definer set search_path = public as $$
  select t.id, t.name, exists (select 1 from team_pins p where p.team_id = t.id)
  from leagues l
  join season_teams st on st.season_id = coalesce((select s.id from league_seasons s where s.id = p_season and s.league_id = l.id), l.current_season_id)
  join teams t on t.id = st.team_id
  where l.id = p_league order by lower(t.name);
$$;
grant execute on function public.list_signin_seasons(uuid), public.list_signin_teams(uuid, text) to anon, authenticated;

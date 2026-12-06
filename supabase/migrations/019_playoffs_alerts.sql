-- The Scratch Sheet — migration 019: playoffs, conflict alerts for team admins, coin-flip stats.
-- Run once in Supabase → SQL Editor → New query → Run (after 018). Changes no match data; safe to re-run.
--
-- • Playoffs per season: an optional format (single / double elimination), bracket names, and each team's
--   bracket and seed. LeagueApps fills seeds in; a league admin can enter or correct them, and an admin's
--   entry always wins. When LeagueApps later disagrees with it, that becomes a flag ("seed").
-- • A league setting lets team admins resolve LeagueApps differences on their own team (off by default);
--   team admins can always see them.
-- • Coin flips are counted in the Site tab's feature stats.

-- ---------- playoffs ----------
alter table public.league_seasons add column if not exists po_format text not null default '' check (po_format in ('', 'single', 'double'));
alter table public.league_seasons add column if not exists bracket_names jsonb not null default '{}';
alter table public.season_teams add column if not exists po_bracket text check (char_length(po_bracket) <= 20);
alter table public.season_teams add column if not exists po_seed int check (po_seed between 1 and 99);
alter table public.season_teams add column if not exists po_src text check (po_src in ('la', 'admin'));

create or replace function public.set_playoff_format(p_season text, p_format text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_league_admin(public.season_league(p_season)) then raise exception 'Only a site admin or this league''s admin can change playoff settings.'; end if;
  if coalesce(p_format, '') not in ('', 'single', 'double') then raise exception 'Choose single or double elimination.'; end if;
  update league_seasons set po_format = coalesce(p_format, '') where id = p_season;
end $$;

-- name a bracket (empty name = back to its key, e.g. "A")
create or replace function public.set_bracket_name(p_season text, p_key text, p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare k text := left(trim(coalesce(p_key, '')), 20); v text := left(trim(coalesce(p_name, '')), 40);
begin
  if not public.is_league_admin(public.season_league(p_season)) then raise exception 'Only a site admin or this league''s admin can name brackets.'; end if;
  update league_seasons set bracket_names = case when v = '' then bracket_names - k else bracket_names || jsonb_build_object(k, v) end where id = p_season;
end $$;

-- an admin enters or corrects a team's bracket and seed (blank seed clears both); it then wins over LeagueApps
create or replace function public.set_playoff_seed(p_season text, p_team uuid, p_bracket text, p_seed int) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_league_admin(public.season_league(p_season)) then raise exception 'Only a site admin or this league''s admin can set seeds.'; end if;
  update season_teams set po_bracket = case when p_seed is null then null else left(upper(trim(coalesce(p_bracket, ''))), 20) end,
    po_seed = p_seed, po_src = case when p_seed is null then null else 'admin' end
    where season_id = p_season and team_id = p_team;
  if not found then raise exception 'That team isn''t in this season.'; end if;
  -- a seed flag for this team is settled by the admin's own entry
  update import_flags set status = 'updated', resolved_by = auth.uid(), resolved_at = now(), updated_at = now()
    where kind = 'seed' and team_id = p_team and season_id = p_season and status = 'open';
end $$;

-- ---------- flags: seeds, team-admin visibility, league setting for resolving ----------
alter table public.leagues add column if not exists team_admins_resolve boolean not null default false;
alter table public.import_flags add column if not exists season_id text;
alter table public.import_flags alter column match_id drop not null;
alter table public.import_flags drop constraint if exists import_flags_kind_check;
alter table public.import_flags add constraint import_flags_kind_check check (kind in ('moved', 'score', 'cancelled', 'seed'));
create unique index if not exists import_flags_seed on public.import_flags (season_id, team_id, kind) where kind = 'seed';

drop policy if exists import_flags_read on public.import_flags;
create policy import_flags_read on public.import_flags for select using (public.is_league_admin(league_id) or public.is_team_admin(team_id));

create or replace function public.set_team_admins_resolve(p_league uuid, p_allow boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_league_admin(p_league) then raise exception 'Only a site admin or this league''s admin can change this.'; end if;
  update leagues set team_admins_resolve = coalesce(p_allow, false) where id = p_league;
end $$;

-- Update / Ignore: league admins, or a team admin for their own team when the league allows it
create or replace function public.resolve_flag(p_flag uuid, p_action text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare fl import_flags; d jsonb; before jsonb := '{}'; k text; v jsonb; setv jsonb; bid uuid;
begin
  select * into fl from import_flags where id = p_flag for update;
  if fl.id is null then raise exception 'That flag no longer exists.'; end if;
  if not (public.is_league_admin(fl.league_id)
          or (public.is_team_admin(fl.team_id) and coalesce((select team_admins_resolve from leagues where id = fl.league_id), false))) then
    raise exception 'Only this league''s admins can resolve LeagueApps differences.';
  end if;
  if p_action = 'ignore' then
    update import_flags set status = 'ignored', resolved_by = auth.uid(), resolved_at = now(), updated_at = now() where id = p_flag;
    return jsonb_build_object('status', 'ignored');
  elsif p_action <> 'update' then raise exception 'Choose Update or Ignore.'; end if;
  perform set_config('scratch.import', 'on', true);
  if fl.kind = 'seed' then
    update season_teams set po_bracket = fl.la_value ->> 'bracket', po_seed = (fl.la_value ->> 'seed')::int, po_src = 'la'
      where season_id = fl.season_id and team_id = fl.team_id;
    update import_flags set status = 'updated', resolved_by = auth.uid(), resolved_at = now(), updated_at = now() where id = p_flag;
    return jsonb_build_object('status', 'updated');
  end if;
  select data into d from matches where id = fl.match_id for update;
  if d is null then raise exception 'That match no longer exists.'; end if;
  setv := case fl.kind
    when 'moved' then fl.la_value
    when 'score' then jsonb_build_object('official', jsonb_build_object('w', (fl.la_value ->> 'w')::int, 'l', (fl.la_value ->> 'l')::int, 'src', 'leagueapps', 'override', true))
    when 'cancelled' then jsonb_build_object('cancelled', true, 'cancelledAt', (extract(epoch from now()) * 1000)::bigint)
  end;
  for k, v in select * from jsonb_each(setv) loop
    before := before || jsonb_build_object(k, coalesce(d -> k, 'null'::jsonb));
    d := d || jsonb_build_object(k, v);
  end loop;
  update matches set data = d, updated_at = now() where id = fl.match_id;
  insert into import_batches (league_id, season_id, source, created_by, summary, changes)
    values (fl.league_id, d ->> 'seasonId', 'flag', auth.uid(), jsonb_build_object('flag', fl.kind, 'match', fl.match_id, 'team', (select name from teams where id = fl.team_id)),
            jsonb_build_array(jsonb_build_object('t', 'fill', 'id', fl.match_id, 'before', before, 'h', md5(d::text))))
    returning id into bid;
  update import_flags set status = 'updated', resolved_by = auth.uid(), resolved_at = now(), updated_at = now() where id = p_flag;
  return jsonb_build_object('status', 'updated', 'batch', bid);
end $$;

-- LeagueApps seeds: fill missing (or LeagueApps-sourced) seeds; flag a difference from an admin's entry
create or replace function public.la_apply_seeds(p_season text, p_seeds jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s jsonb; st season_teams; lg uuid := public.season_league(p_season); n_set int := 0; n_flag int := 0; lav jsonb;
begin
  for s in select * from jsonb_array_elements(coalesce(p_seeds, '[]')) loop
    select * into st from season_teams where season_id = p_season and team_id = (s ->> 'team')::uuid;
    if st.team_id is null then continue; end if;
    lav := jsonb_build_object('bracket', coalesce(s ->> 'bracket', ''), 'seed', (s ->> 'seed')::int);
    if st.po_src is distinct from 'admin' then
      if st.po_seed is distinct from (s ->> 'seed')::int or coalesce(st.po_bracket, '') <> coalesce(s ->> 'bracket', '') then
        update season_teams set po_bracket = s ->> 'bracket', po_seed = (s ->> 'seed')::int, po_src = 'la' where season_id = p_season and team_id = st.team_id;
        n_set := n_set + 1;
      end if;
    elsif st.po_seed is distinct from (s ->> 'seed')::int or coalesce(st.po_bracket, '') <> coalesce(s ->> 'bracket', '') then
      insert into import_flags (league_id, season_id, team_id, kind, app_value, la_value)
        values (lg, p_season, st.team_id, 'seed', jsonb_build_object('bracket', coalesce(st.po_bracket, ''), 'seed', st.po_seed), lav)
        on conflict (season_id, team_id, kind) where kind = 'seed' do update set la_value = excluded.la_value, app_value = excluded.app_value,
          status = 'open', updated_at = now(), resolved_by = null, resolved_at = null
        where import_flags.la_value is distinct from excluded.la_value or import_flags.status = 'updated';
      if found then n_flag := n_flag + 1; end if;
    end if;
  end loop;
  return jsonb_build_object('seeds_set', n_set, 'seed_flags', n_flag);
end $$;
revoke all on function public.la_apply_seeds(text, jsonb) from public, anon, authenticated;
grant execute on function public.la_apply_seeds(text, jsonb) to service_role;

-- ---------- standings data, now with playoff details ----------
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
    'po_format', (select po_format from league_seasons where id = p_season),
    'bracket_names', (select bracket_names from league_seasons where id = p_season),
    'teams', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'division', st.division, 'la', st.la_team_id,
                         'bracket', st.po_bracket, 'seed', st.po_seed, 'seed_src', st.po_src) order by t.name)
                       from season_teams st join teams t on t.id = st.team_id where st.season_id = p_season), '[]'),
    'matches', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'team', m.team_id, 'date', m.data ->> 'date', 'time', m.data ->> 'time', 'opponent', m.data ->> 'opponent',
        'la_game', m.data -> 'la' ->> 'game', 'la_opp', m.data -> 'la' ->> 'opp', 'playoff', coalesce((m.data ->> 'playoff')::boolean, false),
        'round', m.data ->> 'poRound', 'po_side', m.data ->> 'poBracket', 'bracket', m.data ->> 'laBracket', 'note', m.data ->> 'laNote', 'table', m.data ->> 'table',
        'locked', coalesce((m.data ->> 'locked')::boolean, false), 'cancelled', coalesce((m.data ->> 'cancelled')::boolean, false),
        'forfeit', nullif(m.data ->> 'forfeit', ''), 'official', m.data -> 'official',
        'w', (select count(*) from jsonb_array_elements(coalesce(m.data -> 'games', '[]')) g where g ->> 'result' = 'W'),
        'l', (select count(*) from jsonb_array_elements(coalesce(m.data -> 'games', '[]')) g where g ->> 'result' in ('L', 'FF')),
        'done', (select count(*) from jsonb_array_elements(coalesce(m.data -> 'games', '[]')) g where coalesce(g ->> 'result', '') <> '')))
      from matches m join season_teams st on st.team_id = m.team_id and st.season_id = p_season
      where m.data ->> 'seasonId' = p_season), '[]'));
end $$;

-- ---------- coin flips in the stats ----------
create or replace function public.log_event(p_type text, p_team uuid default null, p_device text default null, p_meta jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
declare lg uuid; meta jsonb := coalesce(jsonb_strip_nulls(p_meta), '{}') - 'text' - 'name';
begin
  if auth.uid() is null or p_type not in ('admin_signin', 'report_view', 'report_save', 'report_details', 'schedule_import', 'app_open',
                                          'tab_view', 'notes_view', 'install_click', 'installed', 'coin_flip', 'leagueapps_check', 'leagueapps_apply') then return; end if;
  if length(meta::text) > 400 then meta := '{}'; end if;
  if p_team is not null then
    if not public.can_access_team(p_team) then return; end if;
    select league_id into lg from teams where id = p_team;
  end if;
  insert into events (type, league_id, team_id, device_id, role, meta)
    values (p_type, lg, p_team, case when p_device ~ '^[A-Za-z0-9-]{16,64}$' then p_device end, public.my_role(), meta);
  perform public.stats_maybe_rollup();
end $$;

-- add coin flips to the Site tab's feature list and team usage (edits those functions in place)
do $$
declare d text;
begin
  d := pg_get_functiondef('public.site_stats(text)'::regprocedure);
  if d not like '%coin_flip%' then
    d := replace(d, $q$'install_click', 'installed', 'schedule_import')$q$, $q$'install_click', 'installed', 'schedule_import', 'coin_flip')$q$);
    execute d;
  end if;
  d := pg_get_functiondef('public.site_team_usage(text, integer)'::regprocedure);
  if d not like '%coin_flip%' then
    d := replace(d, $q$count(*) filter (where type = 'notes_view') as notes_views,$q$, $q$count(*) filter (where type = 'notes_view') as notes_views,
      count(*) filter (where type = 'coin_flip') as coin_flips,$q$);
    d := replace(d, $q$'notes_views', coalesce(ev.notes_views, 0),$q$, $q$'notes_views', coalesce(ev.notes_views, 0), 'coin_flips', coalesce(ev.coin_flips, 0),$q$);
    execute d;
  end if;
exception when undefined_function then null;   -- site stats updates (012/014) not run: nothing to add to
end $$;

-- LeagueApps imports may also keep a match's bracket key (laBracket) on a locked match
do $$
declare d text;
begin
  d := pg_get_functiondef('public.la_apply(uuid, text, text, uuid, jsonb, jsonb, jsonb, jsonb, jsonb)'::regprocedure);
  if d not like '%laBracket%' then
    d := replace(d, $q$array['la', 'laNote']$q$, $q$array['la', 'laNote', 'laBracket']$q$);
    execute d;
  end if;
end $$;

revoke all on function public.set_playoff_format(text, text), public.set_bracket_name(text, text, text), public.set_playoff_seed(text, uuid, text, int),
  public.set_team_admins_resolve(uuid, boolean), public.resolve_flag(uuid, text), public.season_standings(text) from public, anon;
grant execute on function public.set_playoff_format(text, text), public.set_bracket_name(text, text, text), public.set_playoff_seed(text, uuid, text, int),
  public.set_team_admins_resolve(uuid, boolean), public.resolve_flag(uuid, text), public.season_standings(text) to authenticated;

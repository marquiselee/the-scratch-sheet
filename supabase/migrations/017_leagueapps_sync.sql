-- The Scratch Sheet — migration 017: LeagueApps schedule sync, undoable imports, flags.
-- Run once in Supabase → SQL Editor → New query → Run (after 016). Changes no existing data; safe to re-run.
--
-- • A league can save its LeagueApps schedule link. The match-report Edge Function reads LeagueApps' public
--   schedule feed and applies new games, missing details, scores and cancellations as one batch (la_apply).
-- • Every import (LeagueApps or Excel) is recorded as a batch a league or site admin can undo (undo_import).
--   Undo skips anything a team has changed since.
-- • Moved games and differing scores become flags a league admin resolves: Update or Ignore (resolve_flag).
-- The daily automatic run is set up separately in 017_leagueapps_daily.sql.

-- ---------- links to LeagueApps ----------
alter table public.teams   add column if not exists la_team_id text check (la_team_id ~ '^[0-9]{1,15}$');
create unique index if not exists teams_la_team on public.teams (league_id, la_team_id) where la_team_id is not null;

alter table public.leagues add column if not exists la_url text not null default '' check (char_length(la_url) <= 300);
alter table public.leagues add column if not exists la_site text check (la_site ~ '^[a-z0-9-]{1,63}$');
alter table public.leagues add column if not exists la_program text check (la_program ~ '^[0-9]{1,12}$');
alter table public.leagues add column if not exists la_auto boolean not null default true;
alter table public.leagues add column if not exists la_last_sync timestamptz;
alter table public.leagues add column if not exists la_last_error text;

-- save (or clear) a league's LeagueApps link: a full link, or just the league number once the site is known
create or replace function public.set_leagueapps(p_league uuid, p_url text, p_auto boolean default true) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := trim(coalesce(p_url, '')); m text[]; site text; prog text;
begin
  if not public.is_league_admin(p_league) then raise exception 'Only a site admin or this league''s admin can change its LeagueApps link.'; end if;
  if u = '' then
    update leagues set la_url = '', la_site = null, la_program = null, la_last_error = null where id = p_league;
    return jsonb_build_object('site', null, 'program', null);
  end if;
  m := regexp_match(u, '(?:https?://)?([A-Za-z0-9-]+)\.leagueapps\.com/(?:app/)?(?:leagues|programs|events|tournaments|camps|clubteams)/([0-9]{1,12})', 'i');
  if m is not null then site := lower(m[1]); prog := m[2];
  elsif u ~ '^[0-9]{1,12}$' then
    site := (select la_site from leagues where id = p_league);
    if site is null then raise exception 'Paste the full LeagueApps link the first time (it tells the app which LeagueApps site to read).'; end if;
    prog := u;
  else raise exception 'That doesn''t look like a LeagueApps league link, like outloudphilly.leagueapps.com/leagues/5108707/schedule'; end if;
  update leagues set la_url = left(u, 300), la_site = site, la_program = prog, la_auto = coalesce(p_auto, true), la_last_error = null where id = p_league;
  return jsonb_build_object('site', site, 'program', prog);
end $$;

-- ---------- batches and flags ----------
create table if not exists public.import_batches (
  id          uuid primary key default gen_random_uuid(),
  league_id   uuid not null references public.leagues (id) on delete cascade,
  season_id   text,
  source      text not null,                 -- excel | leagueapps | leagueapps-daily | flag
  created_by  uuid,
  created_at  timestamptz not null default now(),
  summary     jsonb not null default '{}',
  changes     jsonb not null default '[]',   -- what it did, so it can be undone: [{t:'match'|'fill'|'team'|'link', ...}]
  undone_at   timestamptz,
  undone_by   uuid,
  undo_result jsonb
);
create index if not exists import_batches_league on public.import_batches (league_id, created_at desc);

create table if not exists public.import_flags (
  id          uuid primary key default gen_random_uuid(),
  league_id   uuid not null references public.leagues (id) on delete cascade,
  match_id    text not null references public.matches (id) on delete cascade,
  team_id     uuid not null references public.teams (id) on delete cascade,
  kind        text not null check (kind in ('moved', 'score', 'cancelled')),
  la_game     text,
  app_value   jsonb not null default '{}',
  la_value    jsonb not null default '{}',
  status      text not null default 'open' check (status in ('open', 'updated', 'ignored')),
  batch_id    uuid references public.import_batches (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  resolved_by uuid,
  resolved_at timestamptz,
  unique (match_id, kind)
);
create index if not exists import_flags_league on public.import_flags (league_id, status);

alter table public.import_batches enable row level security;
alter table public.import_flags   enable row level security;
drop policy if exists import_batches_read on public.import_batches;
create policy import_batches_read on public.import_batches for select using (public.is_league_admin(league_id));
drop policy if exists import_flags_read on public.import_flags;
create policy import_flags_read on public.import_flags for select using (public.is_league_admin(league_id));
revoke all on public.import_batches, public.import_flags from anon, authenticated;
grant select on public.import_batches, public.import_flags to authenticated;

-- ---------- locked matches: let the import functions fill in LeagueApps details (same guard as migration 004 otherwise) ----------
create or replace function public.matches_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  was_locked boolean := coalesce((old.data ->> 'locked')::boolean, false);
  now_locked boolean := coalesce((new.data ->> 'locked')::boolean, false);
  was_final  boolean := coalesce((old.data ->> 'lineupFinal')::boolean, false);
  now_final  boolean := coalesce((new.data ->> 'lineupFinal')::boolean, false);
begin
  if tg_op = 'DELETE' then
    -- deleting a whole league, team or season takes its matches with it, locked or not
    if was_locked and coalesce(current_setting('scratch.cascade', true), '') <> 'on' then
      raise exception 'This match is locked. Unlock it before deleting.';
    end if;
    return old;
  end if;
  if new.team_id <> old.team_id then raise exception 'A match cannot move to another team.'; end if;
  -- schedule imports, undo and flag updates run inside the app's own database functions (they set scratch.import)
  -- and may fill in a LeagueApps link, score or schedule change on a locked match or a final lineup
  if coalesce(current_setting('scratch.import', true), '') = 'on' then new.updated_at := now(); return new; end if;
  if was_locked and now_locked and new.data is distinct from old.data then
    raise exception 'This match is locked. Unlock it to make changes.';
  end if;
  if was_locked and not now_locked and not public.is_team_admin(old.team_id) then
    raise exception 'Only a team admin can unlock a match.';
  end if;
  -- a final lineup (who's playing, subs, pairings and game order) can't change until it's reopened
  if was_final and now_final and public.lineup_of(old.data) is distinct from public.lineup_of(new.data) then
    raise exception 'The lineup is final. Reopen it with Edit lineup to make changes.';
  end if;
  -- locking a match always finalizes its lineup
  if now_locked and not was_locked and not now_final then
    new.data := new.data || jsonb_build_object('lineupFinal', true, 'lineupFinalAt', coalesce(new.data -> 'lockedAt', to_jsonb((extract(epoch from now()) * 1000)::bigint)));
  end if;
  new.updated_at := now();
  return new;
end $$;

-- ---------- apply a LeagueApps sync (called by the Edge Function with the service key) ----------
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
        ch := ch || jsonb_build_object('t', 'link', 'id', tid, 'before', (select la_team_id from teams where id = tid), 'aliases', (select to_jsonb(aliases) from teams where id = tid));
        update teams set la_team_id = t ->> 'la_team_id',
          aliases = (select coalesce(array_agg(distinct a), '{}') from unnest(aliases || array(select jsonb_array_elements_text(coalesce(t -> 'aliases', '[]')))) a where lower(a) <> lower(name))
          where id = tid;
        n_linked := n_linked + 1;
      end if;
    else
      insert into teams (league_id, name, la_team_id) values (p_league, left(trim(t ->> 'name'), 80), t ->> 'la_team_id') returning id into tid;
      insert into team_pins (team_id, pin_hash, is_default) values (tid, crypt('0000', gen_salt('bf')), true);
      ch := ch || jsonb_build_object('t', 'team', 'id', tid);
      n_teams := n_teams + 1;
    end if;
    insert into season_teams (season_id, team_id) values (p_season, tid) on conflict do nothing;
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
  update leagues set la_last_sync = now(), la_last_error = null where id = p_league;
  -- a run that changed nothing isn't worth keeping in the history
  if ch = '[]'::jsonb and n_flags = 0 then delete from import_batches where id = bid; bid := null; end if;
  return jsonb_build_object('batch', bid, 'teams_created', n_teams, 'teams_linked', n_linked, 'matches_created', n_created, 'matches_filled', n_filled, 'flags', n_flags, 'locked_skipped', n_skipped);
end $$;
revoke all on function public.la_apply(uuid, text, text, uuid, jsonb, jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.la_apply(uuid, text, text, uuid, jsonb, jsonb, jsonb, jsonb, jsonb) to service_role;

-- ---------- Excel import, now recorded as an undoable batch (same behavior as migration 007) ----------
create or replace function public.import_schedule(p_league uuid, p_season text, p_venue text, p_teams jsonb, p_creates jsonb, p_fills jsonb)
returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  t jsonb; c jsonb; f jsonb; k text; v text; tid uuid; ids jsonb := '{}'; bid uuid; ch jsonb := '[]'; before jsonb;
  n_teams int := 0; n_linked int := 0; n_created int := 0; n_filled int := 0; n_skipped int := 0; d jsonb; changed boolean;
begin
  if not public.is_league_admin(p_league) then raise exception 'Only an admin of this league can import its schedule.'; end if;
  if public.season_league(p_season) is distinct from p_league then raise exception 'That season belongs to a different league.'; end if;
  perform set_config('scratch.import', 'on', true);
  insert into import_batches (league_id, season_id, source, created_by) values (p_league, p_season, 'excel', auth.uid()) returning id into bid;

  if coalesce(trim(p_venue), '') <> '' then
    update leagues set venue = left(trim(p_venue), 200) where id = p_league and coalesce(venue, '') = '';
  end if;

  for t in select * from jsonb_array_elements(coalesce(p_teams, '[]')) loop
    if nullif(t ->> 'existing_id', '') is not null then
      tid := (t ->> 'existing_id')::uuid;
      if (select league_id from teams where id = tid) is distinct from p_league then raise exception 'A linked team is not in this league.'; end if;
      update teams set aliases = (select coalesce(array_agg(distinct a), '{}') from unnest(aliases || array(select jsonb_array_elements_text(coalesce(t -> 'aliases', '[]')))) a
                                  where lower(a) <> lower(name))
        where id = tid;
      n_linked := n_linked + 1;
    else
      insert into teams (league_id, name, aliases) values (p_league, left(trim(t ->> 'name'), 80),
        array(select a from jsonb_array_elements_text(coalesce(t -> 'aliases', '[]')) a where lower(a) <> lower(trim(t ->> 'name'))))
        returning id into tid;
      insert into team_pins (team_id, pin_hash, is_default) values (tid, crypt('0000', gen_salt('bf')), true);
      ch := ch || jsonb_build_object('t', 'team', 'id', tid);
      n_teams := n_teams + 1;
    end if;
    insert into season_teams (season_id, team_id) values (p_season, tid) on conflict do nothing;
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
    if coalesce((d ->> 'locked')::boolean, false) then n_skipped := n_skipped + 1; continue; end if;
    changed := false; before := '{}';
    for k, v in select * from jsonb_each_text(coalesce(f -> 'set', '{}')) loop
      if k in ('opponent', 'time', 'table') and coalesce(trim(d ->> k), '') = '' and coalesce(trim(v), '') <> '' then
        before := before || jsonb_build_object(k, coalesce(d -> k, 'null'::jsonb));
        d := d || jsonb_build_object(k, v); changed := true;
      end if;
    end loop;
    if changed then
      update matches set data = d, updated_at = now() where id = f ->> 'id'; n_filled := n_filled + 1;
      ch := ch || jsonb_build_object('t', 'fill', 'id', f ->> 'id', 'before', before, 'h', md5(d::text));
    end if;
  end loop;

  update import_batches set changes = ch, summary = jsonb_build_object('applied', jsonb_build_object('teams_created', n_teams, 'teams_linked', n_linked, 'matches_created', n_created, 'matches_filled', n_filled, 'locked_skipped', n_skipped)) where id = bid;
  if ch = '[]'::jsonb then delete from import_batches where id = bid; bid := null; end if;
  return jsonb_build_object('batch', bid, 'teams_created', n_teams, 'teams_linked', n_linked, 'matches_created', n_created, 'matches_filled', n_filled, 'locked_skipped', n_skipped, 'team_ids', ids);
end $$;

-- ---------- undo a batch: reverses what it did, skipping anything changed since ----------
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

-- ---------- resolve a flag: Update (take LeagueApps' version, as an undoable change) or Ignore ----------
create or replace function public.resolve_flag(p_flag uuid, p_action text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare fl import_flags; d jsonb; before jsonb := '{}'; k text; v jsonb; setv jsonb; bid uuid;
begin
  select * into fl from import_flags where id = p_flag for update;
  if fl.id is null then raise exception 'That flag no longer exists.'; end if;
  if not public.is_league_admin(fl.league_id) then raise exception 'Only a site admin or this league''s admin can resolve flags.'; end if;
  if p_action = 'ignore' then
    update import_flags set status = 'ignored', resolved_by = auth.uid(), resolved_at = now(), updated_at = now() where id = p_flag;
    return jsonb_build_object('status', 'ignored');
  elsif p_action <> 'update' then raise exception 'Choose Update or Ignore.'; end if;
  perform set_config('scratch.import', 'on', true);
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

revoke all on function public.set_leagueapps(uuid, text, boolean), public.undo_import(uuid), public.resolve_flag(uuid, text) from public, anon;
grant execute on function public.set_leagueapps(uuid, text, boolean), public.undo_import(uuid), public.resolve_flag(uuid, text) to authenticated;

-- Oukcé : la base de données (tables, règles d'accès, fonctions).
-- À coller en entier dans Supabase > SQL Editor, puis « Run ». On peut le relancer sans danger.
--
-- docs   : la progression privée de chaque joueur (4 documents : cards, meta, perso, patelin).
--          Chaque joueur ne lit et n'écrit que les siens.
-- league : une ligne publique par joueur (pseudo, avatar, XP de la semaine).
--          Tous les joueurs connectés la lisent, chacun n'écrit que la sienne.
-- trajets : les temps de trajet depuis une commune, partagés entre joueurs (le premier calcul reste).
-- L'appli ne passe que par les fonctions kc_* ci-dessous.

create table if not exists public.docs (
  uid uuid not null default auth.uid() references auth.users (id) on delete cascade,
  path text not null check (path in ('cards', 'meta', 'perso', 'patelin', 'zone')),
  data jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) < 1000000),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (uid, path)
);

create table if not exists public.league (
  uid uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  data jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) < 8000),
  updated_at timestamptz not null default clock_timestamp()
);

create index if not exists league_updated_at on public.league (updated_at desc);

-- 22/12/2026 : la zone de jeu suit le compte (document « zone ») ; sans effet si c'est déjà fait
alter table public.docs drop constraint if exists docs_path_check;
alter table public.docs add constraint docs_path_check check (path in ('cards', 'meta', 'perso', 'patelin', 'zone'));

-- L'heure d'enregistrement est toujours celle du serveur.
create or replace function public.kc_stamp() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;

drop trigger if exists docs_stamp on public.docs;
create trigger docs_stamp before insert or update on public.docs
  for each row execute function public.kc_stamp();
drop trigger if exists league_stamp on public.league;
create trigger league_stamp before insert or update on public.league
  for each row execute function public.kc_stamp();

-- Règles d'accès
alter table public.docs enable row level security;
alter table public.league enable row level security;

drop policy if exists "docs: lire les siens" on public.docs;
drop policy if exists "docs: créer les siens" on public.docs;
drop policy if exists "docs: modifier les siens" on public.docs;
drop policy if exists "docs: effacer les siens" on public.docs;
create policy "docs: lire les siens" on public.docs for select to authenticated
  using (uid = (select auth.uid()));
create policy "docs: créer les siens" on public.docs for insert to authenticated
  with check (uid = (select auth.uid()));
create policy "docs: modifier les siens" on public.docs for update to authenticated
  using (uid = (select auth.uid())) with check (uid = (select auth.uid()));
create policy "docs: effacer les siens" on public.docs for delete to authenticated
  using (uid = (select auth.uid()));

drop policy if exists "ligue: tous les joueurs lisent" on public.league;
drop policy if exists "ligue: créer la sienne" on public.league;
drop policy if exists "ligue: modifier la sienne" on public.league;
drop policy if exists "ligue: effacer la sienne" on public.league;
create policy "ligue: tous les joueurs lisent" on public.league for select to authenticated
  using (true);
create policy "ligue: créer la sienne" on public.league for insert to authenticated
  with check (uid = (select auth.uid()));
create policy "ligue: modifier la sienne" on public.league for update to authenticated
  using (uid = (select auth.uid())) with check (uid = (select auth.uid()));
create policy "ligue: effacer la sienne" on public.league for delete to authenticated
  using (uid = (select auth.uid()));

revoke all on public.docs, public.league from anon;
grant select, insert, update, delete on public.docs, public.league to authenticated;

-- Fusion récursive de deux objets JSON (comme « update » dans le jeu d'origine) :
-- les objets se fusionnent, tout le reste (nombres, tableaux) est remplacé.
create or replace function public.kc_merge(a jsonb, b jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  k text;
  r jsonb;
begin
  if jsonb_typeof(a) is distinct from 'object' or jsonb_typeof(b) is distinct from 'object' then
    return b;
  end if;
  r := a;
  for k in select jsonb_object_keys(b) loop
    if r ? k then
      r := jsonb_set(r, array[k], public.kc_merge(r -> k, b -> k));
    else
      r := r || jsonb_build_object(k, b -> k);
    end if;
  end loop;
  return r;
end $$;

-- Lire ses documents changés depuis les heures données ({"cards": "2026-…", …}).
create or replace function public.kc_pull(p_since jsonb default '{}')
returns table (path text, data jsonb, updated_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select d.path, d.data, d.updated_at
  from public.docs d
  where d.uid = (select auth.uid())
    and (p_since ->> d.path is null or d.updated_at > (p_since ->> d.path)::timestamptz)
$$;

-- Remplacer un document entier.
create or replace function public.kc_set(p_path text, p_data jsonb) returns timestamptz
language plpgsql security invoker set search_path = '' as $$
declare
  t timestamptz;
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  insert into public.docs as d (uid, path, data) values (auth.uid(), p_path, p_data)
  on conflict (uid, path) do update set data = excluded.data
  returning d.updated_at into t;
  return t;
end $$;

-- Fusionner des changements dans un document (le crée s'il n'existe pas).
create or replace function public.kc_patch(p_path text, p_patch jsonb) returns timestamptz
language plpgsql security invoker set search_path = '' as $$
declare
  t timestamptz;
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  insert into public.docs as d (uid, path, data) values (auth.uid(), p_path, p_patch)
  on conflict (uid, path) do update set data = public.kc_merge(d.data, excluded.data)
  returning d.updated_at into t;
  return t;
end $$;

-- La ligue : les joueurs actifs ces 5 dernières semaines.
create or replace function public.kc_league()
returns table (uid uuid, data jsonb, updated_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select l.uid, l.data, l.updated_at
  from public.league l
  where l.updated_at > now() - interval '35 days'
  order by l.updated_at desc
  limit 500
$$;

-- Enregistrer sa propre ligne de ligue.
create or replace function public.kc_league_set(p_data jsonb) returns timestamptz
language plpgsql security invoker set search_path = '' as $$
declare
  t timestamptz;
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  insert into public.league as l (uid, data) values (auth.uid(), p_data)
  on conflict (uid) do update set data = excluded.data
  returning l.updated_at into t;
  return t;
end $$;

-- Temps de trajet depuis une commune (calculés une fois par le premier joueur qui la choisit, puis lus par tous).
-- On ajoute, on ne modifie pas : le premier enregistré reste.
create table if not exists public.trajets (
  origine text primary key check (origine ~ '^([0-9]{2}|2[AB])[0-9]{3}$'),
  data jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) < 400000),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.trajets enable row level security;
drop policy if exists "trajets: tous les joueurs lisent" on public.trajets;
drop policy if exists "trajets: ajouter les siens" on public.trajets;
create policy "trajets: tous les joueurs lisent" on public.trajets for select to authenticated using (true);
create policy "trajets: ajouter les siens" on public.trajets for insert to authenticated with check (created_by = (select auth.uid()));
revoke all on public.trajets from anon;
grant select, insert on public.trajets to authenticated;

create or replace function public.kc_trajet(p_origine text) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select t.data from public.trajets t where t.origine = p_origine
$$;

create or replace function public.kc_trajet_put(p_origine text, p_data jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  insert into public.trajets (origine, data) values (p_origine, p_data) on conflict (origine) do nothing;
end $$;

-- Supprimer son compte et toutes ses données (droit à l'effacement).
create or replace function public.kc_delete_me() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  delete from auth.users where id = auth.uid();
end $$;

revoke execute on function public.kc_merge(jsonb, jsonb), public.kc_pull(jsonb),
  public.kc_set(text, jsonb), public.kc_patch(text, jsonb), public.kc_league(),
  public.kc_league_set(jsonb), public.kc_delete_me(), public.kc_stamp(), public.kc_trajet(text), public.kc_trajet_put(text, jsonb) from public, anon;
grant execute on function public.kc_merge(jsonb, jsonb), public.kc_pull(jsonb),
  public.kc_set(text, jsonb), public.kc_patch(text, jsonb), public.kc_league(),
  public.kc_league_set(jsonb), public.kc_delete_me(), public.kc_trajet(text), public.kc_trajet_put(text, jsonb) to authenticated;

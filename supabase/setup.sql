-- Oukcé : la base de données (tables, règles d'accès, fonctions).
-- À coller en entier dans Supabase > SQL Editor, puis « Run ». On peut le relancer sans danger.
--
-- docs   : la progression privée de chaque joueur (4 documents : cards, meta, perso, patelin).
--          Chaque joueur ne lit et n'écrit que les siens.
-- league : une ligne par joueur qui a choisi un pseudo (pseudo, avatar, XP de la semaine), relue et bornée par le serveur.
--          Les autres joueurs ne la voient que par kc_league(), sans l'identifiant du compte.
-- trajets : les temps de trajet depuis les communes choisies par un joueur. Ils disent où il habite : lui seul les lit.
-- points : les points de ligue de chaque joueur, comptés par le serveur seul (kc_answer juge les réponses avec la table communes).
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
drop policy if exists "ligue: lire la sienne" on public.league;
drop policy if exists "ligue: créer la sienne" on public.league;
drop policy if exists "ligue: modifier la sienne" on public.league;
drop policy if exists "ligue: effacer la sienne" on public.league;
create policy "ligue: lire la sienne" on public.league for select to authenticated
  using (uid = (select auth.uid()));
create policy "ligue: créer la sienne" on public.league for insert to authenticated
  with check (uid = (select auth.uid()));
create policy "ligue: modifier la sienne" on public.league for update to authenticated
  using (uid = (select auth.uid())) with check (uid = (select auth.uid()));
create policy "ligue: effacer la sienne" on public.league for delete to authenticated
  using (uid = (select auth.uid()));

revoke all on public.docs, public.league from public, anon, authenticated;
grant select, insert, update, delete on public.docs, public.league to authenticated;

-- Fusion récursive de deux objets JSON (comme « update » dans le jeu d'origine) :
-- les objets se fusionnent, tout le reste (nombres, tableaux) est remplacé.
create or replace function public.kc_merge(a jsonb, b jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
begin
  if jsonb_typeof(a) is distinct from 'object' or jsonb_typeof(b) is distinct from 'object' then
    return b;
  end if;
  return (
    select coalesce(jsonb_object_agg(k, case
      when x.value is null then y.value
      when y.value is null then x.value
      when jsonb_typeof(x.value) = 'object' and jsonb_typeof(y.value) = 'object' then public.kc_merge(x.value, y.value)
      else y.value end), '{}'::jsonb)
    from jsonb_each(a) x(k, value) full join jsonb_each(b) y(k, value) using (k));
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

-- La ligue. La ligne d'un joueur (pseudo, avatar, chiffres de son profil) n'est jamais crue sur parole : champs connus seulement,
-- nombres bornés. Les points de la semaine n'y sont pas : le serveur les compte lui-même (plus bas, kc_answer).
create or replace function public.kc_num(d jsonb, k text, hi numeric) returns bigint
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(d -> k) = 'number' then floor(least(greatest((d ->> k)::numeric, 0), greatest(hi, 0)))::bigint else 0 end
$$;

-- Un pseudo : 20 caractères, sans caractère invisible ni < >. Une adresse e-mail, un lien ou un numéro de téléphone ne passe pas.
create or replace function public.kc_name(t text) returns text
language sql immutable set search_path = '' as $$
  select case when n ~ '@|://|www\.' or length(regexp_replace(n, '[^0-9]', '', 'g')) >= 8 then '' else n end
  from (select btrim(left(btrim(regexp_replace(coalesce(t, ''),
    '[\u0001-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff<>]', '', 'g')), 20)) n) s
$$;

create or replace function public.kc_league_row(d jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  cap constant bigint := 15000;
  j2 int := floor(extract(epoch from now() + interval '10 hours') / 86400);
  age int := j2 - 20788;   -- jours depuis le 01/12/2026, avant les premiers joueurs
  av jsonb := case when jsonb_typeof(d -> 'av') = 'object' then d -> 'av' else '{}'::jsonb end;
  xp bigint := public.kc_num(d, 'xp', cap * age);
begin
  return jsonb_build_object('v', 1, 'n', public.kc_name(d ->> 'n'),
    'av', jsonb_build_object(
      'hat', case when av ->> 'hat' ~ '^[a-z]{1,16}$' then av ->> 'hat' else 'casquette' end,
      'hc', case when av ->> 'hc' ~ '^#[0-9a-fA-F]{6}$' then av ->> 'hc' else '#ff4d97' end,
      'bg', case when av ->> 'bg' ~ '^#[0-9a-fA-F]{6}$' then av ->> 'bg' else '#2f6fc4' end,
      'vest', case when av -> 'vest' = '0'::jsonb then 0 else 1 end,
      'scarf', public.kc_num(av, 'scarf', 1), 'bag', public.kc_num(av, 'bag', 1)),
    'xp', xp, 'lv', floor((sqrt(9 + xp / 12.5) - 1) / 2)::int,
    'st', public.kc_num(d, 'st', age), 'sl', public.kc_num(d, 'sl', j2), 'best', public.kc_num(d, 'best', age),
    'sol', public.kc_num(d, 'sol', 4000), 'zone', public.kc_num(d, 'zone', 4000), 'bd', public.kc_num(d, 'bd', age / 28 + 1),
    'pal', public.kc_num(d, 'pal', age));
end $$;

create or replace function public.kc_league_check() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.data := public.kc_league_row(new.data);
  new.updated_at := clock_timestamp();
  return new;
end $$;
drop trigger if exists league_stamp on public.league;
create trigger league_stamp before insert or update on public.league
  for each row execute function public.kc_league_check();
-- les lignes d'avant le 24/12/2026 (elles portent « id ») sont relues une fois, sans changer leur date
alter table public.league disable trigger league_stamp;
update public.league set data = public.kc_league_row(data) where data ? 'id';
alter table public.league enable trigger league_stamp;

-- Les communes : de quoi juger une réponse (le point, la distance au bord le plus lointain en km, le nom simplifié comme dans le jeu).
create table if not exists public.communes (
  code text primary key,
  x integer not null,
  y integer not null,
  r real not null,
  nom text not null
);
alter table public.communes enable row level security;
revoke all on public.communes from public, anon, authenticated;

-- Les points de chacun : la semaine en cours (pts), la dernière semaine jouée avant (ppts), et de quoi freiner les robots.
create table if not exists public.points (
  uid uuid primary key references auth.users (id) on delete cascade,
  wk integer not null,
  pts integer not null default 0,
  pw integer not null default 0,
  ppts integer not null default 0,
  jour integer not null,
  bonnes integer not null default 0,        -- réponses payées aujourd'hui
  vues jsonb not null default '{}',         -- communes payées aujourd'hui, et combien de fois
  jetons real not null default 10,          -- une question toutes les 2 secondes, 10 d'avance au plus
  vu_le timestamptz not null default clock_timestamp()
);
alter table public.points enable row level security;
revoke all on public.points from public, anon, authenticated;
alter table public.points add column if not exists boostees integer not null default 0;   -- réponses payées aujourd'hui avec un booster

-- Le jour de jeu (il tourne à 4 h, heure de Paris) ; la semaine de jeu porte le numéro de son lundi.
create or replace function public.kc_day() returns integer
language sql stable set search_path = '' as $$
  select ((now() at time zone 'Europe/Paris') - interval '4 hours')::date - date '1970-01-01'
$$;

-- Nombre de lettres à changer pour passer de a à b (3 veut dire 3 ou plus).
create or replace function public.kc_lev(a text, b text) returns integer
language plpgsql immutable set search_path = '' as $$
declare
  m int := length(a);
  n int := length(b);
  p int[];
  q int[];
begin
  if abs(m - n) > 2 or m > 60 or n > 60 then return 3; end if;
  p := array(select generate_series(0, n));
  for i in 1..m loop
    q := array[i];
    for j in 1..n loop
      q := q || least(p[j + 1] + 1, q[j] + 1, p[j] + case when substr(a, i, 1) = substr(b, j, 1) then 0 else 1 end);
    end loop;
    p := q;
  end loop;
  return least(p[n + 1], 3);
end $$;

-- Une réponse est-elle juste ? 2 : juste, 1 : tout près (vaut un essai raté), 0 : fausse.
--   carte : l'endroit touché, « x;y » ; choix : le code de la commune choisie ; nom : le nom écrit ; dep : le numéro du département.
create or replace function public.kc_judge(p_code text, p_type text, p_rep text) returns integer
language plpgsql stable set search_path = '' as $$
declare
  c public.communes;
  d double precision;
begin
  select * into c from public.communes k where k.code = p_code;
  if not found or p_rep is null or length(p_rep) > 80 then return 0; end if;
  case p_type
    when 'carte' then
      if p_rep !~ '^\d{1,6};\d{1,6}$' then return 0; end if;
      d := sqrt(power(split_part(p_rep, ';', 1)::float8 - c.x, 2) + power(split_part(p_rep, ';', 2)::float8 - c.y, 2))
        * 40075.017 / 262144 / cosh(pi() * (1 - 2 * c.y / 262144.0::float8));
      return case when d <= greatest(c.r + 1, 10) then 2 when d <= 30 then 1 else 0 end;   -- carte très dézoomée : le jeu tolère autant
    when 'choix' then
      return case when p_rep = c.code then 2 else 0 end;
    when 'nom' then
      return case when public.kc_lev(lower(p_rep), c.nom) <= case when length(c.nom) < 6 then 0 when length(c.nom) < 12 then 1 else 2 end then 2 else 0 end;
    when 'dep' then
      return case when p_rep = case when c.code like '97%' then left(c.code, 3) else left(c.code, 2) end then 2 else 0 end;
    else return 0;
  end case;
end $$;

-- Ses points : semaine en cours (w), semaines comptées (wk, wx, pw, px).
create or replace function public.kc_points_of(p_uid uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('w', j - (j + 3) % 7, 'wk', coalesce(p.wk, 0), 'wx', coalesce(p.pts, 0), 'pw', coalesce(p.pw, 0), 'px', coalesce(p.ppts, 0), 'bo', 1)   -- bo : les boosters comptent
  from (select public.kc_day() j) d left join public.points p on p.uid = p_uid
$$;

-- Le joueur vient de répondre à une question : le serveur juge et compte. 10 points du premier coup, 5 avec une erreur ou un indice, 3 au-delà ;
-- fois le booster en cours (×1,5, ×2 ou ×3), pour 200 bonnes réponses par jour. Le booster est annoncé par le jeu, le serveur ne fait que le limiter.
-- Au plus une question toutes les 2 secondes, 3 fois la même commune et 600 bonnes réponses par jour.
drop function if exists public.kc_answer(text, text, text, integer);   -- celle d'avant les boosters
create or replace function public.kc_answer(p_code text, p_type text, p_rep text, p_miss integer default 0, p_mul numeric default 1) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  j int := public.kc_day();
  w int := j - (j + 3) % 7;
  s public.points;
  ok int;
  miss int := greatest(coalesce(p_miss, 0), 0);
  mul numeric := case when p_mul in (1.5, 2, 3) then p_mul else 1 end;
  gain int := 0;
begin
  if me is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  insert into public.points (uid, wk, jour) values (me, w, j) on conflict (uid) do nothing;
  select * into s from public.points p where p.uid = me for update;
  if s.wk <> w then
    if s.pts > 0 then s.pw := s.wk; s.ppts := s.pts; end if;
    s.wk := w; s.pts := 0;
  end if;
  if s.jour <> j then s.jour := j; s.bonnes := 0; s.boostees := 0; s.vues := '{}'; end if;
  s.jetons := least(10, s.jetons + extract(epoch from clock_timestamp() - s.vu_le) / 2.0);
  s.vu_le := clock_timestamp();
  if s.jetons >= 1 then
    s.jetons := s.jetons - 1;
    ok := public.kc_judge(p_code, p_type, p_rep);
    if ok > 0 and s.bonnes < 600 and coalesce((s.vues ->> p_code)::int, 0) < 3 then
      if ok = 1 then miss := greatest(miss, 1); end if;
      if s.boostees >= 200 then mul := 1; end if;
      if mul > 1 then s.boostees := s.boostees + 1; end if;
      gain := round(case when miss = 0 then 10 when miss = 1 then 5 else 3 end * mul);
      s.pts := s.pts + gain; s.bonnes := s.bonnes + 1;
      s.vues := s.vues || jsonb_build_object(p_code, coalesce((s.vues ->> p_code)::int, 0) + 1);
    end if;
  end if;
  update public.points p set wk = s.wk, pts = s.pts, pw = s.pw, ppts = s.ppts, jour = s.jour, bonnes = s.bonnes, boostees = s.boostees, vues = s.vues,
    jetons = s.jetons, vu_le = s.vu_le where p.uid = me;
  return public.kc_points_of(me) || jsonb_build_object('gain', gain, 'mul', case when gain > 0 then mul else 1 end);
end $$;

-- Les joueurs actifs ces 5 dernières semaines qui ont choisi un pseudo, avec les points comptés par le serveur ; et toujours soi-même.
-- L'identifiant du compte n'est donné qu'à son propriétaire : les autres reçoivent un identifiant qui ne sert que dans la ligue.
drop function if exists public.kc_league();
create function public.kc_league()
returns table (uid uuid, data jsonb, updated_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select me.id, coalesce((select l.data from public.league l where l.uid = me.id), '{"v": 1, "n": ""}'::jsonb) || public.kc_points_of(me.id), date_trunc('day', now())
  from (select auth.uid() id) me where me.id is not null
  union all
  (select md5('ligue:' || l.uid::text)::uuid, l.data || public.kc_points_of(l.uid), date_trunc('day', l.updated_at)
  from public.league l
  where (select auth.uid()) is not null and l.uid <> (select auth.uid())
    and l.updated_at > now() - interval '35 days' and l.data ->> 'n' <> ''
  order by l.updated_at desc
  limit 500)
$$;

-- Remplit la table des communes depuis le site, si elle ne l'est pas déjà avec cette version. L'empreinte garantit que c'est bien notre fichier.
create or replace function public.kc_communes_load() returns text
language plpgsql set search_path = '' as $$
declare
  empreinte constant text := 'ba845dc4e0c056ed9d6ec5e76e4166d1';
  txt text;
  n int;
  avait boolean := exists (select 1 from pg_catalog.pg_extension where extname = 'http');
begin
  if obj_description('public.communes'::regclass, 'pg_class') = empreinte then return 'communes déjà à jour'; end if;
  create extension if not exists http with schema extensions;
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '30000');
  select r.content into txt from extensions.http_get('https://oukce.fr/fr/juge.txt') r where r.status = 200;
  if txt is null or md5(convert_to(txt, 'UTF8')) <> empreinte then
    raise exception 'le fichier des communes n''est pas (encore) sur le site, ou ce n''est pas la bonne version';
  end if;
  delete from public.communes;
  insert into public.communes (code, x, y, r, nom)
    select split_part(l, ';', 1), split_part(l, ';', 2)::int, split_part(l, ';', 3)::int, split_part(l, ';', 4)::real, split_part(l, ';', 5)
    from regexp_split_to_table(txt, E'\n') l;
  get diagnostics n = row_count;
  if not avait then drop extension if exists http; end if;   -- n'a servi qu'ici
  execute format('comment on table public.communes is %L', empreinte);
  return n || ' communes chargées';
end $$;

-- Enregistrer sa propre ligne de ligue. Sans pseudo, on n'est pas dans la ligue : la ligne est effacée.
create or replace function public.kc_league_set(p_data jsonb) returns timestamptz
language plpgsql security invoker set search_path = '' as $$
declare
  t timestamptz;
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if public.kc_name(p_data ->> 'n') = '' then
    delete from public.league l where l.uid = auth.uid();
    return clock_timestamp();
  end if;
  insert into public.league as l (uid, data) values (auth.uid(), p_data)
  on conflict (uid) do update set data = excluded.data
  returning l.updated_at into t;
  return t;
end $$;

-- Temps de trajet depuis les communes choisies par le joueur : gardés pour ses autres appareils, lus par lui seul.
create table if not exists public.trajets (
  uid uuid not null default auth.uid() references auth.users (id) on delete cascade,
  origine text not null check (origine ~ '^([0-9]{2}|2[AB])[0-9]{3}$'),
  data jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) < 400000),
  created_at timestamptz not null default now(),
  primary key (uid, origine)
);
-- 24/12/2026 : avant, ces lignes étaient lues par tous les joueurs, avec le compte qui les avait créées. Chacune revient à ce compte.
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'trajets' and column_name = 'created_by') then
    drop policy if exists "trajets: tous les joueurs lisent" on public.trajets;
    drop policy if exists "trajets: ajouter les siens" on public.trajets;
    delete from public.trajets where created_by is null;
    alter table public.trajets drop constraint if exists trajets_created_by_fkey;
    alter table public.trajets drop constraint if exists trajets_pkey;
    alter table public.trajets rename column created_by to uid;
    alter table public.trajets alter column uid set not null;
    alter table public.trajets add constraint trajets_pkey primary key (uid, origine);
    alter table public.trajets add constraint trajets_uid_fkey foreign key (uid) references auth.users (id) on delete cascade;
  end if;
end $$;
alter table public.trajets enable row level security;
drop policy if exists "trajets: les siens" on public.trajets;
create policy "trajets: les siens" on public.trajets for all to authenticated
  using (uid = (select auth.uid())) with check (uid = (select auth.uid()));
revoke all on public.trajets from public, anon, authenticated;
grant select, insert, update, delete on public.trajets to authenticated;
-- 26/12/2026 : 5 communes de départ par compte au plus, même pour qui écrit dans la table sans passer par l'appli (un seul compte pouvait remplir la base).
create or replace function public.kc_trajets_max() returns trigger
language plpgsql set search_path = '' as $$
begin
  delete from public.trajets t using (
    select x.uid, x.origine, row_number() over (partition by x.uid order by x.created_at desc, x.origine) rang
    from public.trajets x where x.uid in (select n.uid from nouveaux n)) v
  where v.rang > 5 and t.uid = v.uid and t.origine = v.origine;
  return null;
end $$;
revoke execute on function public.kc_trajets_max() from public, anon, authenticated;
drop trigger if exists trajets_max on public.trajets;
create trigger trajets_max after insert on public.trajets
  referencing new table as nouveaux for each statement execute function public.kc_trajets_max();

create or replace function public.kc_trajet(p_origine text) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select t.data from public.trajets t where t.uid = (select auth.uid()) and t.origine = p_origine
$$;

-- On garde les 5 dernières communes de départ de chacun.
create or replace function public.kc_trajet_put(p_origine text, p_data jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  insert into public.trajets as t (uid, origine, data, created_at) values (auth.uid(), p_origine, p_data, clock_timestamp())
  on conflict (uid, origine) do update set data = excluded.data, created_at = excluded.created_at;
  delete from public.trajets t where t.uid = auth.uid() and t.origine not in
    (select x.origine from public.trajets x where x.uid = auth.uid() order by x.created_at desc limit 5);
end $$;

-- Tout ce que le serveur garde sur soi, dans un seul document (droits d'accès et à la portabilité).
create or replace function public.kc_export() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  return jsonb_build_object(
    'compte', (select jsonb_build_object('identifiant', u.id, 'email', u.email, 'cree_le', u.created_at, 'derniere_connexion', u.last_sign_in_at) from auth.users u where u.id = me),
    'progression', (select coalesce(jsonb_object_agg(d.path, jsonb_build_object('enregistre_le', d.updated_at, 'contenu', d.data)), '{}'::jsonb) from public.docs d where d.uid = me),
    'ligue', (select jsonb_build_object('enregistre_le', l.updated_at, 'contenu', l.data) from public.league l where l.uid = me),
    'connexions', (select coalesce(jsonb_agg(jsonb_build_object('ouverte_le', s.created_at, 'derniere_utilisation', s.updated_at, 'adresse_ip', s.ip, 'appareil', s.user_agent) order by s.created_at), '[]'::jsonb) from auth.sessions s where s.user_id = me),
    'points', (select to_jsonb(p) - 'uid' from public.points p where p.uid = me),
    'trajets', (select coalesce(jsonb_object_agg(t.origine, jsonb_build_object('enregistre_le', t.created_at, 'contenu', t.data)), '{}'::jsonb) from public.trajets t where t.uid = me));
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

-- Les comptes qui n'ont servi à rien depuis 10 ans (ni connexion, ni partie enregistrée) sont effacés, avec toutes leurs données.
-- L'adresse IP et le type d'appareil des connexions inutilisées depuis 6 mois sont effacés aussi ; la connexion, elle, reste valable.
create or replace function public.kc_purge() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  delete from auth.users u
  where greatest(u.created_at, u.last_sign_in_at) < now() - interval '10 years'
    and not exists (select 1 from public.docs d where d.uid = u.id and d.updated_at >= now() - interval '10 years')
    and not exists (select 1 from public.league l where l.uid = u.id and l.updated_at >= now() - interval '10 years');
  get diagnostics n = row_count;
  update auth.sessions s set ip = null, user_agent = null
  where (s.ip is not null or s.user_agent is not null)
    and greatest(s.created_at, s.updated_at, s.refreshed_at at time zone 'UTC') < now() - interval '6 months';
  return n;
end $$;
-- chaque lundi à 3 h 20 ; relancer ce script remplace la tâche déjà programmée, elle ne se double pas (extension pg_cron de Supabase ; sans elle, le reste marche quand même)
do $$
begin
  create extension if not exists pg_cron;
  perform cron.schedule('oukce-comptes-inactifs', '20 3 * * 1', 'select public.kc_purge()');
exception when others then
  raise warning 'La suppression des comptes inactifs n''est pas programmée : %', sqlerrm;
end $$;

-- Qui peut appeler quoi : les visiteurs sans compte rien, les joueurs connectés seulement les fonctions de l'appli.
revoke execute on function public.kc_merge(jsonb, jsonb), public.kc_pull(jsonb),
  public.kc_set(text, jsonb), public.kc_patch(text, jsonb), public.kc_league(), public.kc_league_set(jsonb),
  public.kc_trajet(text), public.kc_trajet_put(text, jsonb), public.kc_export(), public.kc_delete_me(),
  public.kc_num(jsonb, text, numeric), public.kc_name(text), public.kc_league_row(jsonb),
  public.kc_answer(text, text, text, integer, numeric), public.kc_judge(text, text, text), public.kc_lev(text, text), public.kc_day(),
  public.kc_points_of(uuid), public.kc_communes_load(),
  public.kc_stamp(), public.kc_league_check(), public.kc_purge() from public, anon, authenticated;
grant execute on function public.kc_merge(jsonb, jsonb), public.kc_pull(jsonb),
  public.kc_set(text, jsonb), public.kc_patch(text, jsonb), public.kc_league(), public.kc_league_set(jsonb),
  public.kc_trajet(text), public.kc_trajet_put(text, jsonb), public.kc_export(), public.kc_delete_me(),
  public.kc_num(jsonb, text, numeric), public.kc_name(text), public.kc_league_row(jsonb),
  public.kc_answer(text, text, text, integer, numeric) to authenticated;

-- Une fonction de service ajoutée par Supabase (elle protège les nouvelles tables) : personne n'a à l'appeler.
do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
exception when others then
  raise warning 'rls_auto_enable : %', sqlerrm;
end $$;

-- Les communes, en dernier : si le fichier n'est pas encore sur le site, tout le reste est fait, et il suffit de relancer ce script après.
-- Le résultat s'affiche sous la requête.
create or replace function public.kc_setup_end() returns text
language plpgsql set search_path = '' as $$
begin
  return 'C''est fait : ' || public.kc_communes_load();
exception when others then
  return 'Règles en place. Communes pas encore chargées, la ligue ne compte pas de points : ' || sqlerrm;
end $$;
revoke execute on function public.kc_setup_end() from public, anon, authenticated;
select public.kc_setup_end() as resultat;

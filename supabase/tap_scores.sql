-- ============================================================
--  TURBO RUNNER / Telegram Mini App
--  Таблица рейтинга игроков: public.tap_scores
--
--  Куда вставлять: Supabase → SQL Editor → New query → Run.
--  Скрипт можно запускать повторно: таблица, индекс и функция
--  создаются/обновляются безопасно.
--
--  Схема рассчитана на доступ через server.py (service_role):
--  секретный ключ хранится только в .env на сервере, а браузер
--  работает с рейтингом через /api/leaderboard и /api/score.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Таблица: одна строка = один игрок Telegram (по telegram_id)
-- ------------------------------------------------------------
create table if not exists public.tap_scores (
  id          bigint      generated always as identity primary key,
  telegram_id bigint      not null,
  name        text        not null default 'Игрок',
  score       integer     not null default 0,
  distance    integer     not null default 0,
  coins       integer     not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),

  constraint tap_scores_telegram_id_key        unique (telegram_id),
  constraint tap_scores_telegram_id_positive   check (telegram_id > 0),
  constraint tap_scores_name_length            check (char_length(btrim(name)) between 1 and 64),
  constraint tap_scores_score_non_negative     check (score >= 0),
  constraint tap_scores_distance_non_negative  check (distance >= 0),
  constraint tap_scores_coins_non_negative     check (coins >= 0)
);

-- Совместимость с самой первой версией таблицы (без этих колонок)
alter table public.tap_scores add column if not exists distance   integer     not null default 0;
alter table public.tap_scores add column if not exists coins      integer     not null default 0;
alter table public.tap_scores add column if not exists updated_at timestamptz not null default now();

comment on table  public.tap_scores             is 'Лучшие результаты игроков TURBO RUNNER (одна строка на telegram_id)';
comment on column public.tap_scores.id          is 'Автоматический ID строки (identity), вручную не задаётся';
comment on column public.tap_scores.telegram_id is 'Уникальный ID пользователя Telegram (user.id из initData)';
comment on column public.tap_scores.name        is 'Отображаемое имя игрока (1–64 символа)';
comment on column public.tap_scores.score       is 'Лучший счёт: floor(distance) + coins * 10';
comment on column public.tap_scores.distance    is 'Дистанция лучшего заезда в метрах (целое >= 0)';
comment on column public.tap_scores.coins       is 'Собрано монет в лучшем заезде (целое >= 0)';
comment on column public.tap_scores.created_at  is 'Когда игрок впервые попал в таблицу (UTC)';
comment on column public.tap_scores.updated_at  is 'Когда запись последний раз обновлялась (UTC)';

-- ------------------------------------------------------------
-- 2. Индекс под таблицу лидеров: топ по очкам, при равенстве — кто раньше
-- ------------------------------------------------------------
create index if not exists tap_scores_leaderboard_idx
  on public.tap_scores (score desc, created_at asc);

-- ------------------------------------------------------------
-- 3. RLS и права: браузер напрямую таблицу не читает и не пишет
--    (доступ только у сервера через service_role).
-- ------------------------------------------------------------
alter table public.tap_scores enable row level security;

revoke all on table public.tap_scores from public, anon, authenticated;
grant select, insert, update, delete on table public.tap_scores to service_role;

-- ------------------------------------------------------------
-- 4. Функция регистрации/обновления результата по telegram_id.
--    Вызывает только сервер (service_role); ключ в браузер не попадает.
--
--    Если игрока ещё нет — строка создаётся.
--    Если есть — имя обновляется, а лучший результат сохраняется:
--      * счёт не уменьшается (greatest);
--      * distance/coins берутся из заезда с большим счётом;
--      * updated_at обновляется при каждой записи.
-- ------------------------------------------------------------
drop function if exists public.submit_tap_score(bigint, text, integer);

create or replace function public.submit_tap_score(
  p_telegram_id bigint,
  p_name        text,
  p_score       integer,
  p_distance    integer default 0,
  p_coins       integer default 0
)
returns public.tap_scores
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_row  public.tap_scores;
begin
  if p_telegram_id is null or p_telegram_id <= 0 then
    raise exception 'Некорректный telegram_id' using errcode = '22023';
  end if;
  if p_score is null or p_score < 0 then
    raise exception 'Счёт должен быть целым неотрицательным числом' using errcode = '22023';
  end if;
  if p_distance is null or p_distance < 0 or p_coins is null or p_coins < 0 then
    raise exception 'Дистанция и монеты должны быть неотрицательными' using errcode = '22023';
  end if;

  v_name := left(coalesce(nullif(btrim(p_name), ''), 'Игрок'), 64);

  insert into public.tap_scores as t (telegram_id, name, score, distance, coins)
  values (p_telegram_id, v_name, p_score, p_distance, p_coins)
  on conflict (telegram_id) do update
    set name       = excluded.name,
        score      = greatest(t.score, excluded.score),
        distance   = case when excluded.score > t.score then excluded.distance else t.distance end,
        coins      = case when excluded.score > t.score then excluded.coins else t.coins end,
        updated_at = now()
  returning t.* into v_row;

  return v_row;
end;
$$;

revoke all on function public.submit_tap_score(bigint, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.submit_tap_score(bigint, text, integer, integer, integer)
  to service_role;

-- ------------------------------------------------------------
-- Пример запроса таблицы лидеров (выполняет сервер):
--   select name, score, distance
--   from public.tap_scores
--   order by score desc, created_at asc
--   limit 10;
-- ------------------------------------------------------------

-- ============================================================
--  TURBO RUNNER / Telegram Mini App
--  Таблица рейтинга игроков: public.tap_scores
--
--  Где выполнять: Supabase → SQL Editor → New query → Run.
--  Скрипт можно запускать повторно: таблица, индекс и функция
--  создаются только если их ещё нет / пересоздаются безопасно.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Таблица: одна строка = один игрок Telegram (по telegram_id)
-- ------------------------------------------------------------
create table if not exists public.tap_scores (
  id          bigint      generated always as identity primary key,
  telegram_id bigint      not null,
  name        text        not null default 'Игрок',
  score       integer     not null default 0,
  created_at  timestamptz not null default now(),

  constraint tap_scores_telegram_id_key       unique (telegram_id),
  constraint tap_scores_telegram_id_positive  check (telegram_id > 0),
  constraint tap_scores_name_length           check (char_length(btrim(name)) between 1 and 64),
  constraint tap_scores_score_non_negative    check (score >= 0)
);

comment on table  public.tap_scores             is 'Лучшие результаты игроков Telegram-мини-приложения (одна строка на игрока)';
comment on column public.tap_scores.id          is 'Автоматический ID строки (identity), вручную не задаётся';
comment on column public.tap_scores.telegram_id is 'Уникальный ID пользователя Telegram (initDataUnsafe.user.id)';
comment on column public.tap_scores.name        is 'Отображаемое имя игрока (1–64 символа)';
comment on column public.tap_scores.score       is 'Лучший счёт игрока, целое число >= 0';
comment on column public.tap_scores.created_at  is 'Дата и время регистрации игрока в таблице (UTC)';

-- ------------------------------------------------------------
-- 2. Индекс под таблицу лидеров: сортировка по очкам, затем по дате
-- ------------------------------------------------------------
create index if not exists tap_scores_leaderboard_idx
  on public.tap_scores (score desc, created_at asc);

-- ------------------------------------------------------------
-- 3. RLS: включаем построчную защиту
-- ------------------------------------------------------------
alter table public.tap_scores enable row level security;

-- Чтение разрешено всем клиентам мини-приложения (для рейтинга).
drop policy if exists "tap_scores_public_read" on public.tap_scores;
create policy "tap_scores_public_read"
  on public.tap_scores
  for select
  to anon, authenticated
  using (true);

-- Прямая запись в таблицу из браузера запрещена: только чтение.
revoke all on table public.tap_scores from anon, authenticated;
grant select on table public.tap_scores to anon, authenticated;

-- ------------------------------------------------------------
-- 4. Функция отправки результата (регистрация / обновление рекорда)
--    Вызов из мини-приложения:
--      supabase.rpc('submit_tap_score', {
--        p_telegram_id: user.id,
--        p_name: user.first_name,
--        p_score: score
--      })
--
--    Если игрока ещё нет — строка создаётся.
--    Если есть — имя обновляется, а score сохраняется только
--    больший (рекорд не уменьшается).
-- ------------------------------------------------------------
create or replace function public.submit_tap_score(
  p_telegram_id bigint,
  p_name        text,
  p_score       integer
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

  v_name := coalesce(nullif(btrim(p_name), ''), 'Игрок');
  v_name := left(v_name, 64);

  insert into public.tap_scores as t (telegram_id, name, score)
  values (p_telegram_id, v_name, p_score)
  on conflict (telegram_id) do update
    set name  = excluded.name,
        score = greatest(t.score, excluded.score)
  returning t.* into v_row;

  return v_row;
end;
$$;

revoke all on function public.submit_tap_score(bigint, text, integer) from public;
grant execute on function public.submit_tap_score(bigint, text, integer) to anon, authenticated;

-- ВАЖНО ПРО БЕЗОПАСНОСТЬ:
-- Эта функция НЕ проверяет подпись Telegram initData, поэтому клиент
-- теоретически может передать чужой telegram_id или любой score.
-- Для продакшена: проверяйте initData (HMAC-SHA256 с токеном бота)
-- в Supabase Edge Function и вызывайте запись из неё под service_role.
-- Тогда выполните:
--   revoke execute on function public.submit_tap_score(bigint, text, integer) from anon, authenticated;
--   grant  execute on function public.submit_tap_score(bigint, text, integer) to service_role;

-- ------------------------------------------------------------
-- Пример запроса таблицы лидеров:
--   select name, score, created_at
--   from public.tap_scores
--   order by score desc, created_at asc
--   limit 50;
-- ------------------------------------------------------------

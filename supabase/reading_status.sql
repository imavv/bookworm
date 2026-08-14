-- Reading status flag for books: 'reading' (default) or 'read'.
-- One-way in the UI — a book can be marked finished, not un-finished —
-- but the column itself is a plain text flag, so the constraint is only
-- on the two legal values, not on the direction of travel.
-- Safe to re-run.

alter table public.books
  add column if not exists reading_status text not null default 'reading';

-- Existing rows predate the column and inherit the default, which is what
-- we want: everything already on the shelf counts as still being read.

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'books_reading_status_check'
  ) then
    alter table public.books
      add constraint books_reading_status_check
      check (reading_status in ('reading', 'read'));
  end if;
end $$;

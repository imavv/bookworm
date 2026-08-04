-- Visualize feature: Locations (map pins) + Timeline events.
-- Both are children of `books` and inherit ownership through the parent book,
-- mirroring the RLS pattern used by voice_entries / type_entries.
-- Safe to re-run: guarded with IF NOT EXISTS / idempotent policy drops.

-- ============================================================
-- Locations (map pins)
-- ============================================================
create table if not exists public.locations (
  id uuid primary key default gen_random_uuid(),
  book_id uuid not null references public.books(id) on delete cascade,
  lat double precision not null,
  lng double precision not null,
  name text not null,
  description text,
  created_at timestamptz not null default now()
);

create index if not exists locations_book_id_idx on public.locations(book_id);

-- Image carousel: up to 5 Wikimedia Commons image links per location,
-- stored as [{ "url": "...", "title": "..." }, ...]. URLs only — never
-- image files — to stay light on the Supabase free tier.
alter table public.locations
  add column if not exists images jsonb not null default '[]'::jsonb;

alter table public.locations enable row level security;

drop policy if exists "own locations" on public.locations;
create policy "own locations" on public.locations for all
  using (exists (select 1 from public.books b where b.id = book_id and b.user_id = auth.uid()))
  with check (exists (select 1 from public.books b where b.id = book_id and b.user_id = auth.uid()));

-- ============================================================
-- Timeline events
-- ============================================================
create table if not exists public.timeline_events (
  id uuid primary key default gen_random_uuid(),
  book_id uuid not null references public.books(id) on delete cascade,
  year integer not null,          -- negative allowed for BC
  month integer,                  -- optional (1-12)
  day integer,                    -- optional (1-31)
  name text not null,
  description text,
  created_at timestamptz not null default now()
);

create index if not exists timeline_events_book_id_idx on public.timeline_events(book_id);

alter table public.timeline_events enable row level security;

drop policy if exists "own timeline" on public.timeline_events;
create policy "own timeline" on public.timeline_events for all
  using (exists (select 1 from public.books b where b.id = book_id and b.user_id = auth.uid()))
  with check (exists (select 1 from public.books b where b.id = book_id and b.user_id = auth.uid()));

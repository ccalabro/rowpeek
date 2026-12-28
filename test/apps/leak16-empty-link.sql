-- expect public.notes leaking read
create table categories (id uuid primary key default gen_random_uuid(), name text not null); alter table categories enable row level security;
create table notes (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, category_id uuid references categories(id), body text not null);
alter table notes enable row level security;
create policy "own read" on notes for select using (user_id = auth.uid());
create policy "own add" on notes for insert with check (user_id = auth.uid());
create policy "own change" on notes for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on notes for delete using (user_id = auth.uid());
create policy a on notes for select using (category_id is null);

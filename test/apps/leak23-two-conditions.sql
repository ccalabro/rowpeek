-- expect public.cases leaking read
create table cases (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, state text not null default 'new', urgent boolean not null default false);
alter table cases enable row level security;
create policy "own read" on cases for select using (user_id = auth.uid());
create policy "own add" on cases for insert with check (user_id = auth.uid());
create policy "own change" on cases for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on cases for delete using (user_id = auth.uid());
create policy q on cases for select using (state = 'open' and urgent);

-- expect public.events protected
create table events (id uuid not null default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, at timestamptz not null default now(), primary key (id, at)) partition by range (at);
create table events_all partition of events for values from ('2000-01-01') to ('2100-01-01');
alter table events enable row level security;
create policy "own read" on events for select using (user_id = auth.uid());
create policy "own add" on events for insert with check (user_id = auth.uid());
create policy "own change" on events for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on events for delete using (user_id = auth.uid());

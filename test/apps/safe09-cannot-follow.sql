-- expect public.tickets protected
-- expect public.urgent not tested
-- expect public.labels not tested
create table tickets (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, subject text not null, priority int not null default 1);
alter table tickets enable row level security;
create policy "own read" on tickets for select using (user_id = auth.uid());
create policy "own add" on tickets for insert with check (user_id = auth.uid());
create policy "own change" on tickets for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on tickets for delete using (user_id = auth.uid());
create view urgent as select * from tickets where user_id = auth.uid() or priority > 3;
revoke insert, update, delete on urgent from anon, authenticated;
create table labels (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, tags text[]);
alter table labels enable row level security;
create policy "own read" on labels for select using (user_id = auth.uid());
create policy "own add" on labels for insert with check (user_id = auth.uid());
create policy "own change" on labels for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on labels for delete using (user_id = auth.uid());
create policy t on labels for select using ('shared' = any (tags));

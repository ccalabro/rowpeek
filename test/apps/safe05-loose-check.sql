-- expect public.links protected
create table links (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), url text not null);
alter table links enable row level security;
create policy "read" on links for select using (user_id = auth.uid());
create policy "ins" on links for insert with check (user_id = auth.uid());
create policy "upd" on links for update using (user_id = auth.uid()) with check (true);
create policy "del" on links for delete using (user_id = auth.uid());

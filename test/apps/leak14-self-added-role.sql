-- expect public.reports leaking read,delete
create table user_roles (user_id uuid not null references auth.users(id) on delete cascade, role text not null check (role in ('admin','member')), primary key (user_id, role));
alter table user_roles enable row level security;
create policy s on user_roles for select using (user_id = auth.uid());
create policy i on user_roles for insert with check (user_id = auth.uid());
create function has_role(r text) returns boolean language sql security definer stable set search_path = public as $$ select exists (select 1 from user_roles where user_id = auth.uid() and role = r) $$;
create table reports (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, body text not null);
alter table reports enable row level security;
create policy "own read" on reports for select using (user_id = auth.uid());
create policy "own add" on reports for insert with check (user_id = auth.uid());
create policy "own change" on reports for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on reports for delete using (user_id = auth.uid());
create policy a on reports for select using (has_role('admin'));
create policy b on reports for delete using (has_role('admin'));

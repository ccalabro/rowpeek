-- expect public.invoices protected
-- expect public.reports protected
-- expect public.profiles protected
create table admins (user_id uuid primary key references auth.users(id) on delete cascade);
alter table admins enable row level security;
create table user_roles (user_id uuid not null references auth.users(id) on delete cascade, role text not null check (role in ('admin','member')), primary key (user_id, role));
alter table user_roles enable row level security;
create policy s on user_roles for select using (user_id = auth.uid());
create table profiles (id uuid primary key references auth.users(id) on delete cascade, name text, role text not null default 'member');
alter table profiles enable row level security;
create policy "own read" on profiles for select using (id = auth.uid());
create policy "own add" on profiles for insert with check (id = auth.uid());
create policy "own change" on profiles for update using (id = auth.uid()) with check (id = auth.uid());
create policy "own delete" on profiles for delete using (id = auth.uid());
revoke update, insert on profiles from anon, authenticated; grant update (name), insert (id, name) on profiles to authenticated;
create table invoices (id uuid primary key default gen_random_uuid(), user_id uuid not null references profiles(id) on delete cascade, amount int not null);
alter table invoices enable row level security;
create policy "own read" on invoices for select using (user_id = auth.uid());
create policy "own add" on invoices for insert with check (user_id = auth.uid());
create policy "own change" on invoices for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on invoices for delete using (user_id = auth.uid());
create policy admins on invoices for select using (exists (select 1 from profiles p where p.id = auth.uid() and p.role = 'admin'));
create function is_admin() returns boolean language sql security definer stable set search_path = public as $$ select exists (select 1 from admins where user_id = auth.uid()) or exists (select 1 from user_roles where user_id = auth.uid() and role = 'admin') $$;
create table reports (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, body text not null);
alter table reports enable row level security;
create policy "own read" on reports for select using (user_id = auth.uid());
create policy "own add" on reports for insert with check (user_id = auth.uid());
create policy "own change" on reports for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on reports for delete using (user_id = auth.uid());
create policy a on reports for all using (is_admin());

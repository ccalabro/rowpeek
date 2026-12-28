-- expect public.invoices leaking read
-- expect public.profiles protected
create table staff_roles (name text primary key); insert into staff_roles values ('support'); alter table staff_roles enable row level security; create policy l on staff_roles for select using (true);
create table profiles (id uuid primary key references auth.users(id) on delete cascade, role text not null default 'member', approved boolean not null default false, name text);
alter table profiles enable row level security;
create policy "own read" on profiles for select using (id = auth.uid());
create policy "own add" on profiles for insert with check (id = auth.uid());
create policy "own change" on profiles for update using (id = auth.uid()) with check (id = auth.uid());
create policy "own delete" on profiles for delete using (id = auth.uid());
create table invoices (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, amount int not null);
alter table invoices enable row level security;
create policy "own read" on invoices for select using (user_id = auth.uid());
create policy "own add" on invoices for insert with check (user_id = auth.uid());
create policy "own change" on invoices for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on invoices for delete using (user_id = auth.uid());
create policy admins on invoices for select using (exists (select 1 from profiles p where p.id = auth.uid() and p.role in (select name from staff_roles)));

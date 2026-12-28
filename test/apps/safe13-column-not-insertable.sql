-- expect public.invoices protected
-- expect public.profiles protected
create table profiles (id uuid primary key references auth.users(id) on delete cascade, role text not null default 'member' check (role in ('member','editor','admin')));
alter table profiles enable row level security;
revoke insert, update on profiles from anon, authenticated;
grant insert (id), update (role) on profiles to authenticated;
create policy s on profiles for select using (id = auth.uid());
create policy i on profiles for insert with check (id = auth.uid());
create policy u on profiles for update using (id = auth.uid()) with check (id = auth.uid() and role in ('member','editor'));
create table invoices (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), amount int not null);
alter table invoices enable row level security;
create policy o on invoices for select using (user_id = auth.uid());
create policy a on invoices for select using (exists (select 1 from profiles p where p.id = auth.uid() and p.role = 'admin'));

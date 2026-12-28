-- expect public.invoices protected
-- expect public.profiles protected
create table profiles (id uuid primary key references auth.users(id) on delete cascade, role text not null default 'member', approved boolean not null default false, name text);
alter table profiles enable row level security;
create policy s on profiles for select using (id = auth.uid());
create policy i on profiles for insert with check (id = auth.uid());
create function make_profile() returns trigger language plpgsql security definer as $$ begin insert into public.profiles (id) values (new.id); return new; end $$;
create trigger on_signup after insert on auth.users for each row execute function make_profile();
create table invoices (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, amount int not null);
alter table invoices enable row level security;
create policy "own read" on invoices for select using (user_id = auth.uid());
create policy "own add" on invoices for insert with check (user_id = auth.uid());
create policy "own change" on invoices for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on invoices for delete using (user_id = auth.uid());
create policy admins on invoices for select using (exists (select 1 from profiles p where p.id = auth.uid() and p.role = 'admin'));

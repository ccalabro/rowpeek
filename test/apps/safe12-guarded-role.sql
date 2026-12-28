-- expect public.invoices protected
-- expect public.profiles protected
create table profiles (id uuid primary key references auth.users(id) on delete cascade, role text not null default 'member', approved boolean not null default false, name text);
alter table profiles enable row level security;
create policy "own read" on profiles for select using (id = auth.uid());
create policy "own add" on profiles for insert with check (id = auth.uid());
create policy "own change" on profiles for update using (id = auth.uid()) with check (id = auth.uid());
create policy "own delete" on profiles for delete using (id = auth.uid());
create function guard() returns trigger language plpgsql as $$ begin if current_user = 'authenticated' then if tg_op = 'INSERT' then new.role = 'member'; else new.role = old.role; end if; end if; return new; end $$;
create trigger g before insert or update on profiles for each row execute function guard();
create table invoices (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, amount int not null);
alter table invoices enable row level security;
create policy "own read" on invoices for select using (user_id = auth.uid());
create policy "own add" on invoices for insert with check (user_id = auth.uid());
create policy "own change" on invoices for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on invoices for delete using (user_id = auth.uid());
create policy admins on invoices for select using (exists (select 1 from profiles p where p.id = auth.uid() and p.role = 'admin'));

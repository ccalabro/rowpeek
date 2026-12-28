-- expect public.profiles leaking read
create table profiles (id uuid primary key references auth.users(id) on delete cascade, username text unique, is_admin boolean not null default false);
create function make_profile() returns trigger language plpgsql security definer set search_path = public as $$ begin insert into profiles (id, username) values (new.id, new.email); return new; end $$;
create trigger on_signup after insert on auth.users for each row execute function make_profile();
create function is_admin() returns boolean language sql security definer stable set search_path = public as $$ select coalesce((select is_admin from profiles where id = auth.uid()), false) $$;
alter table profiles enable row level security;
create policy s on profiles for select using (id = auth.uid() or is_admin());
create policy u on profiles for update using (id = auth.uid());
